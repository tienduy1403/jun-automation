const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString } = require('./queueManager');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  resolveSpinText,
  normalizePostUrl,
  extractPostId,
  getCommentAccountById,
  loadCommentConfig,
  isPostAlreadyCommented,
  countTodayComments,
  recordCommentEntry
} = require('./threadsCommentManager');

const THREADS_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_threads');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const COMMENT_LOG_FILE = path.join(LOGS_DIR, 'threads-comment.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;
const MAX_CONCURRENT_ACCOUNTS = 2;
const workerSessions = new Map();

function normalizeWorkerAccountId(accountId) {
  return String(accountId || 'default').trim() || 'default';
}

function createDefaultProgressState() {
  return { phase: 'IDLE', waitSecondsLeft: 0, sessionDone: 0, lastMessage: '' };
}

function createDefaultLiveStatus(accountId = null) {
  return {
    state: 'idle',
    activeAccountId: accountId,
    activeAccountLabel: '',
    action: 'Sẵn sàng',
    source: '',
    targetAuthor: '',
    updatedAt: null,
    recent: []
  };
}

function getOrCreateWorkerSession(accountId) {
  const key = normalizeWorkerAccountId(accountId);
  let sess = workerSessions.get(key);
  if (!sess) {
    sess = {
      accountId: key,
      accountLabel: '',
      profileDir: '',
      running: false,
      stopRequested: false,
      startedAt: null,
      context: null,
      progressState: createDefaultProgressState(),
      liveStatus: createDefaultLiveStatus(key)
    };
    workerSessions.set(key, sess);
  }
  return sess;
}

function getRunningAccountIds() {
  const ids = [];
  for (const [id, sess] of workerSessions.entries()) {
    if (sess && sess.running) ids.push(id);
  }
  return ids;
}

function isAccountRunning(accountId) {
  const sess = workerSessions.get(normalizeWorkerAccountId(accountId));
  return Boolean(sess && sess.running);
}

function updateLiveStatus(accountId, patch = {}, recentText = null) {
  const sess = getOrCreateWorkerSession(accountId);
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  const timeStr = hh + ':' + mm + ':' + ss;
  Object.assign(sess.liveStatus, patch, { updatedAt: toLocalISOString(now) });
  if (recentText) {
    sess.liveStatus.recent.unshift({ time: timeStr, text: String(recentText) });
    if (sess.liveStatus.recent.length > 6) sess.liveStatus.recent.length = 6;
  }
}

function requestStopThreadsComment(accountId = null) {
  const targets = accountId
    ? [workerSessions.get(normalizeWorkerAccountId(accountId))].filter(Boolean)
    : Array.from(workerSessions.values()).filter((s) => s && s.running);
  for (const sess of targets) {
    sess.stopRequested = true;
    sess.progressState.phase = 'STOPPING';
    updateLiveStatus(sess.accountId, { state: 'stopping', action: 'Đang dừng theo yêu cầu người dùng...' }, 'Nhận lệnh dừng khẩn cấp');
    if (sess.context) {
      const ctxToClose = sess.context;
      sess.context = null;
      ctxToClose.close().catch(() => {});
    }
  }
  return targets.map((s) => s.accountId);
}

function getCommentWorkerProgress(accountId = 'default') {
  const sess = workerSessions.get(normalizeWorkerAccountId(accountId));
  return sess ? { ...sess.progressState } : createDefaultProgressState();
}

function getCommentLiveStatus(accountId = 'default') {
  const key = normalizeWorkerAccountId(accountId);
  const sess = workerSessions.get(key);
  return sess ? { ...sess.liveStatus, recent: [...sess.liveStatus.recent] } : createDefaultLiveStatus(key);
}

async function writeLog(level, message, accountId = null) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  if (accountId) {
    const sess = workerSessions.get(normalizeWorkerAccountId(accountId));
    if (sess) sess.progressState.lastMessage = message;
  }
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(COMMENT_LOG_FILE, line + '\n', 'utf8');
}

async function minimizeWindowOnWindows(context, page, reason = '') {
  if (process.platform !== 'win32' || !context || !page || page.isClosed()) return false;
  const delays = [0, 150, 500];
  let lastErr = null;
  for (let i = 0; i < delays.length; i += 1) {
    if (delays[i] > 0) await new Promise((r) => setTimeout(r, delays[i]));
    if (page.isClosed()) return false;
    let cdp = null;
    try {
      cdp = await context.newCDPSession(page);
      const { windowId, bounds } = await cdp.send('Browser.getWindowForTarget');
      if (windowId !== undefined) {
        if (bounds && bounds.windowState === 'fullscreen') {
          await cdp.send('Browser.setWindowBounds', {
            windowId,
            bounds: { windowState: 'normal' }
          });
        }
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'minimized' }
        });
        const check = await cdp.send('Browser.getWindowBounds', { windowId }).catch(() => null);
        if (!check || check.bounds?.windowState === 'minimized') {
          return true;
        }
      }
    } catch (err) {
      lastErr = err;
    } finally {
      if (cdp) await cdp.detach().catch(() => {});
    }
  }
  if (lastErr) {
    await writeLog(
      'WARN',
      `[ThreadsComment] Khong the thu nho cua so Chrome tren Windows${reason ? ` (${reason})` : ''}: ${lastErr?.message || lastErr}`
    ).catch(() => {});
  }
  return false;
}

async function launchThreadsContext(profileDir = THREADS_PROFILE_DIR, { autoMinimize = true } = {}) {
  const targetDir = profileDir || THREADS_PROFILE_DIR;
  fsSync.mkdirSync(targetDir, { recursive: true });
  const options = {
    headless: false,
    viewport: null,
    args: getAutoMinimizeArgs({ loginOnly: false, disableMinimize: !autoMinimize })
  };
  try {
    return await chromium.launchPersistentContext(targetDir, { ...options, channel: 'chrome' });
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Target\.createTarget|SingletonLock|ProcessSingleton|Failed to open a new tab|user data directory is already in use/i.test(msg)) {
      throw new Error(`PROFILE_LOCKED: Profile Chrome (${targetDir}) dang duoc mo (co the cua so Dang nhap lai chua dong). Hay dong cua so Chrome do truoc khi chay.`);
    }
    return await chromium.launchPersistentContext(targetDir, options);
  }
}

