const fsSync = require('fs');
const fs = require('fs/promises');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString, getMinValidStartTimeMs } = require('./queueManager');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  loadYoutubeConfig,
  getPendingYoutubeJobs,
  updateYoutubeJobStatus
} = require('./youtubeQueueManager');

const YT_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_youtube');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const YT_LOG_FILE = path.join(LOGS_DIR, 'youtube-worker.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

const YT_CDP_PORT = 9225;
const YT_CDP_URL = `http://127.0.0.1:${YT_CDP_PORT}`;
function resolveChromeBin() {
  if (process.env.CHROME_BIN && fsSync.existsSync(process.env.CHROME_BIN)) {
    return process.env.CHROME_BIN;
  }
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
    ];
    for (const c of candidates) {
      if (c && fsSync.existsSync(c)) return c;
    }
    return candidates[0];
  }
  return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
}
const CHROME_BIN = resolveChromeBin();

function isCdpReady() {
  return new Promise((resolve) => {
    const req = http.get(`${YT_CDP_URL}/json/version`, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function ensureYoutubeChromeCdp(options = {}) {
  fsSync.mkdirSync(YT_PROFILE_DIR, { recursive: true });
  if (await isCdpReady()) {
    return { spawnedByUs: false, child: null };
  }

  const child = spawn(
    CHROME_BIN,
    [
      `--user-data-dir=${YT_PROFILE_DIR}`,
      `--remote-debugging-port=${YT_CDP_PORT}`,
      '--no-first-run',
      '--no-default-browser-check',
      ...getAutoMinimizeArgs({
        loginOnly: options.loginOnly !== false,
        existingArgs: ['--no-first-run', '--no-default-browser-check']
      }),
      'https://studio.youtube.com/'
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await isCdpReady()) {
      return { spawnedByUs: true, child };
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`KHONG_KET_NOI_DUOC_CHROME_CDP: Cong ${YT_CDP_PORT} khong phan hoi sau 15s.`);
}

async function launchYoutubePersistentContext() {
  await ensureYoutubeChromeCdp();
  const browser = await chromium.connectOverCDP(YT_CDP_URL);
  return browser.contexts()[0];
}

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(YT_LOG_FILE, line + '\n', 'utf8');
}

async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((r) => setTimeout(r, ms));
}

async function runYoutubeLogin() {
  console.log(`[youtube:login] Dang mo Google Chrome thuan khiet (port ${YT_CDP_PORT}) voi profile: ${YT_PROFILE_DIR}`);
  await ensureYoutubeChromeCdp();
  console.log('[youtube:login] Hay dang nhap Google & chon dung Kenh YouTube tai cua so Chrome vua mo.');
  console.log('[youtube:login] Ban co the de nguyen cua so do hoac dong lai deu duoc, sau do chay npm run youtube:run:dry.');
}

function findBackendNodeIdInCdpTree(node, predicate) {
  if (!node || typeof node !== 'object') return null;
  if (predicate(node) && node.backendNodeId) return node.backendNodeId;
  const lists = [node.children, node.shadowRoots];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const child of list) {
      const found = findBackendNodeIdInCdpTree(child, predicate);
      if (found) return found;
    }
  }
  if (node.contentDocument) {
    const found = findBackendNodeIdInCdpTree(node.contentDocument, predicate);
    if (found) return found;
  }
  return null;
}

function hasCdpAttr(node, name, value) {
  if (!Array.isArray(node?.attributes)) return false;
  for (let i = 0; i < node.attributes.length; i += 2) {
    if (node.attributes[i] === name && (value === undefined || node.attributes[i + 1] === value)) {
      return true;
    }
  }
  return false;
}

async function setFileInputViaCdp(page, fileInputLocator, rawFilePath) {
  const absPath = path.resolve(String(rawFilePath || ''));
  if (!absPath || !fsSync.existsSync(absPath)) {
    throw new Error(`YT_FILE_NOT_FOUND: Khong tim thay file video tren may pc-win: ${absPath}`);
  }
  const marker = `yt-up-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await fileInputLocator.evaluate((el, m) => el.setAttribute('data-jun-yt-upload', m), marker);
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
    let backendNodeId = findBackendNodeIdInCdpTree(root, (n) => hasCdpAttr(n, 'data-jun-yt-upload', marker));
    if (!backendNodeId) {
      backendNodeId = findBackendNodeIdInCdpTree(
        root,
        (n) => String(n.nodeName || '').toUpperCase() === 'INPUT' && hasCdpAttr(n, 'type', 'file')
      );
    }
    if (!backendNodeId) {
      throw new Error('YT_FILE_INPUT_NOT_FOUND: Khong tim thay backendNodeId cua input[type="file"] trong DOM/Shadow DOM YouTube Studio.');
    }
    await cdp.send('DOM.setFileInputFiles', { files: [absPath], backendNodeId });
  } finally {
    await cdp.detach().catch(() => {});
    await fileInputLocator.evaluate((el) => el.removeAttribute('data-jun-yt-upload')).catch(() => {});
  }
}

async function processSingleYoutubeShort(context, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(cfg.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(cfg.actionDelayMs) || 1200;
  const targetUrl = (cfg.youtubeUrl || 'https://studio.youtube.com/').trim();

  let page = null;
  try {
    page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(actionDelayMs);

    if (/accounts\.google\.com/i.test(page.url())) {
      throw new Error('CHUA_DANG_NHAP_YOUTUBE: Trinh duyet bi chuyen huong toi accounts.google.com. Hay chay npm run youtube:login.');
    }

    // Bam nut "Tạo" (Create) -> "Tải video lên" (Upload videos)
    const createBtn = page
      .locator('ytcp-button#create-icon, [aria-label="Tạo"], [aria-label="Create"]')
      .or(page.getByRole('button', { name: /^(Tạo|Create)$/i }))
      .first();
    await createBtn.waitFor({ state: 'visible', timeout: 20000 }).catch(() => {
      throw new Error('CHUA_DANG_NHAP_YOUTUBE: Khong thay nut Tao (Create) tren YouTube Studio.');
    });
    await createBtn.click();
    await humanDelay(600);

    const uploadMenu = page.getByText(/Tải video lên|Upload videos/i).first();
    await uploadMenu.waitFor({ state: 'visible', timeout: 8000 });
    await uploadMenu.click();
    await humanDelay(600);

    // Nap file video qua input[type="file"]
    const fileInput = page.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 15000 });
    await setFileInputViaCdp(page, fileInput, job.filePath);
    await writeLog('INFO', `[YouTube] Da chon video ${job.fileName}, dang cho tai len...`);

    // Buoc "Chi tiết" (Details): dien Tieu de (<= 100 ky tu) va Mo ta
    const titleBox = page
      .locator('#title-textarea #textbox, [aria-label*="Tiêu đề" i], [aria-label*="Add a title" i]')
      .first();
    await titleBox.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
    await humanDelay(actionDelayMs);

    const safeTitle = String(job.title || job.fileName).slice(0, 100);
    await titleBox.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.insertText(safeTitle);
    await humanDelay(600);

    if (job.description) {
      const descBox = page
        .locator('#description-textarea #textbox, [aria-label*="Mô tả" i], [aria-label*="Tell viewers" i]')
        .first();
      if (await descBox.isVisible().catch(() => false)) {
        await descBox.click();
        const lines = String(job.description).slice(0, 5000).split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
          if (lines[i].length > 0) await page.keyboard.insertText(lines[i]);
          if (i < lines.length - 1) await page.keyboard.press('Enter');
        }
        await humanDelay(600);
      }
    }

    // Bat buoc chon "Không, đây không phải là nội dung dành cho trẻ em"
    const notForKidsRadio = page
      .locator('tp-yt-paper-radio-button[name="VIDEO_MADE_FOR_KIDS_NOT_MFK"]')
      .or(page.getByText(/Không, đây không phải là nội dung dành cho trẻ em|No, it's not made for kids/i))
      .first();
    await notForKidsRadio.scrollIntoViewIfNeeded().catch(() => {});
    await notForKidsRadio.click();
    await humanDelay(600);

    // Bam "Tiếp" (Next) 3 lan qua Video elements -> Checks -> Visibility
    for (let step = 0; step < 3; step += 1) {
      const nextBtn = page.locator('#next-button, [aria-label="Tiếp"], [aria-label="Next"]').first();
      await nextBtn.waitFor({ state: 'visible', timeout: 15000 });
      await nextBtn.click();
      await humanDelay(actionDelayMs);
    }

    // Buoc "Chế độ hiển thị" (Visibility)
    if (cfg.publishMode === 'schedule') {
      let effectiveIso = job.scheduledAt;
      const ms = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
        effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
        await writeLog('WARN', `[YouTube] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
      }

      const scheduleRadio = page
        .locator('#schedule-radio-button')
        .or(page.getByText(/^(Lên lịch|Schedule)$/i))
        .first();
      await scheduleRadio.waitFor({ state: 'visible', timeout: 10000 });
      await scheduleRadio.click();
      await humanDelay(600);

      const vnDate = new Date(new Date(effectiveIso).getTime() + 7 * 60 * 60 * 1000);
      const targetTime = `${String(vnDate.getUTCHours()).padStart(2, '0')}:${String(vnDate.getUTCMinutes()).padStart(2, '0')}`;
      const timeInput = page.locator('#time-of-day-container input, input[aria-label*="Thời gian" i], input[aria-label*="Time" i]').first();
      if (await timeInput.isVisible().catch(() => false)) {
        await timeInput.click();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.type(targetTime, { delay: 30 });
        await page.keyboard.press('Enter');
        await humanDelay(500);
      }
    } else {
      const publicRadio = page
        .locator('tp-yt-paper-radio-button[name="PUBLIC"]')
        .or(page.getByText(/^(Công khai|Public)$/i))
        .first();
      await publicRadio.click();
      await humanDelay(500);
    }

    const doneBtn = page.locator('#done-button').first();
    await doneBtn.waitFor({ state: 'visible', timeout: uploadTimeoutMs });

    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const shotPath = path.join(LOGS_DIR, `youtube-dryrun-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await writeLog('INFO', `[YouTube DRY-RUN] Da dien xong video ${job.fileName}. Anh xac nhan: ${shotPath}`);
      return { dryRun: true, screenshotPath: shotPath };
    }

    await doneBtn.click();

    const stillCheckingLoc = page
      .getByText(/Chúng tôi vẫn đang kiểm tra nội dung của bạn|We're still checking your content|We’re still checking your content/i)
      .first();
    const confirmText = page
      .getByText(
        /Xử lý video|Video processing|Video của bạn sẽ chuyển sang chế độ công khai vào lúc|sau khi quá trình xử lý độ phân giải chuẩn \(SD\) hoàn tất|Đã lên lịch video|Video đã được lên lịch|Đã xuất bản video|Video đã được xuất bản|Video scheduled|Your video will be set to public|Video published/i
      )
      .first();

    const deadline = Date.now() + 45000;
    let confirmed = false;
    while (Date.now() < deadline) {
      if (await confirmText.isVisible().catch(() => false)) {
        confirmed = true;
        break;
      }
      if (await stillCheckingLoc.isVisible().catch(() => false)) {
        const gotItBtn = page
          .locator('ytcp-button, button, [role="button"]')
          .filter({ hasText: /^(Đã hiểu|Got it|Vẫn xuất bản|Publish anyway)$/i })
          .last();
        if (await gotItBtn.isVisible().catch(() => false)) {
          await gotItBtn.click();
          await humanDelay(800);
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    if (!confirmed) {
      throw new Error('YOUTUBE_DANG_THAT_BAI: Khong thay thong bao xac nhan sau khi bam Len lich / Xuat ban.');
    }

    const closeBtn = page
      .locator('#close-button')
      .or(page.locator('ytcp-button, button, [role="button"]').filter({ hasText: /^(Đóng|Close)$/i }))
      .last();
    if (await closeBtn.isVisible().catch(() => false)) {
      await closeBtn.click();
      await new Promise((r) => setTimeout(r, 1000));
    }
    return { dryRun: false };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `youtube-error-${job.id}-${Date.now()}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        err._screenshotPath = shot;
      } catch {}
    }
    throw err;
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

