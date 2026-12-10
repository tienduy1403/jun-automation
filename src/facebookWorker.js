const fs = require('fs/promises');
const path = require('path');
const { ROOT_DIR, toLocalISOString, getMinValidStartTimeMs } = require('./queueManager');
const {
  loadFacebookConfig,
  getPendingFacebookJobs,
  updateFacebookJobStatus
} = require('./facebookQueueManager');
const { launchFacebookPersistentContext } = require('./inspectFacebookDom');
const { minimizeBrowserWindow } = require('./browserWindowHelper');

const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const FB_LOG_FILE = path.join(LOGS_DIR, 'facebook-worker.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(FB_LOG_FILE, line + '\n', 'utf8');
}

async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((r) => setTimeout(r, ms));
}

async function processSingleFacebookPost(context, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(cfg.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(cfg.actionDelayMs) || 1200;
  const targetUrl = (cfg.facebookUrl || 'https://www.facebook.com/post/create').trim();

  let page = null;
  try {
    page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(actionDelayMs);

    if (/login|checkpoint/i.test(page.url())) {
      throw new Error(`CHUA_DANG_NHAP_FACEBOOK: Trinh duyet bi chuyen huong toi ${page.url()}`);
    }

    // Upload video qua input[type="file"]
    const fileInput = page.locator('input[type="file"][accept*="video/mp4"], input[type="file"]').last();
    await fileInput.waitFor({ state: 'attached', timeout: 20000 }).catch(() => {
      throw new Error('KHONG_TIM_THAY_INPUT_FACEBOOK: Khong thay input[type="file"] tren trang tao bai.');
    });
    await fileInput.setInputFiles(job.filePath);
    await writeLog('INFO', `[Facebook] Da chon video ${job.fileName}, dang cho tai len...`);

    // Cho textbox mo ta thuoc phim hien thi
    const textbox = page.locator('[role="textbox"][aria-label*="Mô tả"], [role="textbox"]').first();
    await textbox.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
    await humanDelay(actionDelayMs);

    // Dien caption (bao toan xuong dong)
    if (job.caption) {
      await textbox.click();
      const lines = String(job.caption).split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].length > 0) {
          await page.keyboard.insertText(lines[i]);
        }
        if (i < lines.length - 1) {
          await page.keyboard.press('Enter');
        }
      }
      await humanDelay(actionDelayMs);
    }

    // Gan San pham lien ket tiep thi (Affiliate) neu job.affiliateUrl khac rong
    const affiliateUrl = typeof job.affiliateUrl === 'string' ? job.affiliateUrl.trim() : '';
    const affiliateTitle = typeof job.affiliateTitle === 'string' ? job.affiliateTitle.trim() : '';
    if (affiliateUrl) {
      const affBtn = page
        .locator('[role="button"]')
        .filter({ hasText: /Thêm sản phẩm/i })
        .first();
      await affBtn.waitFor({ state: 'visible', timeout: 15000 });
      await affBtn.scrollIntoViewIfNeeded().catch(() => {});
      await affBtn.click();
      await humanDelay(800);

      const affDialog = page
        .locator('[role="dialog"][aria-label="Thêm sản phẩm liên kết tiếp thị"]')
        .last();
      await affDialog.waitFor({ state: 'visible', timeout: 10000 });

      const textInputs = page.locator('input[type="text"]:visible');
      const urlInput = textInputs.nth(0);
      await urlInput.waitFor({ state: 'visible', timeout: 8000 });
      await urlInput.click();
      await urlInput.fill(affiliateUrl);
      await humanDelay(400);

      if (affiliateTitle && (await textInputs.count()) >= 2) {
        const titleInput = textInputs.nth(1);
        await titleInput.click();
        await titleInput.fill(affiliateTitle);
        await humanDelay(400);
      }

      const saveAffBtn = page.locator('[role="button"][aria-label="Lưu"]').last();
      await saveAffBtn.waitFor({ state: 'visible', timeout: 8000 });
      await page.waitForFunction(
        (btn) => btn && !btn.hasAttribute('disabled') && btn.getAttribute('aria-disabled') !== 'true',
        await saveAffBtn.elementHandle(),
        { timeout: 8000 }
      ).catch(() => {});
      await saveAffBtn.click();
      await affDialog.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      await humanDelay(actionDelayMs);
    }

    // Len lich neu publishMode === "schedule"
    if (cfg.publishMode === 'schedule') {
      let effectiveIso = job.scheduledAt;
      const ms = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
        effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
        await writeLog('WARN', `[Facebook] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
      }

      const scheduleBtn = page
        .locator('[role="button"]')
        .filter({ hasText: /^Lên lịch$/i })
        .or(page.locator('[role="button"][aria-label="Lên lịch đăng bài"]'))
        .first();
      await scheduleBtn.waitFor({ state: 'visible', timeout: 15000 });
      await scheduleBtn.click();
      await humanDelay(800);

      const scheduleDialog = page.locator('[role="dialog"][aria-label="Lựa chọn lịch đăng"]').last();
      await scheduleDialog.waitFor({ state: 'visible', timeout: 10000 });

      const doneBtn = page.locator('[role="button"][aria-label="Xong"]').last();
      await doneBtn.click();
      await scheduleDialog.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
      await humanDelay(actionDelayMs);
    }

    const submitPattern =
      cfg.publishMode === 'schedule'
        ? /^(Lên lịch đăng bài|Lên lịch|Schedule post|Schedule)$/i
        : /^(Đăng|Đăng bài|Post|Publish)$/i;

    const submitBtn = page
      .locator('[role="button"]:visible:not([aria-disabled="true"])')
      .filter({ hasText: submitPattern })
      .last();
    await submitBtn.waitFor({ state: 'visible', timeout: 30000 });

    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const shotPath = path.join(LOGS_DIR, `fb-dryrun-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await writeLog('INFO', `[Facebook DRY-RUN] Da dien xong bai ${job.fileName}. Anh xac nhan: ${shotPath}`);
      return { dryRun: true, screenshotPath: shotPath };
    }

    await submitBtn.click();
    await page.waitForURL((url) => !url.href.includes('/post/create'), { timeout: 60000 }).catch(() => {
      throw new Error('FACEBOOK_DANG_THAT_BAI: Trang khong chuyen huong sau khi bam Len lich dang bai / Dang.');
    });
    return { dryRun: false };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `fb-error-${job.id}-${Date.now()}.png`);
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