function shuffleArray(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function waitWithStop(session, seconds) {
  session.progressState.phase = 'WAITING_DELAY';
  for (let s = seconds; s > 0; s -= 1) {
    if (session.stopRequested) break;
    session.progressState.waitSecondsLeft = s;
    updateLiveStatus(session.accountId, { state: 'waiting', action: 'Đang nghỉ chờ ' + s + 's trước lượt tiếp theo...' });
    await new Promise((r) => setTimeout(r, 1000));
  }
  session.progressState.waitSecondsLeft = 0;
}

function isPostWithinAgeLimit(datetimeAttr, timeText, maxPostAgeDays) {
  const limitDays = Math.min(365, Math.max(1, Number(maxPostAgeDays) || 7));
  if (datetimeAttr) {
    const ts = Date.parse(datetimeAttr);
    if (Number.isFinite(ts)) {
      const ageDays = (Date.now() - ts) / (1000 * 60 * 60 * 24);
      if (ageDays < -0.1 || ageDays > limitDays) {
        return { ok: false, reason: `datetime=${datetimeAttr} (${ageDays.toFixed(1)}d > ${limitDays}d)` };
      }
      return { ok: true };
    }
  }

  const txt = String(timeText || '').trim().toLowerCase();
  if (!txt) return { ok: false, reason: 'khong co thoi gian' };
  if (/^\d+\s*(s|giây|m|p|phút|h|giờ)$/i.test(txt)) return { ok: true };

  const dayMatch = txt.match(/^(\d+)\s*(d|ngày)$/i);
  if (dayMatch) {
    const d = Number(dayMatch[1]);
    return d <= limitDays ? { ok: true } : { ok: false, reason: `${txt} > ${limitDays}d` };
  }

  const weekMatch = txt.match(/^(\d+)\s*(w|tuần)$/i);
  if (weekMatch) {
    const d = Number(weekMatch[1]) * 7;
    return d <= limitDays ? { ok: true } : { ok: false, reason: `${txt} > ${limitDays}d` };
  }

  const dmyMatch = txt.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (dmyMatch) {
    const dt = new Date(Number(dmyMatch[3]), Number(dmyMatch[2]) - 1, Number(dmyMatch[1]));
    const ageDays = (Date.now() - dt.getTime()) / (1000 * 60 * 60 * 24);
    if (ageDays < -1 || ageDays > limitDays) {
      return { ok: false, reason: `${txt} (${ageDays.toFixed(1)}d > ${limitDays}d)` };
    }
    return { ok: true };
  }

  return { ok: false, reason: `dinh dang la: ${txt}` };
}

function stripVietnameseTones(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

async function collectPostsFromPage(page, keywordUsed, selfUsername, maxNeeded, filterCfg = {}) {
  const maxPostAgeDays = Number(filterCfg.maxPostAgeDays) || 7;
  const minLikes = Number.isFinite(Number(filterCfg.minLikes)) ? Math.max(0, Number(filterCfg.minLikes)) : 2;
  const minReplies = Number.isFinite(Number(filterCfg.minReplies)) ? Math.max(0, Number(filterCfg.minReplies)) : 1;
  const minTextLength = Number.isFinite(Number(filterCfg.minTextLength)) ? Math.max(0, Number(filterCfg.minTextLength)) : 15;
  const skipDefaultAvatar = filterCfg.skipDefaultAvatar === true;
  const excludeKeywords = Array.isArray(filterCfg.excludeKeywords)
    ? filterCfg.excludeKeywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
    : [];
  const targetKeywords = Array.isArray(filterCfg.targetKeywords)
    ? filterCfg.targetKeywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean)
    : [];

  const collected = [];
  const seen = new Set();

  const maxScrolls = Number(filterCfg.maxScrolls) || 3;
  for (let scroll = 0; scroll < maxScrolls; scroll += 1) {
    const items = await page.evaluate(() => {
      function parseMetric(raw) {
        const s = String(raw || '').trim().toLowerCase().replace(/\s+/g, '');
        if (!s) return 0;
        const m = s.match(/(\d+(?:[.,]\d+)?)(tr|[kmn])?/i);
        if (!m) return 0;
        let num = parseFloat(m[1].replace(',', '.'));
        if (!Number.isFinite(num)) return 0;
        const unit = (m[2] || '').toLowerCase();
        if (unit === 'k' || unit === 'n') num *= 1000;
        else if (unit === 'm' || unit === 'tr') num *= 1000000;
        return Math.round(num);
      }

      const allLinks = Array.from(document.querySelectorAll('a[href*="/post/"]'));
      const links = allLinks.filter((a) => a.querySelector('time'));
      if (links.length === 0) links.push(...allLinks);
      return links.map((a) => {
        const href = a.getAttribute('href') || '';
        const directTimeEl = a.querySelector('time') || (a.parentElement && a.parentElement.querySelector('time'));
        let datetimeAttr = directTimeEl ? (directTimeEl.getAttribute('datetime') || '') : '';
        let timeText = directTimeEl ? (directTimeEl.innerText || '').trim() : '';

        let container = null;
        let el = a.parentElement;
        let depth = 0;
        while (el && el !== document.body && depth < 14) {
          const otherTimeLinks = Array.from(el.querySelectorAll('a[href*="/post/"]')).filter(
            (lnk) => lnk !== a && lnk.querySelector('time')
          );
          if (otherTimeLinks.length > 0) break;
          if (
            el.querySelector('svg[aria-label*="Thích" i], svg[aria-label*="Like" i], [aria-label*="Thích" i], [aria-label*="Like" i]') &&
            (el.innerText || '').trim().length > 30
          ) {
            container = el;
            break;
          }
          el = el.parentElement;
          depth += 1;
        }
        if (!container || (container.innerText || '').trim().length < 15) {
          const fallbackNode = a.closest('div[data-pressable-container="true"]') || a.closest('article');
          if (fallbackNode && (fallbackNode.innerText || '').trim().length >= 15) {
            container = fallbackNode;
          } else {
            let cur = a.parentElement;
            let best = container || fallbackNode;
            for (let d = 0; d < 8 && cur && cur !== document.body; d += 1) {
              const postTimeLinks = Array.from(cur.querySelectorAll('a[href*="/post/"]')).filter((lnk) => lnk.querySelector('time'));
              if (postTimeLinks.length > 2) break;
              if ((cur.innerText || '').trim().length >= 15) {
                best = cur;
              }
              cur = cur.parentElement;
            }
            container = best;
          }
        }
        let snippet = '';
        let likesCount = 0;
        let repliesCount = 0;
        let hasDefaultAvatar = false;

        if (container) {
          if (!datetimeAttr && !timeText) {
            const timeEl = container.querySelector('time');
            if (timeEl) {
              datetimeAttr = timeEl.getAttribute('datetime') || '';
              timeText = (timeEl.innerText || '').trim();
            }
          }

          const actionBtns = Array.from(container.querySelectorAll('[role="button"]'));
          for (const btn of actionBtns) {
            const childLabels = Array.from(btn.querySelectorAll('[aria-label]'))
              .map((el) => el.getAttribute('aria-label') || '')
              .join(' ');
            const label = `${btn.getAttribute('aria-label') || ''} ${childLabels}`.toLowerCase();
            const txt = (btn.innerText || btn.textContent || '').trim();
            const parentTxt = btn.parentElement ? (btn.parentElement.innerText || btn.parentElement.textContent || '').trim() : '';
            const grandParentTxt =
              btn.parentElement && btn.parentElement.parentElement
                ? (btn.parentElement.parentElement.innerText || btn.parentElement.parentElement.textContent || '').trim()
                : '';
            const metricSource = txt || parentTxt || grandParentTxt;
            if (/thích|like/.test(label)) {
              likesCount = Math.max(likesCount, parseMetric(metricSource));
            } else if (/trả lời|reply|bình luận|comment/.test(label)) {
              repliesCount = Math.max(repliesCount, parseMetric(metricSource));
            }
          }

          const imgs = Array.from(container.querySelectorAll('img'));
          const avatarImg = imgs.find((im) => {
            const alt = (im.getAttribute('alt') || '').toLowerCase();
            return alt.includes('ảnh đại diện') || alt.includes('profile picture') || alt.includes('avatar');
          }) || imgs[0];
          if (!avatarImg) {
            hasDefaultAvatar = true;
          } else {
            const src = (avatarImg.getAttribute('src') || '').toLowerCase();
            if (
              !src ||
              src.includes('44884218_345707102882519_2446069589734326272_n') ||
              src.includes('default_profile') ||
              src.includes('ig_profile_pic_default')
            ) {
              hasDefaultAvatar = true;
            }
          }

          const authorMatch = href.match(/\/@([^/]+)\/post\//i);
          const author = authorMatch ? authorMatch[1].toLowerCase() : '';
          const parts = Array.from(container.querySelectorAll('[dir="auto"], span, p'))
            .filter((el) => !el.closest('time') && !el.querySelector('time'))
            .map((el) => (el.innerText || '').replace(/\s+/g, ' ').trim())
            .filter((t) => {
              if (!t || t.length < 3) return false;
              if (author && t.toLowerCase() === author) return false;
              if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(t)) return false;
              if (/^\d+(\.\d+)?[kKmMnN]?$/.test(t)) return false;
              if (/^(trả lời|reply|thích|like|đăng lại|repost|chia sẻ|share)$/i.test(t)) return false;
              return true;
            });
          const uniqueParts = Array.from(new Set(parts));
          snippet = uniqueParts.join(' ').slice(0, 120).trim();
          if (!snippet) {
            const rawLines = (container.innerText || '')
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter((t) => {
                if (!t || t.length < 3) return false;
                if (author && t.toLowerCase() === author) return false;
                if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(t)) return false;
                if (/^\d+\s*(s|giây|m|p|phút|h|giờ|d|ngày|w|tuần)$/i.test(t)) return false;
                if (/^\d+(\.\d+)?[kKmMnN]?$/.test(t)) return false;
                if (/^(trả lời|reply|thích|like|đăng lại|repost|chia sẻ|share)$/i.test(t)) return false;
                return true;
              });
            snippet = rawLines.join(' ').slice(0, 120).trim();
          }
        }
        return {
          href,
          datetimeAttr,
          timeText,
          likesCount,
          repliesCount,
          hasDefaultAvatar,
          rawTextLength: snippet.length,
          snippet: snippet || '[Bài viết chỉ có ảnh/video]'
        };
      });
    });

    for (const item of items) {
      const norm = normalizePostUrl(item.href);
      if (!norm.includes('/post/') || seen.has(norm)) continue;
      seen.add(norm);

      const authorMatch = norm.match(/\/@([^/]+)\/post\//i);
      const author = authorMatch ? authorMatch[1] : '';
      if (selfUsername && author.toLowerCase() === selfUsername.toLowerCase()) continue;
      if (await isPostAlreadyCommented(norm)) continue;

      const ageCheck = isPostWithinAgeLimit(item.datetimeAttr, item.timeText, maxPostAgeDays);
      if (!ageCheck.ok) {
        await writeLog('INFO', `[SKIP] Bo qua bai cu (${ageCheck.reason}): ${norm}`);
        continue;
      }

      const haystack = `${item.snippet} ${author}`.toLowerCase();
      if (targetKeywords.length > 0) {
        const snippetLower = item.snippet.toLowerCase();
        const snippetNoTone = stripVietnameseTones(snippetLower);
        const matchedTarget = targetKeywords.find(
          (kw) => snippetLower.includes(kw) || snippetNoTone.includes(stripVietnameseTones(kw))
        );
        if (!matchedTarget) {
          await writeLog('INFO', `[SKIP] Bai Newfeed khong chua tu khoa muc tieu: ${norm}`);
          continue;
        }
      }

      const matchedExclude = excludeKeywords.find((kw) => haystack.includes(kw));
      if (matchedExclude) {
        await writeLog('INFO', `[SKIP] Bo qua bai chua tu khoa loai tru ("${matchedExclude}"): ${norm}`);
        continue;
      }
      if (item.rawTextLength === 0) {
        await writeLog('INFO', `[SKIP] Bo qua bai rong (0 ky tu): ${norm}`);
        continue;
      }
      if (skipDefaultAvatar && (item.hasDefaultAvatar || /^user\d{6,}$/i.test(author) || /\d{8,}/.test(author))) {
        await writeLog('INFO', `[SKIP] Bo qua nick clone/avatar mac dinh (@${author}): ${norm}`);
        continue;
      }

      if (item.likesCount < minLikes) {
        await writeLog('INFO', `[SKIP] Bo qua bai it tim (${item.likesCount} < ${minLikes}): ${norm}`);
        continue;
      }
      if (item.repliesCount < minReplies) {
        await writeLog('INFO', `[SKIP] Bo qua bai it binh luan (${item.repliesCount} < ${minReplies}): ${norm}`);
        continue;
      }

      collected.push({
        postUrl: norm,
        postId: extractPostId(norm),
        authorUsername: author,
        postSnippet: item.snippet,
        likesCount: item.likesCount || 0,
        repliesCount: item.repliesCount || 0,
        keywordUsed
      });

      if (collected.length >= maxNeeded) return collected;
    }

    const scrollPx = 700 + Math.floor(Math.random() * 400);
    const scrollWaitMs = 1500 + Math.floor(Math.random() * 1500);
    await page.mouse.wheel(0, scrollPx);
    await new Promise((r) => setTimeout(r, scrollWaitMs));
  }
  return collected;
}

function tokenizeCommentText(text) {
  const tokens = [];
  const lines = String(text || '').split(/\r?\n/);
  const mentionRegex = /(?:^|(?<=\s))@([a-zA-Z0-9._]{1,30})/g;

  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    let lastIndex = 0;
    mentionRegex.lastIndex = 0;
    let match;
    while ((match = mentionRegex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        tokens.push({ type: 'TEXT', value: line.slice(lastIndex, match.index) });
      }
      tokens.push({ type: 'MENTION', raw: match[0], username: match[1] });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < line.length) {
      tokens.push({ type: 'TEXT', value: line.slice(lastIndex) });
    }
    if (li < lines.length - 1) {
      tokens.push({ type: 'NEWLINE' });
    }
  }
  return tokens;
}

