const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString } = require('./queueManager');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  loadChiakiConfig,
  getPendingChiakiJobs,
  updateChiakiJobStatus
} = require('./chiakiQueueManager');

const CHIAKI_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_chiaki');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const CHIAKI_LOG_FILE = path.join(LOGS_DIR, 'chiaki-worker.log');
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

const chiakiStatus = {
  running: false,
  phase: 'IDLE',
  stepText: '',
  currentFile: null,
  nextRunAt: null
};

function getChiakiStatus() {
  return { ...chiakiStatus };
}

function setChiakiStatus(patch) {
  Object.assign(chiakiStatus, patch);
}

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(CHIAKI_LOG_FILE, line + '\n', 'utf8');
}

function openChiakiLoginChrome() {
  fsSync.mkdirSync(CHIAKI_PROFILE_DIR, { recursive: true });
  const child = spawn(
    CHROME_BIN,
    [
      `--user-data-dir=${CHIAKI_PROFILE_DIR}`,
      '--no-first-run',
      '--no-default-browser-check',
      'https://seller.chiaki.vn/login'
    ],
    { detached: true, stdio: 'ignore' }
  );
  child.unref();
  return { pid: child.pid, profileDir: CHIAKI_PROFILE_DIR };
}

const CHIAKI_LOGIN_URL = 'https://seller.chiaki.vn/login';
let chiakiReloginContext = null;
let chiakiReloginOpening = false;

function isChiakiReloginOpen() {
  return Boolean(chiakiReloginContext || chiakiReloginOpening);
}

async function openChiakiReloginSession() {
  if (chiakiStatus.running) {
    const err = new Error('Chiaki Video Worker đang chạy. Vui lòng dừng worker trước khi đăng nhập lại.');
    err.statusCode = 409;
    throw err;
  }
  if (chiakiReloginOpening) {
    const err = new Error('Đang mở cửa sổ Chrome đăng nhập Chiaki Video. Vui lòng chờ vài giây.');
    err.statusCode = 409;
    throw err;
  }
  if (chiakiReloginContext) {
    try {
      const p = chiakiReloginContext.pages()[0];
      if (p && !p.isClosed()) {
        await p.bringToFront();
        return {
          ok: true,
          alreadyOpen: true,
          profilePath: CHIAKI_PROFILE_DIR,
          url: CHIAKI_LOGIN_URL,
          message: 'Cửa sổ đăng nhập Chiaki Video đang mở sẵn. Hãy đăng nhập xong rồi đóng hoàn toàn cửa sổ đó.'
        };
      }
    } catch (_) {}
    chiakiReloginContext = null;
  }

  chiakiReloginOpening = true;
  try {
    fsSync.mkdirSync(CHIAKI_PROFILE_DIR, { recursive: true });
    await writeLog('INFO', `[chiaki:relogin] Dang mo Chrome dang nhap lai voi profile: ${CHIAKI_PROFILE_DIR} -> ${CHIAKI_LOGIN_URL}`);

    const launchOpts = {
      headless: false,
      viewport: null,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    };
    let ctx;
    try {
      ctx = await chromium.launchPersistentContext(CHIAKI_PROFILE_DIR, {
        ...launchOpts,
        channel: 'chrome'
      });
    } catch (chromeErr) {
      await writeLog('WARN', `[chiaki:relogin] channel chrome loi (${chromeErr.message}), thu Chromium mac dinh...`);
      ctx = await chromium.launchPersistentContext(CHIAKI_PROFILE_DIR, launchOpts);
    }

    chiakiReloginContext = ctx;
    ctx.on('close', () => {
      chiakiReloginContext = null;
      writeLog('INFO', `[chiaki:relogin] Da dong cua so dang nhap lai Chiaki Video (profile: ${CHIAKI_PROFILE_DIR}).`).catch(() => {});
    });

    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(CHIAKI_LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
      writeLog('WARN', `[chiaki:relogin] goto canh bao: ${e.message}`).catch(() => {});
    });

    return {
      ok: true,
      alreadyOpen: false,
      profilePath: CHIAKI_PROFILE_DIR,
      url: CHIAKI_LOGIN_URL,
      message: `Đã mở Chrome thật (profile Chiaki Video: ${CHIAKI_PROFILE_DIR}). Hãy đăng nhập xong, đóng hoàn toàn cửa sổ Chrome đó rồi bấm chạy lại.`
    };
  } catch (err) {
    chiakiReloginContext = null;
    throw err;
  } finally {
    chiakiReloginOpening = false;
  }
}

function isLoginRedirect(url) {
  if (!url) return false;
  return url.includes('/login') || url.includes('accounts.google.com');
}