async function runFacebookQueue(options = {}) {
  const dryRun = Boolean(options.dryRun);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
  const cfg = await loadFacebookConfig();
  let pending = await getPendingFacebookJobs();

  if (pending.length === 0) {
    await writeLog('INFO', '[Facebook] Khong co job PENDING nao.');
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }
  if (limit < pending.length) pending = pending.slice(0, limit);

  await writeLog('INFO', `[Facebook] Bat dau phien (${dryRun ? 'DRY-RUN' : 'REAL'}) voi ${pending.length} job.`);
  const context = await launchFacebookPersistentContext();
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
    for (const job of pending) {
      processed += 1;
      try {
        await processSingleFacebookPost(context, job, cfg, { dryRun });
        if (!dryRun) {
          await updateFacebookJobStatus(job.id, 'DONE', { error: null });
        }
        consecutiveErrors = 0;
        succeeded += 1;
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;
        if (!dryRun) {
          await updateFacebookJobStatus(job.id, 'FAILED', {
            error: err.message,
            screenshotPath: err._screenshotPath || null
          });
        }
        await writeLog('ERROR', `[Facebook] Job ${job.id} that bai (${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message}`);
        if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          await writeLog('WARN', '[Facebook] CIRCUIT BREAKER KICH HOAT: Dung phien chay.');
          break;
        }
      }
    }
  } finally {
    await context.close().catch(() => {});
  }

  return { processed, succeeded, failed, circuitBroken, dryRun };
}

module.exports = {
  processSingleFacebookPost,
  runFacebookQueue
};
