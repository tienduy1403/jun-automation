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
  loadCommentConfig,
  isPostAlreadyCommented,
  countTodayComments,
  recordCommentEntry
} = require('./threadsCommentManager');

const THREADS_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_threads');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const COMMENT_LOG_FILE = path.join(LOGS_DIR, 'threads-comment.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

let stopRequested = false;
let progressState = {
  phase: 'IDLE',
  waitSecondsLeft: 0,
  sessionDone: 0,
  lastMessage: ''
};

function requestStopThreadsComment() {
  stopRequested = true;
  progressState.phase = 'STOPPING';
}

function getCommentWorkerProgress() {
  return { ...progressState };
}

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  progressState.lastMessage = message;
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(COMMENT_LOG_FILE, line + '\n', 'utf8');
}

async function launchThreadsContext() {
  fsSync.mkdirSync(THREADS_PROFILE_DIR, { recursive: true });
  const options = { headless: false, viewport: null, args: getAutoMinimizeArgs({ loginOnly: false }) };
  try {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, { ...options, channel: 'chrome' });
  } catch {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, options);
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

async function waitWithStop(seconds) {
  progressState.phase = 'WAITING_DELAY';
  for (let s = seconds; s > 0; s -= 1) {
    if (stopRequested) break;
    progressState.waitSecondsLeft = s;
    await new Promise((r) => setTimeout(r, 1000));
  }
  progressState.waitSecondsLeft = 0;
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

async function collectPostsFromPage(page, keywordUsed, selfUsername, maxNeeded, maxPostAgeDays = 7) {
  const collected = [];
  const seen = new Set();

  for (let scroll = 0; scroll < 3; scroll += 1) {
    const items = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a[href*="/post/"]'));
      return links.map((a) => {
        const href = a.getAttribute('href') || '';
        const container = a.closest('div[data-pressable-container="true"], article, div');
        let datetimeAttr = '';
        let timeText = '';
        let snippet = '';
        if (container) {
          const timeEl = container.querySelector('time');
          if (timeEl) {
            datetimeAttr = timeEl.getAttribute('datetime') || '';
            timeText = (timeEl.innerText || '').trim();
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
              if (/^\d+(\.\d+)?[kKmM]?$/.test(t)) return false;
              if (/^(trả lời|reply|thích|like|đăng lại|repost|chia sẻ|share)$/i.test(t)) return false;
              return true;
            });
          const uniqueParts = Array.from(new Set(parts));
          snippet = uniqueParts.join(' ').slice(0, 120).trim();
        }
        return { href, datetimeAttr, timeText, snippet: snippet || '[Bài viết chỉ có ảnh/video]' };
      });
    });

    for (const item of items) {
      const norm = normalizePostUrl(item.href);
      if (!norm.includes('/post/') || seen.has(norm)) continue;
      seen.add(norm);

      const ageCheck = isPostWithinAgeLimit(item.datetimeAttr, item.timeText, maxPostAgeDays);
      if (!ageCheck.ok) {
        await writeLog('INFO', `[SKIP] Bo qua bai cu (${ageCheck.reason}): ${norm}`);
        continue;
      }

      const authorMatch = norm.match(/\/@([^/]+)\/post\//i);
      const author = authorMatch ? authorMatch[1] : '';
      if (selfUsername && author.toLowerCase() === selfUsername.toLowerCase()) continue;
      if (await isPostAlreadyCommented(norm)) continue;

      collected.push({
        postUrl: norm,
        postId: extractPostId(norm),
        authorUsername: author,
        postSnippet: item.snippet,
        keywordUsed
      });

      if (collected.length >= maxNeeded) return collected;
    }

    await page.mouse.wheel(0, 900);
    await new Promise((r) => setTimeout(r, 1200));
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

  // Chien luoc C: Fallback nut Tra loi / Reply cua bai viet
  const replyBtn = page
    .locator('[role="button"][aria-label="Trả lời"], [role="button"][aria-label="Reply"]')
    .first();
  await replyBtn.waitFor({ state: 'visible', timeout: 8000 });
  await replyBtn.click();
  await new Promise((r) => setTimeout(r, 800));
  if (await textboxInDialog.isVisible().catch(() => false)) {
    return dialog;
  }
  await anyTextbox.waitFor({ state: 'visible', timeout: 8000 });
  return page.locator('body');
}