async function processSingleChiakiVideo(page, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const title = String(job.title || path.parse(job.fileName || 'video').name).trim().slice(0, 120);
  const description = String(job.description || '').trim().slice(0, 500);
  const productKeyword = String(job.productKeyword || '').normalize('NFC').replace(/\s+/g, ' ').trim();

  await writeLog('INFO', `Bắt đầu xử lý video: ${job.fileName} (dryRun=${dryRun})`);
  setChiakiStatus({
    running: true,
    phase: 'PROCESSING',
    stepText: 'Đang mở form và tải video lên...',
    currentFile: job.fileName,
    nextRunAt: null
  });

  await page.goto('https://seller.chiaki.vn/videos', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1200);

  if (isLoginRedirect(page.url())) {
    throw new Error('CHUA_DANG_NHAP: Phiên đăng nhập Chiaki đã hết hạn. Vui lòng bấm "Đăng nhập lại".');
  }

  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      if (attempt === 2) {
        setChiakiStatus({ stepText: 'Đang thử tải video lên lại (lần 2/2)...' });
      }
      const addBtn = page.locator('button[ng-click="addVideo()"]').first();
      await addBtn.waitFor({ state: 'visible', timeout: 15000 });
      await addBtn.click();
      await page.waitForTimeout(800);

      const beforeRemoveCount = await page.evaluate(() => {
        return document.querySelectorAll('[ng-click*="remove"], [ng-click*="delete"], .fa-times, .fa-close').length;
      });

      const fileInput = page.locator('input[type="file"][accept="video/*"]').first();
      await fileInput.setInputFiles(job.videoPath);
      await writeLog('INFO', `[CHIAKI-UPLOAD] Dang tai video len Chiaki (lan ${attempt}/2), cho hien thi khung xem truoc... (${job.videoPath})`);
      setChiakiStatus({ stepText: attempt === 2 ? 'Đang thử tải video lên lại (lần 2/2)...' : 'Đang chờ video tải lên hoàn tất...' });

      const uploadHandle = await page.waitForFunction((prevRemoveCount) => {
        const errEl = document.querySelector('.alert-danger, .toast-error, .ng-toast__message--danger');
        if (errEl) {
          const r = errEl.getBoundingClientRect();
          const txt = (errEl.innerText || '').trim();
          if (r.width > 0 && r.height > 0 && txt) {
            return { error: txt };
          }
        }

        const saveBtn = document.querySelector('button[ng-click="save()"]');
        const saveReady = saveBtn && !saveBtn.disabled;
        if (!saveReady) return false;

        const videoEl = [...document.querySelectorAll('video')].find((v) => {
          const r = v.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        if (videoEl) return { ok: true, reason: 'video-element' };

        const curRemoveCount = document.querySelectorAll('[ng-click*="remove"], [ng-click*="delete"], .fa-times, .fa-close').length;
        if (curRemoveCount > prevRemoveCount) return { ok: true, reason: 'preview-remove-btn' };

        const fileEl = document.querySelector('input[type="file"][accept="video/*"]');
        if (fileEl) {
          const r = fileEl.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) return { ok: true, reason: 'file-input-replaced' };
        }

        if (window.angular) {
          const titleEl = document.querySelector('input[ng-model="video.title"]');
          const scope = titleEl ? window.angular.element(titleEl).scope() : null;
          const v = scope && scope.video;
          if (v && (v.video_url || v.url || v.file_url || v.video || v.thumbnail || v.thumbnail_url)) {
            return { ok: true, reason: 'angular-scope' };
          }
        }

        return false;
      }, beforeRemoveCount, { timeout: 90000, polling: 500 });

      const uploadResult = await uploadHandle.jsonValue();
      if (uploadResult && uploadResult.error) {
        throw new Error(`CHIAKI_UPLOAD_ERROR: ${uploadResult.error}`);
      }
      break;
    } catch (uploadErr) {
      const errMsg = uploadErr.message || String(uploadErr);
      if (attempt === 1 && errMsg.includes('CHIAKI_UPLOAD_ERROR') && !shouldStop()) {
        await writeLog('WARN', `[CHIAKI-UPLOAD] Gap loi CHIAKI_UPLOAD_ERROR lan 1 voi ${job.fileName}, dong form va thu lai sau 5 giay...`);
        const closeBtn = page.locator('button[ng-click="closeForm()"]').first();
        if (await closeBtn.count() > 0 && await closeBtn.isVisible()) {
          await closeBtn.click().catch(() => {});
          await page.waitForTimeout(2000);
        }
        if (await page.locator('button[ng-click="closeForm()"]').first().isVisible().catch(() => false)) {
          await page.goto('https://seller.chiaki.vn/videos', { waitUntil: 'networkidle', timeout: 30000 }).catch(() => {});
        }
        for (let elapsed = 0; elapsed < 5000; elapsed += 500) {
          if (shouldStop()) throw new Error('Đã nhận lệnh dừng từ người dùng.');
          await page.waitForTimeout(500);
        }
        continue;
      }
      throw uploadErr;
    }
  }
  await page.waitForTimeout(500);
  await writeLog('INFO', '[CHIAKI-UPLOAD] Da xac nhan video va anh bia hien thi xong, tiep tuc dien form...');
  setChiakiStatus({ stepText: 'Đang điền tiêu đề, mô tả & gắn sản phẩm...' });

  const titleInput = page.locator('input[ng-model="video.title"]').first();
  await titleInput.waitFor({ state: 'visible', timeout: 10000 });
  await titleInput.fill(title);

  const descInput = page.locator('textarea[ng-model="video.description"]').first();
  if (await descInput.count() > 0) {
    await descInput.fill(description);
  }

  if (!productKeyword) {
    throw new Error(`THIEU_TU_KHOA_SP_CHIAKI: Video "${job.fileName}" chưa có Từ khóa SP.`);
  }
  await writeLog('INFO', `[CHIAKI-PRODUCT] Video "${job.fileName}" dang tim dung tu khoa: "${productKeyword}"`);
    const openPopupBtn = page.locator('button[ng-click="openProductPopup()"]').first();
    await openPopupBtn.waitFor({ state: 'visible', timeout: 10000 });
    await openPopupBtn.click();
    await page.waitForTimeout(800);

    const searchInput = page.locator('input[ng-model="popupKeyword"]').first();
    await searchInput.waitFor({ state: 'visible', timeout: 10000 });
    await searchInput.fill(productKeyword);
    await searchInput.dispatchEvent('input');
    await searchInput.dispatchEvent('change');

    const searchBtn = page.locator('button[ng-click="searchPopupProducts()"]').first();
    await searchBtn.click();
    await page.waitForFunction(() => {
      const btn = document.querySelector('button[ng-click="searchPopupProducts()"]');
      return !btn || !btn.disabled;
    }, null, { timeout: 15000 }).catch(() => {});
    await page.waitForTimeout(1000);

    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const targetKw = norm(productKeyword);
    const itemsMeta = await page.evaluate(() => {
      return [...document.querySelectorAll('.product-popup-item')].map((el, idx) => {
        const r = el.getBoundingClientRect();
        return {
          idx,
          visible: r.width > 0 && r.height > 0,
          text: (el.innerText || '').replace(/\s+/g, ' ').trim()
        };
      });
    });

    const visibleItems = itemsMeta.filter((it) => it.visible);
    let matched = visibleItems.find((it) => norm(it.text) === targetKw);
    if (!matched) {
      matched = visibleItems.find((it) => norm(it.text).includes(targetKw));
    }

    if (!matched) {
      await writeLog('WARN', `[CHIAKI-PRODUCT] Danh sách trong popup (${visibleItems.length}): ${visibleItems.map((x) => x.text).join(' | ')}`);
      throw new Error(`Không tìm thấy sản phẩm khớp từ khóa "${productKeyword}" trong popup Chiaki`);
    }

    const targetItem = page.locator('.product-popup-item').nth(matched.idx);
    await targetItem.scrollIntoViewIfNeeded();
    const toggleBtn = targetItem.locator('.product-popup-item-toggle').first();
    await toggleBtn.waitFor({ state: 'visible', timeout: 5000 });
    const iconEl = toggleBtn.locator('i').first();
    const iconClassBefore = (await iconEl.getAttribute('class')) || '';
    if (!iconClassBefore.includes('fa-check-square')) {
      await toggleBtn.click();
      await page.waitForTimeout(400);
      const iconClassMid = (await iconEl.getAttribute('class')) || '';
      if (!iconClassMid.includes('fa-check-square')) {
        await iconEl.click({ force: true });
        await page.waitForTimeout(300);
      }
    }
    const iconClassAfter = (await iconEl.getAttribute('class')) || '';
    if (!iconClassAfter.includes('fa-check-square')) {
      throw new Error(`Không thể tích chọn sản phẩm khớp từ khóa "${matched.text}" trong popup Chiaki (thiếu fa-check-square).`);
    }
    await writeLog('INFO', `[CHIAKI-PRODUCT] Da tich chon dung san pham khop tu khoa: ${matched.text}`);
    const confirmBtn = page.locator('button[ng-click="confirmProductSelection()"]').first();
    await confirmBtn.click();
    await page.waitForTimeout(600);

  if (dryRun) {
    setChiakiStatus({ stepText: 'Đang chụp ảnh Dry Run...' });
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const dryRunShot = path.join(LOGS_DIR, `chiaki-dryrun-${Date.now()}.png`);
    await page.screenshot({ path: dryRunShot, fullPage: true });
    await writeLog('INFO', `[DRY RUN] Đã chụp ảnh kiểm tra: ${dryRunShot}. Không bấm nút Tạo video.`);
    const closeBtn = page.locator('button[ng-click="closeForm()"]').first();
    if (await closeBtn.count() > 0 && await closeBtn.isVisible()) {
      await closeBtn.click();
    }
    return { dryRun: true, screenshot: dryRunShot };
  }

  setChiakiStatus({ stepText: 'Đang lưu & tạo video...' });
  const saveBtn = page.locator('button[ng-click="save()"]').first();
  await saveBtn.waitFor({ state: 'visible', timeout: 10000 });
  await saveBtn.click();
  await writeLog('INFO', 'Đã bấm nút "Tạo video", đang chờ xử lý...');

  await page.waitForFunction(() => {
    const btn = document.querySelector('button[ng-click="save()"]');
    if (!btn) return true;
    const rect = btn.getBoundingClientRect();
    return rect.width === 0 && rect.height === 0;
  }, null, { timeout: 120000 }).catch(() => {});

  await page.waitForTimeout(1500);
  await writeLog('INFO', `Hoàn tất đăng video: ${job.fileName}`);
  return { dryRun: false };
}