async function runYoutubeQueue(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
  const cfg = await loadYoutubeConfig();
  let pending = await getPendingYoutubeJobs();

  if (pending.length === 0) {
    await writeLog('INFO', '[YouTube] Khong co job PENDING nao.');
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }
  if (limit < pending.length) pending = pending.slice(0, limit);

  await writeLog('INFO', `[YouTube] Bat dau phien (${dryRun ? 'DRY-RUN' : 'REAL'}) voi ${pending.length} job.`);
  const { spawnedByUs, child } = await ensureYoutubeChromeCdp({ loginOnly: false });
  const browser = await chromium.connectOverCDP(YT_CDP_URL);
  const context = browser.contexts()[0];
  if (context && context.pages().length > 0) {
    if (cfg.autoMinimizeWindow !== false) {
      await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
    } else {
      await writeLog('INFO', '[YouTube] Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
    }
  }

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;

  try {
    for (const job of pending) {
      processed += 1;
      try {
        await processSingleYoutubeShort(context, job, cfg, { dryRun });
        if (!dryRun) {
          await updateYoutubeJobStatus(job.id, 'DONE', { errorMessage: null });
        }
        consecutiveErrors = 0;
        succeeded += 1;
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;
        if (!dryRun) {
          await updateYoutubeJobStatus(job.id, 'FAILED', {
            errorMessage: err.message,
            screenshotPath: err._screenshotPath || null
          });
        }
        await writeLog('ERROR', `[YouTube] Job ${job.id} that bai (${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message}`);
        if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          await writeLog('WARN', '[YouTube] CIRCUIT BREAKER KICH HOAT: Dung phien chay.');
          break;
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
    if (spawnedByUs && child && child.pid) {
      try {
        process.kill(child.pid);
      } catch {}
    }
  }

  return { processed, succeeded, failed, circuitBroken, dryRun };
}

module.exports = {
  YT_PROFILE_DIR,
  launchYoutubePersistentContext,
  runYoutubeLogin,
  processSingleYoutubeShort,
  runYoutubeQueue
};