async function commentOnPost(context, post, templateObj, dryRun) {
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
    await page.goto(post.postUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await new Promise((r) => setTimeout(r, 1500));

    const dialog = await openReplyComposer(page);
    if (commentText) {
      await typeCommentWithMentions(page, dialog, commentText);
      await new Promise((r) => setTimeout(r, 600));
    }

    if (hasMedia) {
      const fileInput = dialog.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 10000 });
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
    await postBtn.waitFor({ state: 'visible', timeout: 8000 });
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

async function runThreadsAutoComment(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const cfg = await loadCommentConfig();
  const templates = Array.isArray(cfg.commentTemplates) ? cfg.commentTemplates.filter(Boolean) : [];
  if (templates.length === 0) {
    throw new Error('THIEU_MAU_COMMENT: Danh sach commentTemplates dang trong.');
  }

  stopRequested = false;
  progressState = { phase: 'RUNNING', waitSecondsLeft: 0, sessionDone: 0, lastMessage: 'Dang khoi tao...' };

  const todayCount = await countTodayComments();
  const maxDay = Number(cfg.maxCommentsPerDay) || 30;
  const maxSession = dryRun ? (Number(options.limit) || 1) : (Number(cfg.maxCommentsPerSession) || 30);
  const remainingDay = Math.max(0, maxDay - todayCount);
  const targetCount = dryRun ? maxSession : Math.min(maxSession, remainingDay);

  if (!dryRun && targetCount <= 0) {
    await writeLog('WARN', `[Auto-Comment] Da dat gioi han ${todayCount}/${maxDay} comment trong ngay.`);
    progressState.phase = 'IDLE';
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }

  const context = await launchThreadsContext();
  const pages = context.pages();
  if (pages.length === 0) await context.newPage();
  else for (let i = 1; i < pages.length; i += 1) await pages[i].close().catch(() => {});
  await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;

  try {
    const navPage = await context.newPage();
    await navPage.goto(cfg.threadsUrl || 'https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await new Promise((r) => setTimeout(r, 1500));

    const newThreadBtn = navPage.locator('[role="button"][aria-label="Thread mới"]').first();
    if (!(await newThreadBtn.isVisible().catch(() => false))) {
      throw new Error('CHUA_DANG_NHAP_THREADS: Khong thay nut Thread moi. Hay dang nhap Threads truoc.');
    }

    const selfHref = await navPage.locator('a[href^="/@"]').first().getAttribute('href').catch(() => '');
    const selfUsername = selfHref ? selfHref.replace(/^\/@/, '').split('/')[0] : '';

    const candidates = [];
    const keywords = shuffleArray(Array.isArray(cfg.keywords) ? cfg.keywords : []);

    const maxPostAgeDays = Number(cfg.maxPostAgeDays) || 7;

    // Pha 1: Tim kiem theo tu khoa
    for (const kw of keywords) {
      if (stopRequested || candidates.length >= targetCount) break;
      await writeLog('INFO', `[Auto-Comment] Dang tim tu khoa: "${kw}" (toi da ${maxPostAgeDays} ngay)`);
      await navPage.goto(`https://www.threads.com/search?q=${encodeURIComponent(kw)}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await new Promise((r) => setTimeout(r, 1500));
      const recentTab = navPage
        .locator('[role="tab"], a, [role="button"]')
        .filter({ hasText: /^(Gần đây|Recent)$/i })
        .first();
      if (await recentTab.isVisible().catch(() => false)) {
        await recentTab.click().catch(() => {});
        await new Promise((r) => setTimeout(r, 2000));
      }
      const found = await collectPostsFromPage(navPage, kw, selfUsername, targetCount - candidates.length, maxPostAgeDays);
      candidates.push(...found);
    }

    // Pha 2: Luot bang tin trang chu neu chua du chi tieu
    if (!stopRequested && candidates.length < targetCount) {
      await writeLog('INFO', '[Auto-Comment] Chuyen sang luot Bang tin trang chu (Feed)...');
      await navPage.goto(cfg.threadsUrl || 'https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
      await new Promise((r) => setTimeout(r, 2000));
      const foundFeed = await collectPostsFromPage(navPage, 'FEED', selfUsername, targetCount - candidates.length, maxPostAgeDays);
      candidates.push(...foundFeed);
    }

    await navPage.close().catch(() => {});

    const minDelaySec = Math.max(10, Math.round((Number(cfg.minDelayMinutes) || 3) * 60));
    const maxDelaySec = Math.max(minDelaySec, Math.round((Number(cfg.maxDelayMinutes) || 7) * 60));

    for (let i = 0; i < candidates.length && !stopRequested; i += 1) {
      const post = candidates[i];
      const rawTpl = templates[Math.floor(Math.random() * templates.length)];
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
      progressState.phase = 'RUNNING';
      try {
        await commentOnPost(
          context,
          post,
          { text: commentText, mediaList: validMediaPaths.map((p) => ({ mediaPath: p })) },
          dryRun
        );
        await recordCommentEntry({
          ...post,
          commentText: commentText || `[Media: ${validMediaPaths.length} file]`,
          status: dryRun ? 'DRY_RUN' : 'DONE'
        });
        consecutiveErrors = 0;
        succeeded += 1;
        progressState.sessionDone = succeeded;

        if (!dryRun && i < candidates.length - 1 && !stopRequested) {
          const delaySec = Math.floor(Math.random() * (maxDelaySec - minDelaySec + 1)) + minDelaySec;
          await writeLog('INFO', `[Auto-Comment] Cho gian cach ${delaySec}s truoc bai tiep theo...`);
          await waitWithStop(delaySec);
        }
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;
        await recordCommentEntry({
          ...post,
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
  } finally {
    progressState.phase = 'IDLE';
    progressState.waitSecondsLeft = 0;
    await context.close().catch(() => {});
  }

  return { processed, succeeded, failed, circuitBroken, dryRun };
}

module.exports = {
  runThreadsAutoComment,
  requestStopThreadsComment,
  getCommentWorkerProgress
};