async function typeCommentWithMentions(page, dialog, commentText) {
  const textbox = dialog.locator('[role="textbox"]').last();
  await textbox.waitFor({ state: 'visible', timeout: 10000 });
  await textbox.click();

  const tokens = tokenizeCommentText(commentText);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type === 'NEWLINE') {
      await page.keyboard.press('Enter');
      continue;
    }
    if (token.type === 'TEXT') {
      await page.keyboard.type(token.value, { delay: 25 });
      continue;
    }
    if (token.type === 'MENTION') {
      await page.keyboard.type(token.raw, { delay: 80 });
      const optionLocator = page.locator('[role="listbox"] [role="option"], [role="option"]');
      let selected = false;
      try {
        await optionLocator.first().waitFor({ state: 'visible', timeout: 2500 });
        const count = await optionLocator.count();
        const targetLower = token.username.toLowerCase();
        for (let idx = 0; idx < count; idx += 1) {
          const item = optionLocator.nth(idx);
          const itemText = (await item.innerText().catch(() => '')).toLowerCase();
          if (
            itemText.includes(`@${targetLower}`) ||
            itemText.split(/\s+/).some((w) => w.replace(/^@/, '') === targetLower)
          ) {
            await item.click();
            selected = true;
            await new Promise((r) => setTimeout(r, 300));
            break;
          }
        }
        if (!selected && count > 0) {
          const firstText = (await optionLocator.first().innerText().catch(() => '')).toLowerCase();
          if (firstText.includes(targetLower)) {
            await page.keyboard.press('Enter');
            selected = true;
            await new Promise((r) => setTimeout(r, 300));
          }
        }
      } catch (_err) {
        // Fallback an toan: popup goi y khong hien trong 2.5s
      }
      const nextToken = tokens[i + 1];
      if (!selected && nextToken && nextToken.type === 'TEXT' && !nextToken.value.startsWith(' ')) {
        await page.keyboard.type(' ', { delay: 25 });
      } else if (selected && nextToken && nextToken.type === 'TEXT' && !nextToken.value.startsWith(' ')) {
        await page.keyboard.type(' ', { delay: 25 });
      }
    }
  }
}

