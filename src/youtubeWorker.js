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

function formatYoutubeDateForLocale(vnDate, existingText) {
  const day = vnDate.getUTCDate();
  const month = vnDate.getUTCMonth() + 1;
  const year = vnDate.getUTCFullYear();
  if (/thg|tháng/i.test(String(existingText || ''))) {
    return `${day} thg ${month}, ${year}`;
  }
  const enMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${enMonths[month - 1]} ${day}, ${year}`;
}

async function applyYoutubeScheduleDateAndTime(page, container, effectiveIso, actionDelayMs) {
  const vnDate = new Date(new Date(effectiveIso).getTime() + 7 * 60 * 60 * 1000);
  const targetTime = `${String(vnDate.getUTCHours()).padStart(2, '0')}:${String(vnDate.getUTCMinutes()).padStart(2, '0')}`;

  // Dat ngay neu #datepicker-trigger hien thi khac ngay muc tieu
  const dateTrigger = container.locator('#datepicker-trigger').first();
  if (await dateTrigger.isVisible().catch(() => false)) {
    const curDateText = (await dateTrigger.innerText().catch(() => '')).trim();
    const targetDateText = formatYoutubeDateForLocale(vnDate, curDateText);
    if (curDateText && curDateText.toLowerCase() !== targetDateText.toLowerCase()) {
      await dateTrigger.click().catch(() => {});
      await humanDelay(400);
      const dateInput = page.locator('ytcp-date-picker input, tp-yt-paper-dialog input[aria-label*="ngày" i], tp-yt-paper-dialog input[aria-label*="date" i]').first();
      if (await dateInput.isVisible().catch(() => false)) {
        await dateInput.click();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.type(targetDateText, { delay: 25 });
        await page.keyboard.press('Enter');
        await humanDelay(400);
      }
    }
  }

  // Dat gio HH:mm
  const timeInput = container
    .locator('#time-of-day-container input, input[aria-label*="Thời gian" i], input[aria-label*="Time" i]')
    .first();
  if (await timeInput.isVisible().catch(() => false)) {
    await timeInput.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await page.keyboard.type(targetTime, { delay: 30 });
    await page.keyboard.press('Enter');
    await humanDelay(Math.min(actionDelayMs, 600));
  }
}

async function waitForYoutubeUploadCompleteIfActive(page, jobFileName, maxWaitMs) {
  const uploadActiveRe = /Đang tải lên|Đã tải đượcs*d+%|Uploadings*d+%|Còns+d+s*(giây|phút)|left/i;
  const uploadDoneRe = /Đã tải lên 100%|Đã hoàn tất quá trình tải lên|Upload complete|Finished processing|Quá trình kiểm tra đã hoàn tất|Checks complete/i;

  const isUploadingNow = async () => {
    return page
      .evaluate(() => {
        const text = (document.body && document.body.innerText) || '';
        return text.slice(-4000);
      })
      .then((tail) => uploadActiveRe.test(tail) && !uploadDoneRe.test(tail))
      .catch(() => false);
  };

  if (!(await isUploadingNow())) return;
  await writeLog('INFO', `[YouTube] Video ${jobFileName} dang tiep tuc tai len, cho hoan tat truoc khi dong tab...`);
  const deadline = Date.now() + Math.max(maxWaitMs || 180000, 300000);
  while (Date.now() < deadline) {
    if (!(await isUploadingNow())) {
      await writeLog('INFO', `[YouTube] Video ${jobFileName} da tai len hoan tat 100%.`);
      await new Promise((r) => setTimeout(r, 1500));
      return;
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  await writeLog('WARN', `[YouTube] Het thoi gian cho tai len 100% cho ${jobFileName}, tiep tuc dong tab.`);
}

async function describeYoutubeCurrentScreen(page) {
  try {
    const url = page.url();
    const flags = await page.evaluate(() => {
      const hasDialog = Boolean(document.querySelector('ytcp-uploads-dialog'));
      const hasNext = Boolean(document.querySelector('#next-button'));
      const hasSave = Boolean(document.querySelector('ytcp-button#save'));
      const hasVis = Boolean(document.querySelector('ytcp-video-metadata-visibility'));
      const hasSelectFiles = Boolean(document.querySelector('#select-files-button'));
      const title = document.title || '';
      return { hasDialog, hasNext, hasSave, hasVis, hasSelectFiles, title };
    });
    return `url=${url}, dialog=${flags.hasDialog}, next=${flags.hasNext}, fullPageSave=${flags.hasSave}, visibilityCard=${flags.hasVis}, selectFiles=${flags.hasSelectFiles}`;
  } catch {
    return 'khong doc duoc trang thai man hinh';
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

    // Nhan dien giao dien YouTube Studio:
    // - Nhanh A (UI moi): trang toan man hinh "Chi tiet video" (/video/<id>/edit, co ytcp-video-metadata-visibility + ytcp-button#save, KHONG co #next-button)
    // - Nhanh B (UI cu): hop thoai wizard 4 buoc (ytcp-uploads-dialog co #next-button)
    const uploadDialog = page.locator('ytcp-uploads-dialog').first();
    const visibleNextInDialog = uploadDialog.locator('#next-button:visible, button[aria-label="Tiếp"]:visible, button[aria-label="Next"]:visible, [aria-label="Tiếp"]:visible, [aria-label="Next"]:visible').first();
    const fullPageVisibilityCard = page.locator('ytcp-video-metadata-visibility').first();
    const fullPageSaveBtn = page.locator('ytcp-button#save').first();

    let uiMode = 'unknown';
    const detectDeadline = Date.now() + 15000;
    while (Date.now() < detectDeadline) {
      if (await visibleNextInDialog.isVisible().catch(() => false)) {
        uiMode = 'wizard';
        break;
      }
      const hasVis = await fullPageVisibilityCard.isVisible().catch(() => false);
      const hasSave = await fullPageSaveBtn.isVisible().catch(() => false);
      if (hasVis && hasSave) {
        uiMode = 'fullpage';
        break;
      }
      await new Promise((r) => setTimeout(r, 400));
    }

    if (uiMode === 'unknown') {
      // Fallback: kiem tra lai co #next-button visible nao tren trang khong (cho toi da 30s voi video lon)
      const anyVisibleNext = page.locator('#next-button:visible, [aria-label="Tiếp"]:visible, [aria-label="Next"]:visible').first();
      const appeared = await anyVisibleNext.waitFor({ state: 'visible', timeout: 30000 }).then(() => true).catch(() => false);
      if (appeared) {
        uiMode = 'wizard';
      } else if (await fullPageVisibilityCard.isVisible().catch(() => false)) {
        uiMode = 'fullpage';
      } else {
        const screenInfo = await describeYoutubeCurrentScreen(page);
        throw new Error(`YT_UPLOAD_UI_TIMEOUT: Khong thay nut Tiep/Next hay khung Che do hien thi sau khi nap video (${screenInfo}).`);
      }
    }

    await writeLog('INFO', `[YouTube] Nhan dien giao dien upload: ${uiMode === 'fullpage' ? 'Chi tiet video toan trang (UI moi)' : 'Wizard 4 buoc (UI cu)'}`);

    if (uiMode === 'fullpage') {
      // ==================== NHANH A: GIAO DIEN "CHI TIET VIDEO" TOAN TRANG (UI MOI) ====================
      const visTrigger = page
        .locator('ytcp-video-metadata-visibility ytcp-text-dropdown-trigger, ytcp-video-metadata-visibility #trigger, ytcp-video-metadata-visibility')
        .first();
      await visTrigger.scrollIntoViewIfNeeded().catch(() => {});
      await visTrigger.waitFor({ state: 'visible', timeout: 15000 });
      await visTrigger.click();
      await humanDelay(800);

      const visPopup = page.locator('ytcp-video-visibility-edit-popup').first();
      await visPopup.waitFor({ state: 'visible', timeout: 15000 });

      if (cfg.publishMode === 'schedule') {
        let effectiveIso = job.scheduledAt;
        const ms = new Date(job.scheduledAt).getTime();
        if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
          effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
          await writeLog('WARN', `[YouTube] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
        }

        const timeInputAlreadyVisible = await visPopup.locator('#time-of-day-container input').first().isVisible().catch(() => false);
        if (!timeInputAlreadyVisible) {
          const scheduleTrigger = visPopup
            .locator('#schedule-radio-button, #second-container-expand-button')
            .or(visPopup.getByText(/^(Lên lịch|Schedule)$/i))
            .first();
          await scheduleTrigger.waitFor({ state: 'visible', timeout: 10000 });
          await scheduleTrigger.click();
          await humanDelay(600);
        }

        await applyYoutubeScheduleDateAndTime(page, visPopup, effectiveIso, actionDelayMs);
      } else {
        const publicRadio = visPopup
          .locator('tp-yt-paper-radio-button[name="PUBLIC"]')
          .or(visPopup.getByText(/^(Công khai|Public)$/i))
          .first();
        if (!(await publicRadio.isVisible().catch(() => false))) {
          const saveOrPublishTrigger = visPopup
            .locator('#first-container-expand-button')
            .or(visPopup.getByText(/^(Lưu hoặc xuất bản|Save or publish)$/i))
            .first();
          if (await saveOrPublishTrigger.isVisible().catch(() => false)) {
            await saveOrPublishTrigger.click();
            await humanDelay(500);
          }
        }
        await publicRadio.waitFor({ state: 'visible', timeout: 10000 });
        await publicRadio.click();
        await humanDelay(500);
      }

      const visDoneBtn = visPopup.locator('ytcp-button#save-button, #save-button').first();
      await visDoneBtn.waitFor({ state: 'visible', timeout: 10000 });
      await visDoneBtn.click();
      await humanDelay(800);

      if (dryRun) {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shotPath = path.join(LOGS_DIR, `youtube-dryrun-${job.id}-${Date.now()}.png`);
        await page.screenshot({ path: shotPath, fullPage: true });
        await writeLog('INFO', `[YouTube DRY-RUN] Da dien xong video ${job.fileName} (UI moi). Anh xac nhan: ${shotPath}`);
        return { dryRun: true, screenshotPath: shotPath };
      }

      // Bam nut "Luu" (Save) o goc tren phai trang Chi tiet video
      await fullPageSaveBtn.scrollIntoViewIfNeeded().catch(() => {});
      await fullPageSaveBtn.waitFor({ state: 'visible', timeout: 15000 });
      const saveDisabled = await fullPageSaveBtn.getAttribute('disabled').catch(() => null);
      const saveAriaDisabled = await fullPageSaveBtn.getAttribute('aria-disabled').catch(() => null);
      if (saveDisabled === null && saveAriaDisabled !== 'true') {
        await fullPageSaveBtn.click();
        await humanDelay(1200);
      }

      // Cho xac nhan da luu (toast "Da luu..." hoac nut Luu tro ve trang thai disabled)
      const saveDeadline = Date.now() + 30000;
      let savedOk = false;
      const savedToast = page.getByText(/Đã lưu các thay đổi|Đã lưu|Changes saved|Video đã được lên lịch|Video scheduled/i).first();
      while (Date.now() < saveDeadline) {
        if (await savedToast.isVisible().catch(() => false)) {
          savedOk = true;
          break;
        }
        const dis = await fullPageSaveBtn.getAttribute('disabled').catch(() => null);
        const ariaDis = await fullPageSaveBtn.getAttribute('aria-disabled').catch(() => null);
        if (dis !== null || ariaDis === 'true') {
          savedOk = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!savedOk) {
        throw new Error('YOUTUBE_DANG_THAT_BAI: Khong thay xac nhan luu thay doi tren trang Chi tiet video.');
      }

      // Neu video nang (>400MB) van dang tai len o thanh goc duoi phai, cho tai len 100% truoc khi dong tab
      await waitForYoutubeUploadCompleteIfActive(page, job.fileName, uploadTimeoutMs);
      return { dryRun: false };
    }

    // ==================== NHANH B: GIAO DIEN WIZARD 4 BUOC (UI CU) ====================
    // Bam "Tiếp" (Next) 3 lan qua Video elements -> Checks -> Visibility
    for (let step = 0; step < 3; step += 1) {
      const nextBtn = page
        .locator('ytcp-uploads-dialog #next-button:visible, ytcp-uploads-dialog [aria-label="Tiếp"]:visible, ytcp-uploads-dialog [aria-label="Next"]:visible, #next-button:visible')
        .first();
      const timeoutForStep = step === 0 ? 45000 : 25000;
      await nextBtn.waitFor({ state: 'visible', timeout: timeoutForStep }).catch(async (err) => {
        const screenInfo = await describeYoutubeCurrentScreen(page);
        throw new Error(`${err.message} | step=${step + 1}/3 | ${screenInfo}`);
      });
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

      await applyYoutubeScheduleDateAndTime(page, page, effectiveIso, actionDelayMs);
    } else {
      const publicRadio = page
        .locator('tp-yt-paper-radio-button[name="PUBLIC"]')
        .or(page.getByText(/^(Công khai|Public)$/i))
        .first();
      await publicRadio.click();
      await humanDelay(500);
    }

    const doneBtn = page.locator('ytcp-uploads-dialog #done-button:visible, #done-button:visible').first();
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
        /Xử lý video|Video processing|Video của bạn sẽ (?:được )?chuyển sang chế độ công khai vào lúc|sau khi quá trình tải lên và xử lý kết thúc|sau khi quá trình xử lý độ phân giải chuẩn (SD) hoàn tất|Đã lên lịch video|Video đã được lên lịch|Đã xuất bản video|Video đã được xuất bản|Video scheduled|Your video will be set to public|Video published|Đã hoàn tất quá trình tải lên/i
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
      const screenInfo = await describeYoutubeCurrentScreen(page);
      throw new Error(`YOUTUBE_DANG_THAT_BAI: Khong thay thong bao xac nhan sau khi bam Len lich / Xuat ban (${screenInfo}).`);
    }

    // Neu video nang van dang hien "Da tai duoc XX%", cho tai xong 100% truoc khi bam Dong / dong tab
    await waitForYoutubeUploadCompleteIfActive(page, job.fileName, uploadTimeoutMs);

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
