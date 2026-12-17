const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString, getMinValidStartTimeMs } = require('./queueManager');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  loadThreadsConfig,
  getPendingThreadsJobs,
  updateThreadsJobStatus
} = require('./threadsQueueManager');

const THREADS_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_threads');

let stopRequested = false;
let activeBrowserContext = null;

async function requestStopThreads(force = false) {
  stopRequested = true;
  if (force && activeBrowserContext) {
    try {
      await activeBrowserContext.close();
    } catch (_) {}
    activeBrowserContext = null;
  }
}

async function launchThreadsPersistentContext() {
  fsSync.mkdirSync(THREADS_PROFILE_DIR, { recursive: true });
  const options = { headless: false, viewport: null, args: getAutoMinimizeArgs({ loginOnly: false }) };
  try {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, {
      ...options,
      channel: 'chrome'
    });
  } catch {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, options);
  }
}

const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const THREADS_LOG_FILE = path.join(LOGS_DIR, 'threads-worker.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(THREADS_LOG_FILE, line + '\n', 'utf8');
}

async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((r) => setTimeout(r, ms));
}

async function processSingleThreadsPost(context, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(cfg.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(cfg.actionDelayMs) || 1200;
  const targetUrl = (cfg.threadsUrl || 'https://www.threads.com/').trim();

  let page = null;
  try {
    page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(actionDelayMs);

    // Buoc 1 & 2: Kiem tra dang nhap & mo khung soan bai (ho tro nhieu selector thuc te cua Threads)
    const composerCandidates = [
      page.getByRole('button', { name: 'Thread mới' }).first(),
      page.getByRole('button', { name: 'New thread' }).first(),
      page.locator('[role="button"][aria-label="Tạo"], [role="button"][aria-label="Create"], a[aria-label="Tạo"], a[aria-label="Create"]').first(),
      page.getByText('Có gì mới?', { exact: true }).first(),
      page.getByText("What's new?", { exact: true }).first(),
      page.getByRole('button', { name: 'Đăng', exact: true }).first()
    ];

    let newThreadBtn = null;
    const composerDeadline = Date.now() + 15000;
    while (Date.now() < composerDeadline && !newThreadBtn) {
      for (const cand of composerCandidates) {
        if (await cand.isVisible().catch(() => false)) {
          newThreadBtn = cand;
          break;
        }
      }
      if (!newThreadBtn) await new Promise((r) => setTimeout(r, 300));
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

    if (!newThreadBtn) {
      const loggedOut = await isThreadsLoggedOut(page);
      if (loggedOut) {
        throw new Error('CHUA_DANG_NHAP_THREADS: Tài khoản Threads chưa đăng nhập. Hãy bấm nút "Đăng nhập lại" trên Tab Threads.');
      }
      throw new Error(
        `THREADS_UI_SELECTOR_CHANGED [step=open_composer] url=${page.url()} | tried=Thread mới, New thread, Tạo, Create, Có gì mới?, What's new?, Đăng`
      );
    }

    await newThreadBtn.click();
    const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('[role="textbox"]') }).last();
    await dialog.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error(`THREADS_UI_SELECTOR_CHANGED [step=caption_input] url=${page.url()} | selector=[role="dialog"] [role="textbox"]`);
    });
    await humanDelay(actionDelayMs);

    // Buoc 3: Dien noi dung van ban (caption) - bao toan xuong dong (\n)
    if (job.caption) {
      const textbox = dialog.locator('[role="textbox"]').first();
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

    // Buoc 3b: Chon Cong dong / Chu de neu job.community khac rong
    const community = typeof job.community === 'string' ? job.community.trim() : '';
    if (community) {
      const topicInput = dialog.locator('input[placeholder="Cộng đồng hoặc chủ đề"]').first();
      await topicInput.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
        throw new Error(`THREADS_UI_SELECTOR_CHANGED [step=community_picker] url=${page.url()} | selector=input[placeholder*="Chủ đề"]`);
      });
      await topicInput.click();
      await topicInput.fill(community);
      await humanDelay(1000);

      const suggestion = page
        .locator('[role="option"], [role="menuitem"], [role="listbox"] [role="button"]')
        .filter({ hasText: new RegExp(community.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') })
        .first();

      if ((await suggestion.count()) > 0 && (await suggestion.isVisible().catch(() => false))) {
        await suggestion.click();
      } else {
        await page.keyboard.press('Enter');
      }
      await humanDelay(actionDelayMs);
    }

    // Buoc 4: Tai file anh/video neu co
    if (job.filePath) {
      const fileInput = dialog.locator('input[type="file"]').first();
      await fileInput.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {
        throw new Error(`THREADS_UI_SELECTOR_CHANGED [step=media_input] url=${page.url()} | selector=input[type="file"]`);
      });
      await fileInput.setInputFiles(job.filePath);
      await writeLog('INFO', `[Threads] Da chon media ${job.fileName}, dang cho tai len...`);

      const mediaReady = dialog.locator('[role="button"][aria-label="Hành động với file đính kèm"], video, img').first();
      await mediaReady.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
      await humanDelay(actionDelayMs);
    }

    // Buoc 5: Len lich neu publishMode === "schedule"
    if (cfg.publishMode === 'schedule') {
      let effectiveIso = job.scheduledAt;
      const ms = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
        effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
        await writeLog('WARN', `[Threads] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
      }

      const vnDate = new Date(new Date(effectiveIso).getTime() + 7 * 60 * 60 * 1000);
      const targetDay = String(vnDate.getUTCDate());
      const targetHour = String(vnDate.getUTCHours()).padStart(2, '0');
      const targetMinute = String(vnDate.getUTCMinutes()).padStart(2, '0');
      const expectedTimeStr = `${targetHour}:${targetMinute}`;

      const moreBtn = dialog.getByRole('button', { name: 'Xem thêm' }).first();
      await moreBtn.waitFor({ state: 'visible', timeout: 8000 });
      await moreBtn.click();
      await humanDelay(600);

      const scheduleMenuItem = page
        .locator('[role="menuitem"]')
        .filter({ hasText: /Lên lịch/i })
        .first();
      await scheduleMenuItem.waitFor({ state: 'visible', timeout: 8000 });
      await scheduleMenuItem.click();
      await humanDelay(800);

      const doneBtn = page.getByRole('button', { name: 'Xong' }).last();
      await doneBtn.waitFor({ state: 'visible', timeout: 8000 });

      const hourInput = page.locator('input[placeholder="hh"]').last();
      const minInput = page.locator('input[placeholder="mm"]').last();
      await hourInput.waitFor({ state: 'visible', timeout: 8000 });

      // Chon ngay tren lich neu co (nam trong cung popup voi nut Xong)
      const scheduleContainer = doneBtn.locator('xpath=ancestor::div[3]');
      const dayCell = scheduleContainer.getByText(targetDay, { exact: true }).first();
      if (await dayCell.isVisible().catch(() => false)) {
        await dayCell.click({ force: true });
        await humanDelay(400);
      }

      // Dien Gio (00-23) va Phut (00-59)
      await hourInput.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.type(targetHour, { delay: 30 });
      await humanDelay(250);

      await minInput.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.type(targetMinute, { delay: 30 });
      await humanDelay(300);

      await doneBtn.click();
      await doneBtn.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
      await humanDelay(600);

      // Xac minh banner "Đăng vào HH:mm ..."
      const bannerText = await dialog
        .getByText(/Đăng vào/i)
        .first()
        .innerText()
        .catch(() => '');
      if (!bannerText.includes(expectedTimeStr)) {
        throw new Error(
          `CHUA_CAP_NHAT_LICH_THREADS: Ky vong "${expectedTimeStr}" nhung banner dang hien thi "${bannerText}".`
        );
      }
    }

    // Buoc 6: Dry-run hoac Dang/Len lich that
    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const shotPath = path.join(LOGS_DIR, `threads-dryrun-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await writeLog('INFO', `[Threads DRY-RUN] Da dien xong bai ${job.fileName}. Anh xac nhan: ${shotPath}`);
      return { dryRun: true, screenshotPath: shotPath };
    }

    const submitBtn = dialog.getByRole('button', { name: /Lên lịch|Đăng/i }).last();
    await submitBtn.click();
    await dialog.waitFor({ state: 'hidden', timeout: 60000 }).catch(() => {
      throw new Error('THREADS_DANG_THAT_BAI: Khung soan bai khong dong sau khi bam nut Dang/Len lich.');
    });
    return { dryRun: false };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `threads-error-${job.id}-${Date.now()}.png`);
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

async function runThreadsQueue(options = {}) {
  stopRequested = false;
  const dryRun = Boolean(options.dryRun);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
  const cfg = await loadThreadsConfig();
  let pending = await getPendingThreadsJobs();

  if (pending.length === 0) {
    await writeLog('INFO', '[Threads] Khong co job PENDING nao.');
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }
  if (limit < pending.length) pending = pending.slice(0, limit);

  await writeLog('INFO', `[Threads] Bat dau phien (${dryRun ? 'DRY-RUN' : 'REAL'}) voi ${pending.length} job.`);
  let context;
  try {
    context = await launchThreadsPersistentContext();
    activeBrowserContext = context;
    const pages = context.pages();
    if (pages.length === 0) await context.newPage();
    else for (let i = 1; i < pages.length; i += 1) await pages[i].close().catch(() => {});
  } catch (openErr) {
    const openMsg = openErr && openErr.message ? openErr.message : String(openErr || '');
    if (
      openMsg.includes('Failed to open a new tab') ||
      openMsg.includes('Target.createTarget') ||
      openMsg.includes('SingletonLock') ||
      openMsg.includes('ProcessSingleton')
    ) {
      await writeLog('WARN', `[Threads] Xung dot khoa profile Chrome: ${openMsg}`);
      throw new Error(
        'PROFILE_DANG_MO: Profile Chrome Threads đang được mở (có thể là cửa sổ Đăng nhập lại). Vui lòng đóng hoàn toàn cửa sổ Chrome đó rồi bấm chạy lại.'
      );
    }
    throw openErr;
  }
  if (cfg.autoMinimizeWindow !== false) {
    await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
  } else {
    await writeLog('INFO', '[Threads] Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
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
        await processSingleThreadsPost(context, job, cfg, { dryRun });
        if (!dryRun) {
          await updateThreadsJobStatus(job.id, 'DONE', { error: null });
        }
        consecutiveErrors = 0;
        succeeded += 1;
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;
        if (!dryRun) {
          await updateThreadsJobStatus(job.id, 'FAILED', {
            error: err.message,
            screenshotPath: err._screenshotPath || null
          });
        }
        await writeLog('ERROR', `[Threads] Job ${job.id} that bai (${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message}`);
        if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          await writeLog('WARN', '[Threads] CIRCUIT BREAKER KICH HOAT: Dung phien chay.');
          break;
        }
      }
    }
  } finally {
    if (activeBrowserContext) {
      await activeBrowserContext.close().catch(() => {});
      activeBrowserContext = null;
    } else {
      await context.close().catch(() => {});
    }
  }

  return { processed, succeeded, failed, circuitBroken, dryRun };
}

module.exports = {
  processSingleThreadsPost,
  runThreadsQueue,
  requestStopThreads
};