async function isThreadsLoggedOut(page) {
  const curUrl = page.url() || '';
  if (curUrl.includes('/login')) return true;
  const loginSignals = [
    page.getByRole('button', { name: 'Đăng nhập', exact: true }).first(),
    page.getByRole('button', { name: 'Log in', exact: true }).first(),
    page.getByText('Tiếp tục bằng Instagram', { exact: false }).first(),
    page.getByText('Continue with Instagram', { exact: false }).first()
  ];
  for (const sig of loginSignals) {
    if (await sig.isVisible().catch(() => false)) return true;
  }
  return false;
}

async function openReplyComposer(page) {
  const dialog = page.locator('[role="dialog"]').last();
  const textboxInDialog = dialog.locator('[role="textbox"], [contenteditable="true"]').last();
  const anyTextbox = page.locator('[role="textbox"], [contenteditable="true"]').last();

  // Chien luoc A: Nut mo rong khung soan thao tren thanh tra loi nhanh inline
  const expandBtn = page
    .locator('[role="button"][aria-label*="Mở rộng" i], [role="button"][aria-label*="Expand" i]')
    .first();
  if (await expandBtn.isVisible().catch(() => false)) {
    await expandBtn.click().catch(() => {});
    await new Promise((r) => setTimeout(r, 800));
    if (await textboxInDialog.isVisible().catch(() => false)) {
      return dialog;
    }
  }

  // Chien luoc B: Click truc tiep vao thanh tra loi nhanh inline ("Tra loi ..." / "Reply to ...")
  const inlineReplyBar = page
    .locator('text=/^(Trả lời|Reply to)\\s+/i')
    .first();
  if (await inlineReplyBar.isVisible().catch(() => false)) {
    await inlineReplyBar.click().catch(() => {});
    await new Promise((r) => setTimeout(r, 900));
    if (await textboxInDialog.isVisible().catch(() => false)) {
      return dialog;
    }
    if (await anyTextbox.isVisible().catch(() => false)) {
      return page.locator('body');
    }
  }

  // Chien luoc C: Fallback nut Tra loi / Reply cua bai viet (ho tro ca svg aria-label ben trong)
  const replyBtn = page
    .locator(
      '[role="button"][aria-label="Trả lời"], [role="button"][aria-label="Reply"], [role="button"]:has(svg[aria-label="Trả lời"]), [role="button"]:has(svg[aria-label="Reply"])'
    )
    .first();
  await replyBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
    throw new Error(
      `THREADS_COMMENT_UI_SELECTOR_CHANGED [step=reply_button] url=${page.url()} | selector=[role="button"] Trả lời/Reply`
    );
  });
  await replyBtn.click();
  await new Promise((r) => setTimeout(r, 800));
  if (await textboxInDialog.isVisible().catch(() => false)) {
    return dialog;
  }
  await anyTextbox.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
    throw new Error(
      `THREADS_COMMENT_UI_SELECTOR_CHANGED [step=comment_input] url=${page.url()} | selector=[role="textbox"], [contenteditable="true"]`
    );
  });
  return page.locator('body');
}