async function runChiakiQueue(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : () => false;
  const cfg = await loadChiakiConfig();
  const pendingJobs = await getPendingChiakiJobs();

  if (pendingJobs.length === 0) {
    await writeLog('INFO', 'Không có video PENDING nào trong hàng đợi Chiaki.');
    return { processed: 0, success: 0, failed: 0 };
  }

  const jobsToRun = dryRun ? [pendingJobs[0]] : pendingJobs;
  fsSync.mkdirSync(CHIAKI_PROFILE_DIR, { recursive: true });

  const autoMinimize = cfg.autoMinimizeWindow !== false;
  const context = await chromium.launchPersistentContext(CHIAKI_PROFILE_DIR, {
    channel: 'chrome',
    headless: false,
    viewport: null,
    args: getAutoMinimizeArgs({ loginOnly: false })
  });

  let successCount = 0;
  let failedCount = 0;

  try {
    const page = context.pages()[0] || await context.newPage();
    if (autoMinimize) {
      await minimizeBrowserWindow(context, page).catch(() => {});
    }

    for (let i = 0; i < jobsToRun.length; i++) {
      if (shouldStop()) {
        await writeLog('WARN', 'Nhận lệnh dừng hàng đợi Chiaki.');
        break;
      }

      const job = jobsToRun[i];
      if (!dryRun) {
        await updateChiakiJobStatus(job.id, { status: 'RUNNING', errorMessage: null });
      }

      try {
        await processSingleChiakiVideo(page, job, cfg, { dryRun, shouldStop });
        if (!dryRun) {
          await updateChiakiJobStatus(job.id, {
            status: 'SUCCESS',
            errorMessage: null,
            finishedAt: toLocalISOString(new Date())
          });
        }
        successCount++;
      } catch (err) {
        failedCount++;
        const msg = err.message || String(err);
        await writeLog('ERROR', `Lỗi khi xử lý ${job.fileName}: ${msg}`);
        await fs.mkdir(LOGS_DIR, { recursive: true });
        await page.screenshot({ path: path.join(LOGS_DIR, `chiaki-error-${Date.now()}.png`), fullPage: true }).catch(() => {});

        if (!dryRun) {
          await updateChiakiJobStatus(job.id, {
            status: 'FAILED',
            errorMessage: msg,
            finishedAt: toLocalISOString(new Date())
          });
        }
        if (msg.includes('CHUA_DANG_NHAP')) {
          break;
        }
      }

      if (!dryRun && i < jobsToRun.length - 1 && !shouldStop()) {
        const waitMs = Math.max(1, Number(cfg.intervalMinutes || 15)) * 60 * 1000;
        const nextFile = jobsToRun[i + 1].fileName;
        const nextRunAt = Date.now() + waitMs;
        setChiakiStatus({
          running: true,
          phase: 'WAITING',
          stepText: 'Đang chờ giãn cách giữa các video',
          currentFile: nextFile,
          nextRunAt
        });
        await writeLog('INFO', `Chờ ${cfg.intervalMinutes || 15} phút trước video tiếp theo (${nextFile})...`);
        const stepMs = 1000;
        for (let elapsed = 0; elapsed < waitMs; elapsed += stepMs) {
          if (shouldStop()) break;
          await new Promise((r) => setTimeout(r, stepMs));
        }
      }
    }
  } finally {
    setChiakiStatus({
      running: false,
      phase: 'IDLE',
      stepText: '',
      currentFile: null,
      nextRunAt: null
    });
    await context.close().catch(() => {});
  }

  return { processed: successCount + failedCount, success: successCount, failed: failedCount };
}

module.exports = {
  CHIAKI_PROFILE_DIR,
  openChiakiLoginChrome,
  openChiakiReloginSession,
  isChiakiReloginOpen,
  runChiakiQueue,
  getChiakiStatus
};