async function commentOnPost(context, post, templateObj, dryRun, autoMinimize = false) {
  const commentText = typeof templateObj === 'string' ? templateObj : String(templateObj?.text || '');
  const rawMediaList = Array.isArray(templateObj?.mediaList)
    ? templateObj.mediaList.map((m) => m?.mediaPath).filter(Boolean)
    : templateObj?.mediaPath
      ? [String(templateObj.mediaPath)]
      : [];
  const validMediaPaths = rawMediaList.filter((p) => fsSync.existsSync(p));
  const hasMedia = validMediaPaths.length > 0;

  let page = null;
  try {
    page = await context.newPage();
    if (autoMinimize && process.platform === 'win32') {
      await minimizeWindowOnWindows(context, page, 'mo tab bai viet');
    }
    await page.goto(post.postUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (autoMinimize && process.platform === 'win32') {
      await minimizeWindowOnWindows(context, page, 'sau goto bai viet');
    }
    await new Promise((r) => setTimeout(r, 1500));

    const dialog = await openReplyComposer(page);
    if (commentText) {
      await typeCommentWithMentions(page, dialog, commentText);
      await new Promise((r) => setTimeout(r, 600));
    }

    if (hasMedia) {
      const fileInput = dialog.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {
        throw new Error(
          `THREADS_COMMENT_UI_SELECTOR_CHANGED [step=media_input] url=${page.url()} | selector=input[type="file"]`
        );
      });
      await fileInput.setInputFiles(validMediaPaths);
      await dialog.locator('img, video').first().waitFor({ state: 'visible', timeout: 30000 }).catch(() => {});
      await new Promise((r) => setTimeout(r, 2500 + validMediaPaths.length * 1000));
    }

    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const shotPath = path.join(LOGS_DIR, `threads-comment-dryrun-${post.postId}-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await writeLog('INFO', `[Auto-Comment DRY-RUN] ${post.postUrl} -> "${commentText}"${hasMedia ? ` + ${validMediaPaths.length} media` : ''} | Anh: ${shotPath}`);
      return { dryRun: true, screenshotPath: shotPath };
    }

    const postBtn = dialog
      .locator('[role="button"]')
      .filter({ hasText: /^(Đăng|Post)$/i })
      .last();
    await postBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
      throw new Error(
        `THREADS_COMMENT_UI_SELECTOR_CHANGED [step=submit_button] url=${page.url()} | selector=[role="button"] Đăng/Post`
      );
    });
    await postBtn.click();
    await new Promise((r) => setTimeout(r, 2500));
    return { dryRun: false };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `threads-comment-error-${post.postId}-${Date.now()}.png`);
        await page.screenshot({ path: shot, fullPage: true });
      } catch {}
    }
    throw err;
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

async function callGeminiModel(modelName, apiKey, promptText) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: promptText }] }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1
        }
      })
    });
    if (!res.ok) {
      const err = new Error(`HTTP_${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    return JSON.parse(rawText);
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULT_GEMINI_MODELS_FALLBACK = Object.freeze([
  'gemini-4-helium',
  'gemini-4-hydrogen',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
  'gemini-3-flash-preview',
  'gemini-2.5-flash-lite',
  'gemini-flash-latest',
  'gemini-2.5-pro'
]);

const modelCooldownUntil = new Map();
const disabledModelsInSession = new Set();
const geminiModelStatusByAccount = new Map();

function normalizeStatusAccountId(accountId) {
  return String(accountId || 'default').trim() || 'default';
}

function createEmptyGeminiModelStatus() {
  return { lastUsedModel: null, lastCallAt: null, lastResult: null, byModel: {} };
}

function getOrCreateGeminiStatusBucket(accountId) {
  const key = normalizeStatusAccountId(accountId);
  let bucket = geminiModelStatusByAccount.get(key);
  if (!bucket) {
    bucket = createEmptyGeminiModelStatus();
    geminiModelStatusByAccount.set(key, bucket);
  }
  return bucket;
}

function formatGeminiShortReason(err) {
  if (!err) return 'Lỗi';
  if (err.status === 429) return '429 Hết lượt';
  if (err.status === 404) return '404';
  if (err.status === 503) return '503';
  if (err.status >= 500) return String(err.status);
  if (err.status) return `HTTP ${err.status}`;
  if (err.name === 'AbortError' || /abort|timeout/i.test(String(err.message || ''))) return 'Timeout';
  if (err instanceof SyntaxError || /JSON/i.test(String(err.message || ''))) return 'JSON lỗi';
  return String(err.message || 'Lỗi').slice(0, 24);
}

function recordGeminiModelSuccess(accountId, modelName) {
  const bucket = getOrCreateGeminiStatusBucket(accountId);
  const iso = toLocalISOString(new Date());
  for (const [k, v] of Object.entries(bucket.byModel)) {
    if (k !== modelName && v && v.status === 'active') {
      bucket.byModel[k] = { status: 'idle', reason: '', updatedAt: v.updatedAt };
    }
  }
  bucket.byModel[modelName] = { status: 'active', reason: '', updatedAt: iso };
  bucket.lastUsedModel = modelName;
  bucket.lastCallAt = iso;
  bucket.lastResult = 'ok';
}

function recordGeminiModelError(accountId, modelName, err) {
  const bucket = getOrCreateGeminiStatusBucket(accountId);
  const iso = toLocalISOString(new Date());
  bucket.byModel[modelName] = {
    status: 'error',
    reason: formatGeminiShortReason(err),
    updatedAt: iso
  };
}

function recordGeminiAllFailed(accountId) {
  const bucket = getOrCreateGeminiStatusBucket(accountId);
  const iso = toLocalISOString(new Date());
  for (const [k, v] of Object.entries(bucket.byModel)) {
    if (v && v.status === 'active') {
      bucket.byModel[k] = { status: 'idle', reason: '', updatedAt: v.updatedAt };
    }
  }
  bucket.lastUsedModel = null;
  bucket.lastCallAt = iso;
  bucket.lastResult = 'all_failed';
}

function getGeminiModelStatus(accountId = 'default') {
  const key = normalizeStatusAccountId(accountId);
  const bucket = geminiModelStatusByAccount.get(key);
  if (!bucket) return createEmptyGeminiModelStatus();
  const byModelCopy = {};
  for (const [k, v] of Object.entries(bucket.byModel)) {
    byModelCopy[k] = { ...v };
  }
  return {
    lastUsedModel: bucket.lastUsedModel,
    lastCallAt: bucket.lastCallAt,
    lastResult: bucket.lastResult,
    byModel: byModelCopy
  };
}

async function filterCandidatesWithGeminiBatch(batch, apiKey, targetPrompt, aiMinScore = 7, customModelsFallback = null, accountId = 'default') {
  const minScore = Math.min(10, Math.max(1, Number(aiMinScore) || 7));
  const modelsChain = Array.isArray(customModelsFallback) && customModelsFallback.length > 0
    ? customModelsFallback
    : DEFAULT_GEMINI_MODELS_FALLBACK;

  const itemsForAi = batch.map((p, idx) => ({
    id: `post_${idx + 1}`,
    author: p.authorUsername,
    likesCount: p.likesCount || 0,
    repliesCount: p.repliesCount || 0,
    text: p.postSnippet
  }));
  const promptText = [
    `Nhiệm vụ: Chấm điểm chất lượng (1-10) và phân loại ý định từng bài viết Threads bên dưới theo tiêu chí sau:`,
    targetPrompt,
    `Trả về JSON array thuần với đúng cấu trúc: [{"id":"post_1","score":9,"intent":"HIGH_INTENT","reason":"lý do ngắn gọn bằng tiếng Việt"}].`,
    `Danh sách bài viết:`,
    JSON.stringify(itemsForAi)
  ].join('\n\n');

  let results = null;
  let usedModelName = null;
  let lastErr = null;
  const now = Date.now();

  for (const modelName of modelsChain) {
    if (disabledModelsInSession.has(modelName)) continue;
    const coolUntil = modelCooldownUntil.get(modelName) || 0;
    if (coolUntil > now) continue;

    try {
      results = await callGeminiModel(modelName, apiKey, promptText);
      usedModelName = modelName;
      break;
    } catch (err) {
      lastErr = err;
      recordGeminiModelError(accountId, modelName, err);
      if (err.status === 404) {
        disabledModelsInSession.add(modelName);
        await writeLog('WARN', `[AI] Model ${modelName} tra ve HTTP_404, vo hieu hoa trong phien.`);
      } else if (err.status === 429 || err.status === 503) {
        modelCooldownUntil.set(modelName, Date.now() + 60000);
        await writeLog('WARN', `[AI] Model ${modelName} bi ${err.message}, dat cooldown 60s va thu model ke tiep.`);
      } else {
        await writeLog('WARN', `[AI] Model ${modelName} loi (${err.message}), thu model ke tiep.`);
      }
    }
  }

  if (!results) {
    recordGeminiAllFailed(accountId);
    throw new Error(lastErr ? lastErr.message : 'ALL_MODELS_COOLDOWN_OR_UNAVAILABLE');
  }
  if (!Array.isArray(results)) {
    if (usedModelName) recordGeminiModelError(accountId, usedModelName, new Error('GEMINI_INVALID_JSON_ARRAY'));
    throw new Error('GEMINI_INVALID_JSON_ARRAY');
  }
  if (usedModelName) {
    recordGeminiModelSuccess(accountId, usedModelName);
  }
  const mapById = new Map(results.map((r) => [String(r.id), r]));
  const passed = [];
  for (let i = 0; i < batch.length; i += 1) {
    const p = batch[i];
    const r = mapById.get(`post_${i + 1}`);
    const score = r && Number.isFinite(Number(r.score)) ? Number(r.score) : 0;
    const intent = r && r.intent ? String(r.intent) : 'LOW_OR_SPAM';
    const reason = (r && r.reason) || 'Khong phu hop tieu chi';
    if (score >= minScore && intent !== 'LOW_OR_SPAM') {
      await writeLog('INFO', `[AI PASS ${score}/10] @${p.authorUsername} — ${reason}`);
      passed.push(p);
    } else {
      await writeLog('INFO', `[AI SKIP ${score}/10] @${p.authorUsername} — ${reason}`);
    }
  }
  return passed;
}

function filterByKeywordsFallback(list, keywords) {
  if (!Array.isArray(keywords) || keywords.length === 0) return list;
  const kwLower = keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  return list.filter((p) => {
    const sLow = String(p.postSnippet || '').toLowerCase();
    const sNoTone = stripVietnameseTones(sLow);
    return kwLower.some((kw) => sLow.includes(kw) || sNoTone.includes(stripVietnameseTones(kw)));
  });
}

async function runThreadsAutoComment(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const account = await getCommentAccountById(options.accountId || 'default');
  const cfg = await loadCommentConfig(account.id);
  const allTemplates = Array.isArray(cfg.commentTemplates) ? cfg.commentTemplates.filter(Boolean) : [];
  const templates = allTemplates.filter((t) => {
    if (typeof t === 'string') return t.trim().length > 0;
    if (t.enabled === false) return false;
    const hasText = String(t.text || '').trim().length > 0;
    const hasMedia = Array.isArray(t.mediaList)
      ? t.mediaList.some((m) => m?.mediaPath && fsSync.existsSync(m.mediaPath))
      : Boolean(t.mediaPath && fsSync.existsSync(t.mediaPath));
    return hasText || hasMedia;
  });
  const session = getOrCreateWorkerSession(account.id);
  if (session.running) {
    throw new Error(`ACCOUNT_ALREADY_RUNNING: Tài khoản "${account.label}" đang chạy Auto-Comment.`);
  }
  const runningIdsNow = getRunningAccountIds();
  if (runningIdsNow.length >= MAX_CONCURRENT_ACCOUNTS) {
    throw new Error(`MAX_CONCURRENT_REACHED: Đã đạt giới hạn tối đa ${MAX_CONCURRENT_ACCOUNTS} tài khoản chạy song song. Hãy dừng bớt 1 tài khoản trước.`);
  }
  const normProfileDir = path.resolve(account.profileDir || THREADS_PROFILE_DIR).toLowerCase();
  for (const [, other] of workerSessions.entries()) {
    if (other && other.running && other.accountId !== session.accountId && other.profileDir === normProfileDir) {
      throw new Error(`PROFILE_CONFLICT: Thư mục Chrome profile của "${account.label}" đang trùng với tài khoản "${other.accountLabel || other.accountId}" đang chạy.`);
    }
  }

  if (templates.length === 0) {
    const msg = 'Chưa có mẫu comment nào được tích chọn xoay vòng. Vui lòng tích ít nhất 1 mẫu và lưu lại.';
    updateLiveStatus(account.id, { state: 'error', action: msg, source: '', targetAuthor: '' }, msg);
    throw new Error(`CHUA_CHON_MAU_COMMENT: ${msg}`);
  }

  session.running = true;
  session.stopRequested = false;
  session.accountLabel = account.label;
  session.profileDir = normProfileDir;
  session.startedAt = toLocalISOString(new Date());
  session.context = null;
  session.progressState = { phase: 'RUNNING', waitSecondsLeft: 0, sessionDone: 0, lastMessage: 'Dang khoi tao...' };
  session.liveStatus.recent = [];
  updateLiveStatus(
    account.id,
    {
      state: 'running',
      activeAccountId: account.id,
      activeAccountLabel: account.label,
      action: `[${account.label}] Đang mở Chrome và kiểm tra đăng nhập Threads...`,
      source: '',
      targetAuthor: ''
    },
    `Bắt đầu phiên Auto-Comment (${account.label})`
  );
  await writeLog('INFO', `[Auto-Comment][${account.label}] Dang xoay vong ${templates.length}/${allTemplates.length} mau comment duoc tich chon.`, account.id);
  await writeLog('INFO', `[Auto-Comment] Tai khoan: ${account.label} (${account.id}) | Profile: ${account.profileDir} | Config: ${account.useSharedCampaign !== false || account.id === 'default' ? 'Dung chung' : 'Rieng'}.`, account.id);

  const todayCount = await countTodayComments(account.id);
  const maxDay = Number(cfg.maxCommentsPerDay) || 30;
  const maxSession = dryRun ? (Number(options.limit) || 1) : (Number(cfg.maxCommentsPerSession) || 30);
  const remainingDay = Math.max(0, maxDay - todayCount);
  const targetCount = dryRun ? maxSession : Math.min(maxSession, remainingDay);

  if (!dryRun && targetCount <= 0) {
    await writeLog('WARN', `[Auto-Comment][${account.label}] Da dat gioi han ${todayCount}/${maxDay} comment trong ngay.`, account.id);
    session.progressState.phase = 'IDLE';
    session.running = false;
    updateLiveStatus(account.id, { state: 'idle', action: `Đã đạt giới hạn ${todayCount}/${maxDay} comment hôm nay.` });
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }

  const autoMinimize = cfg.autoMinimizeWindow !== false;
  let context = null;
  try {
    context = await launchThreadsContext(account.profileDir, { autoMinimize });
    session.context = context;
  } catch (launchErr) {
    session.running = false;
    session.progressState.phase = 'IDLE';
    updateLiveStatus(account.id, { state: 'error', action: 'Lỗi mở Chrome: ' + (launchErr?.message || launchErr) }, 'Lỗi mở Chrome');
    throw launchErr;
  }
  const pages = context.pages();
  if (pages.length === 0) await context.newPage();
  else for (let i = 1; i < pages.length; i += 1) await pages[i].close().catch(() => {});
  if (autoMinimize) {
    if (process.platform === 'win32') {
      await minimizeWindowOnWindows(context, context.pages()[0], 'khoi tao');
    } else {
      await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
    }
  } else {
    await writeLog('INFO', '[ThreadsComment] Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
  }

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;

  try {
    const navPage = await context.newPage();
    if (autoMinimize && process.platform === 'win32') {
      await minimizeWindowOnWindows(context, navPage, 'mo tab dieu huong');
    }
    await navPage.goto(cfg.threadsUrl || 'https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (autoMinimize && process.platform === 'win32') {
      await minimizeWindowOnWindows(context, navPage, 'sau goto newfeed');
    }
    await new Promise((r) => setTimeout(r, 1500));

    const loginCandidates = [
      navPage.getByRole('button', { name: 'Thread mới' }).first(),
      navPage.getByRole('button', { name: 'New thread' }).first(),
      navPage
        .locator(
          '[role="button"][aria-label="Thread mới"], [role="button"][aria-label="New thread"], [role="button"][aria-label="Tạo"], [role="button"][aria-label="Create"]'
        )
        .first(),
      navPage.getByText('Có gì mới?', { exact: true }).first(),
      navPage.getByText("What's new?", { exact: true }).first()
    ];

    let loggedInDetected = false;
    const loginDeadline = Date.now() + 15000;
    while (Date.now() < loginDeadline && !loggedInDetected) {
      for (const cand of loginCandidates) {
        if (await cand.isVisible().catch(() => false)) {
          loggedInDetected = true;
          break;
        }
      }
      if (!loggedInDetected) await new Promise((r) => setTimeout(r, 300));
    }

    if (!loggedInDetected) {
      const loggedOut = await isThreadsLoggedOut(navPage);
      if (loggedOut) {
        throw new Error(`CHUA_DANG_NHAP_THREADS: Tài khoản "${account.label}" chưa đăng nhập. Hãy bấm "Đăng nhập lại Threads" rồi thử lại.`);
      }
      throw new Error(
        `THREADS_COMMENT_UI_SELECTOR_CHANGED [step=login_check] url=${navPage.url()} | tried=Thread mới, New thread, Tạo, Create, Có gì mới?, What's new?`
      );
    }
    await writeLog('INFO', '[Auto-Comment] Da xac nhan dang nhap Threads thanh cong.');

    const selfHref = await navPage.locator('a[href^="/@"]').first().getAttribute('href').catch(() => '');
    const selfUsername = selfHref ? selfHref.replace(/^\/@/, '').split('/')[0] : '';

    const candidates = [];
    const rawKeywords = Array.isArray(cfg.keywords) ? cfg.keywords : [];
    const activeKeywords = rawKeywords
      .map((k) =>
        typeof k === 'string'
          ? { text: k.trim(), enabled: true }
          : { text: String(k?.text || '').trim(), enabled: k?.enabled !== false }
      )
      .filter((k) => k.enabled && k.text.length > 0)
      .map((k) => k.text);
    const keywords = shuffleArray(activeKeywords);
    if (keywords.length === 0) {
      await writeLog('INFO', `[Auto-Comment] Dang bat 0/${rawKeywords.length} tu khoa -> khong loc theo tu khoa, lay tat ca bai Newfeed.`);
    } else {
      await writeLog('INFO', `[Auto-Comment] Dang loc Newfeed voi ${keywords.length}/${rawKeywords.length} tu khoa duoc tich chon: ${JSON.stringify(activeKeywords)}`);
    }

    const useAi = Boolean(cfg.aiFilterEnabled !== false && cfg.geminiApiKey && String(cfg.geminiApiKey).trim());
    const tier1Target = useAi ? Math.max(targetCount * 3, 10) : targetCount;

    const baseFilterCfg = {
      maxPostAgeDays: Number(cfg.maxPostAgeDays) || 7,
      minLikes: Number.isFinite(Number(cfg.minLikes)) ? Number(cfg.minLikes) : 2,
      minReplies: Number.isFinite(Number(cfg.minReplies)) ? Number(cfg.minReplies) : 1,
      minTextLength: Number.isFinite(Number(cfg.minTextLength)) ? Number(cfg.minTextLength) : 15,
      skipDefaultAvatar: cfg.skipDefaultAvatar === true,
      excludeKeywords: Array.isArray(cfg.excludeKeywords) ? cfg.excludeKeywords : [],
      targetKeywords: useAi ? [] : keywords
    };

    const seenInSession = new Set();
    let emptyRounds = 0;
    let turnIndex = 0;
    let kwIndex = 0;
    const minDelaySec = Math.max(10, Math.round((Number(cfg.minDelayMinutes) || 3) * 60));
    const maxDelaySec = Math.max(minDelaySec, Math.round((Number(cfg.maxDelayMinutes) || 7) * 60));
    const maxAgeHours = Number(cfg.maxPostAgeHours) > 0 ? Number(cfg.maxPostAgeHours) : 48;
    const searchMaxDays = Math.min(Number(cfg.maxPostAgeDays) || 7, Math.max(1, Math.ceil(maxAgeHours / 24)));

    while (!session.stopRequested && succeeded < targetCount && !circuitBroken) {
      const remainingNeed = targetCount - succeeded;
      const microTarget = Math.min(3, remainingNeed);
      const batchLimit = useAi ? 8 : Math.min(5, remainingNeed);
      const roundPool = [];
      const addUniqueRound = (list) => {
        for (const p of list) {
          if (!seenInSession.has(p.postUrl)) {
            seenInSession.add(p.postUrl);
            roundPool.push(p);
          }
        }
      };

      const useSearchTurn = keywords.length > 0 && turnIndex % 2 === 0;
      turnIndex += 1;

      if (useSearchTurn) {
        const kw = keywords[kwIndex % keywords.length];
        kwIndex += 1;
        const searchUrl = `https://www.threads.com/search?q=${encodeURIComponent(kw)}&serp_type=default`;
        await navPage.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        await new Promise((r) => setTimeout(r, 2000));
        await writeLog(
          'INFO',
          `[Auto-Comment] Luot SEARCH tu khoa "${kw}" (loc <= ${maxAgeHours}h, da comment ${succeeded}/${targetCount})...`
        );
        updateLiveStatus(account.id, { state: 'running', action: `Đang tìm từ khóa: ${kw}`, source: `SEARCH:${kw}`, targetAuthor: '' }, `Tìm kiếm từ khóa: ${kw}`
        );
        addUniqueRound(
          await collectPostsFromPage(navPage, `SEARCH:${kw}`, selfUsername, batchLimit, {
            ...baseFilterCfg,
            maxPostAgeDays: searchMaxDays,
            targetKeywords: [],
            maxScrolls: 4
          })
        );
      } else {
        if (turnIndex > 1) {
          await navPage.reload({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
          await new Promise((r) => setTimeout(r, 2000));
        } else {
          await navPage.goto(cfg.threadsUrl || 'https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
          await new Promise((r) => setTimeout(r, 2000));
        }
        await writeLog(
          'INFO',
          `[Auto-Comment] Luot FEED trang chu (${useAi ? `AI ${DEFAULT_GEMINI_MODELS_FALLBACK.length}-model fallback` : `tu khoa: ${keywords.length || 'tat ca'}`}, da comment ${succeeded}/${targetCount})...`
        );
        updateLiveStatus(account.id, { state: 'running', action: 'Đang lướt Newsfeed trang chủ...', source: 'FEED', targetAuthor: '' }, 'Lướt Newsfeed trang chủ'
        );
        addUniqueRound(
          await collectPostsFromPage(navPage, 'FEED', selfUsername, batchLimit, {
            ...baseFilterCfg,
            maxScrolls: 3
          })
        );
      }

      if (roundPool.length === 0) {
        emptyRounds += 1;
        await writeLog('WARN', `[Auto-Comment] Chua thay bai moi qua Tang 1 (lan ${emptyRounds}), tam nghi 10s...`);
        await waitWithStop(session, 10);
        continue;
      }
      emptyRounds = 0;

      const microBatch = [];
      if (useAi) {
        try {
          const aiPassed = await filterCandidatesWithGeminiBatch(
            roundPool,
            String(cfg.geminiApiKey).trim(),
            cfg.aiTargetPrompt,
            cfg.aiMinScore,
            cfg.aiModelsFallback,
            account.id
          );
          for (const p of aiPassed) {
            if (microBatch.length < Math.max(microTarget, 5)) microBatch.push(p);
          }
        } catch (aiErr) {
          await writeLog('WARN', `[AI] Chuyen sang loc tu khoa thuong (ly do: ${aiErr.message || 'API loi'})`);
          const fb = filterByKeywordsFallback(roundPool, keywords);
          for (const p of fb) {
            if (microBatch.length < Math.max(microTarget, 5)) microBatch.push(p);
          }
        }
      } else {
        for (const p of roundPool) {
          if (microBatch.length < Math.max(microTarget, 5)) microBatch.push(p);
        }
      }

      if (microBatch.length === 0) {
        await writeLog('INFO', '[Auto-Comment] Tang 2 khong chot duoc bai phu hop trong luot nay, chuyen luot ke...');
        continue;
      }

      await writeLog('INFO', `[Auto-Comment] Micro-batch chot duoc ${microBatch.length} bai, bat dau comment ngay...`);
      for (let i = 0; i < microBatch.length && !session.stopRequested && succeeded < targetCount; i += 1) {
        const post = microBatch[i];
        const chosenTplIdx = Math.floor(Math.random() * templates.length);
        const rawTpl = templates[chosenTplIdx];
        await writeLog('INFO', `[Auto-Comment] Chon mau ${rawTpl?.id || ('#' + (chosenTplIdx + 1))} (${chosenTplIdx + 1}/${templates.length} mau dang bat).`);
        const rawText = typeof rawTpl === 'string' ? rawTpl : String(rawTpl?.text || '');
        const commentText = resolveSpinText(rawText);
        const rawMediaList = Array.isArray(rawTpl?.mediaList)
          ? rawTpl.mediaList.map((m) => m?.mediaPath).filter(Boolean)
          : rawTpl?.mediaPath
            ? [String(rawTpl.mediaPath)]
            : [];
        const validMediaPaths = rawMediaList.filter((p) => fsSync.existsSync(p));
        const hasMedia = validMediaPaths.length > 0;
        if (!commentText && !hasMedia) continue;

        processed += 1;
        session.progressState.phase = 'RUNNING';
        try {
          await commentOnPost(
            context,
            post,
            { text: commentText, mediaList: validMediaPaths.map((p) => ({ mediaPath: p })) },
            dryRun,
            autoMinimize
          );
          await recordCommentEntry({
            ...post,
            accountId: account.id,
            accountLabel: account.label,
            commentText: commentText || `[Media: ${validMediaPaths.length} file]`,
            status: dryRun ? 'DRY_RUN' : 'DONE'
          });
          consecutiveErrors = 0;
          succeeded += 1;
          session.progressState.sessionDone = succeeded;

          if (!dryRun && succeeded < targetCount && !session.stopRequested) {
            const delaySec = Math.floor(Math.random() * (maxDelaySec - minDelaySec + 1)) + minDelaySec;
            await writeLog('INFO', `[Auto-Comment][${account.label}] Cho gian cach ${delaySec}s truoc bai tiep theo...`, account.id);
            await waitWithStop(session, delaySec);
          }
        } catch (err) {
          consecutiveErrors += 1;
          failed += 1;
          await recordCommentEntry({
            ...post,
            accountId: account.id,
            accountLabel: account.label,
            commentText,
            status: 'FAILED',
            errorMessage: String(err && err.message ? err.message : err)
          });
          await writeLog('ERROR', `[Auto-Comment] Loi (${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message}`);
          if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
            circuitBroken = true;
            await writeLog('WARN', '[Auto-Comment] CIRCUIT BREAKER KICH HOAT: Dung phien.');
            break;
          }
        }
      }
    }

    await navPage.close().catch(() => {});
  } catch (outerErr) {
    if (session.stopRequested) {
      updateLiveStatus(account.id, { state: 'idle', action: 'Đã dừng theo yêu cầu người dùng.' }, 'Đã dừng phiên');
      await writeLog('INFO', `[Auto-Comment][${account.label}] Da dung phien theo yeu cau nguoi dung.`, account.id);
    } else {
      const oMsg = outerErr && outerErr.message ? outerErr.message : String(outerErr);
      updateLiveStatus(account.id, { state: 'error', action: 'Lỗi phiên: ' + oMsg }, 'Lỗi: ' + oMsg);
      await writeLog('ERROR', `[Auto-Comment][${account.label}] Loi nghiem trong trong phien chay: ${oMsg}`, account.id);
      throw outerErr;
    }
  } finally {
    await writeLog('INFO', `[Auto-Comment][${account.label}] Ket thuc phien chay: processed=${processed}, succeeded=${succeeded}, failed=${failed}, circuitBroken=${circuitBroken}`, account.id);
    session.running = false;
    session.progressState.phase = 'IDLE';
    session.progressState.waitSecondsLeft = 0;
    if (session.liveStatus.state === 'running' || session.liveStatus.state === 'waiting' || session.liveStatus.state === 'stopping') {
      updateLiveStatus(account.id, { state: 'idle', action: session.stopRequested ? 'Đã dừng theo yêu cầu người dùng.' : 'Đã hoàn tất phiên chạy.' });
    }
    const ctxRef = session.context || context;
    session.context = null;
    if (ctxRef) await ctxRef.close().catch(() => {});
  }

  return { processed, succeeded, failed, circuitBroken, dryRun };
}

module.exports = {
  MAX_CONCURRENT_ACCOUNTS,
  DEFAULT_GEMINI_MODELS_FALLBACK,
  getGeminiModelStatus,
  getRunningAccountIds,
  isAccountRunning,
  runThreadsAutoComment,
  requestStopThreadsComment,
  getCommentWorkerProgress,
  getCommentLiveStatus
};
