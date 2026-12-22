const fs = require('fs/promises');
const path = require('path');
const { ROOT_DIR, toLocalISOString, getMinValidStartTimeMs } = require('./queueManager');
const {
  loadInstagramConfig,
  getPendingInstagramJobs,
  updateInstagramJobStatus
} = require('./instagramQueueManager');
const { launchInstagramPersistentContext } = require('./inspectInstagramDom');
const { minimizeBrowserWindow } = require('./browserWindowHelper');

const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const IG_LOG_FILE = path.join(LOGS_DIR, 'instagram-worker.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

let stopRequested = false;
let activeBrowserContext = null;

async function requestStopInstagram(force = false) {
  stopRequested = true;
  if (force && activeBrowserContext) {
    try {
      await activeBrowserContext.close();
    } catch (_) {}
    activeBrowserContext = null;
  }
}

async function writeLog(level, message) {
  const line = `[${toLocalISOString(new Date())}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') console.error(line);
  else console.log(line);
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(IG_LOG_FILE, line + '\n', 'utf8');
}

async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((r) => setTimeout(r, ms));
}

function convert24hTo12h(hour24) {
  const h = Number(hour24);
  if (h === 0) return { hour12: 12, hour12Str: '12', meridiem: 'AM' };
  if (h === 12) return { hour12: 12, hour12Str: '12', meridiem: 'PM' };
  if (h > 12) {
    const h12 = h - 12;
    return { hour12: h12, hour12Str: String(h12).padStart(2, '0'), meridiem: 'PM' };
  }
  return { hour12: h, hour12Str: String(h).padStart(2, '0'), meridiem: 'AM' };
}

async function processSingleInstagramPost(context, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(cfg.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(cfg.actionDelayMs) || 1200;
  const targetUrl = (cfg.instagramUrl || 'https://www.instagram.com/').trim();

  let page = null;
  try {
    page = await context.newPage();
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(actionDelayMs);

    const hasLoginForm = await page.locator('input[name="username"]').first().isVisible().catch(() => false);
    if (/accounts\/login|challenge/i.test(page.url()) || hasLoginForm) {
      throw new Error(`CHUA_DANG_NHAP_INSTAGRAM: Trinh duyet chua dang nhap (${page.url()}).`);
    }

    // Mo hop thoai Tao bai viet moi (ho tro giao dien tieng Viet & tieng Anh)
    const createBySvg = page
      .locator('a, [role="link"], [role="button"]')
      .filter({
        has: page.locator(
          'svg[aria-label="Bài viết mới"], svg[aria-label="Tạo"], svg[aria-label="New post"], svg[aria-label="Create"]'
        )
      })
      .first();
    const createByText = page
      .locator('a, [role="link"], [role="button"]')
      .filter({ hasText: /^(Tạo|Create)$/i })
      .first();
    const createBtn = createBySvg.or(createByText).first();

    await createBtn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {
      throw new Error('KHONG_TIM_THAY_NUT_TAO: Khong thay nut Tao (+ Create) tren thanh dieu huong.');
    });
    await createBtn.click();
    await humanDelay(800);

    // Neu Instagram mo menu phu (Bai viet / Video truc tiep), chon "Bài viết" / "Post"
    const postMenuItem = page.getByText(/^(Bài viết|Post)$/i).first();
    if (await postMenuItem.isVisible().catch(() => false)) {
      await postMenuItem.click();
      await humanDelay(600);
    }

    const dialog = page.locator('[role="dialog"]').last();
    await dialog.waitFor({ state: 'visible', timeout: 10000 });

    // Upload media qua input[type="file"]
    const fileInput = dialog.locator('input[type="file"]').first();
    await fileInput.waitFor({ state: 'attached', timeout: 15000 });
    await fileInput.setInputFiles(job.filePath);
    await writeLog('INFO', `[Instagram] Da chon media ${job.fileName}, dang cho tai len...`);
    await humanDelay(1500);

    // Buoc "Cat": chon ty le "Goc" (Original) truoc khi bam "Tiep"
    const cropBtn = dialog
      .locator('[role="button"]')
      .filter({ hasText: /Chọn kích thước cắt|Select crop/i })
      .or(dialog.locator('svg[aria-label="Chọn cắt"], svg[aria-label="Select crop"]'))
      .first();
    try {
      await cropBtn.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
      await cropBtn.click();
      await humanDelay(500);
      const origOption = dialog.getByText(/^(Gốc|Original)$/i).first();
      if (await origOption.isVisible().catch(() => false)) {
        await origOption.click();
        await humanDelay(500);
      }
    } catch {}

    // Bam "Tiếp" qua buoc Cat va Chinh sua (toi da 2 lan)
    for (let step = 0; step < 2; step += 1) {
      const nextBtn = dialog.locator('[role="button"]').filter({ hasText: /^Tiếp$|^Next$/i }).first();
      await nextBtn.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
      await nextBtn.click();
      await humanDelay(actionDelayMs);
    }

    // Dien chu thich (Caption)
    const textbox = dialog.locator('[role="textbox"][aria-label*="chú thích" i], [role="textbox"]').first();
    await textbox.waitFor({ state: 'visible', timeout: 15000 });
    if (job.caption) {
      await textbox.click();
      const lines = String(job.caption).split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (lines[i].length > 0) await page.keyboard.insertText(lines[i]);
        if (i < lines.length - 1) await page.keyboard.press('Enter');
      }
      await humanDelay(actionDelayMs);
    }

    // Len lich neu publishMode === "schedule"
    if (cfg.publishMode === 'schedule') {
      let effectiveIso = job.scheduledAt;
      const ms = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
        effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
        await writeLog('WARN', `[Instagram] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
      }

      const vnDate = new Date(new Date(effectiveIso).getTime() + 7 * 60 * 60 * 1000);
      const targetDay = vnDate.getUTCDate();
      const targetMonth = vnDate.getUTCMonth() + 1;
      const targetYear = vnDate.getUTCFullYear();
      const EN_MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const EN_MONTHS_FULL = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
      const enMonthShort = EN_MONTHS_SHORT[targetMonth - 1];
      const enMonthFull = EN_MONTHS_FULL[targetMonth - 1];
      const targetDateRegex = new RegExp(
        `(?:${targetDay}\\s+thg\\s+${targetMonth},\\s+${targetYear}|(?:${enMonthShort}|${enMonthFull})\\s+0?${targetDay},?\\s+${targetYear}|0?${targetDay}\\s+(?:${enMonthShort}|${enMonthFull}),?\\s+${targetYear})`,
        'i'
      );
      const targetHour = String(vnDate.getUTCHours()).padStart(2, '0');
      const targetMinute = String(vnDate.getUTCMinutes()).padStart(2, '0');

      const advBtn = dialog.locator('[role="button"]').filter({ hasText: /Cài đặt nâng cao|Advanced settings/i }).first();
      if (await advBtn.isVisible().catch(() => false)) {
        await advBtn.click();
        await humanDelay(600);
      }

      // Dinh vi chinh xac switch cua dong "Lên lịch đăng nội dung" (KHONG cham "Thêm nhãn AI")
      const scheduleLabel = dialog.getByText(/^(Lên lịch đăng nội dung|Schedule content|Schedule this post|Schedule this reel)$/i).first();
      await scheduleLabel.waitFor({ state: 'visible', timeout: 8000 });
      const scheduleRow = scheduleLabel.locator('xpath=ancestor::div[2]');
      const scheduleSwitch = scheduleRow.locator('input[type="checkbox"][role="switch"]').first();

      if (!(await scheduleSwitch.isChecked().catch(() => false))) {
        await scheduleSwitch.click({ force: true });
        await humanDelay(600);
      }

      // Chon dung Ngay trong dropdown "Ngày" neu khac ngay hien tai
      const dateDropdown = dialog
        .locator('[role="button"], button')
        .filter({
          hasText: /(?:thg\s+\d+,\s+\d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*,?\s+\d{4})/i
        })
        .first();
      if (await dateDropdown.isVisible().catch(() => false)) {
        const currentDateText = (await dateDropdown.innerText().catch(() => '')).trim();
        if (!targetDateRegex.test(currentDateText)) {
          await dateDropdown.click();
          await humanDelay(500);
          const dateOption = page.getByText(targetDateRegex).last();
          if (await dateOption.isVisible().catch(() => false)) {
            await dateOption.click({ force: true });
          } else {
            const calDay = page.getByText(new RegExp(`^${targetDay}$`)).last();
            await calDay.click({ force: true });
          }
          await humanDelay(500);
        }
      }

      const hoursInput = dialog.locator('input[role="spinbutton"][aria-label="Hours"]').first();
      if (await hoursInput.isVisible().catch(() => false)) {
        const meridiemInput = dialog
          .locator(
            'input[role="spinbutton"][aria-label*="AM" i], input[role="spinbutton"][aria-label*="PM" i], input[role="spinbutton"][aria-label*="meridiem" i], input[role="spinbutton"][aria-label*="period" i]'
          )
          .first();
        const meridiemBtn = dialog
          .locator('button, [role="button"], select')
          .filter({ hasText: /^(AM|PM)$/i })
          .first();
        const hasMeridiemInput = await meridiemInput.isVisible().catch(() => false);
        const hasMeridiemBtn = !hasMeridiemInput && (await meridiemBtn.isVisible().catch(() => false));
        const hoursMaxAttr = await hoursInput.getAttribute('aria-valuemax').catch(() => null);
        const is12HourMode = hasMeridiemInput || hasMeridiemBtn || Number(hoursMaxAttr) === 12;

        const { hour12, hour12Str, meridiem: targetMeridiem } = convert24hTo12h(vnDate.getUTCHours());
        const hourToType = is12HourMode ? hour12Str : targetHour;

        await hoursInput.click();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.type(hourToType, { delay: 30 });
        await humanDelay(250);

        const minsInput = dialog.locator('input[role="spinbutton"][aria-label="Minutes"]').first();
        await minsInput.click();
        await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
        await page.keyboard.type(targetMinute, { delay: 30 });
        await humanDelay(250);

        let actualMeridiem = '';
        if (is12HourMode) {
          if (hasMeridiemInput) {
            const readMeridiem = async () => {
              const v = (await meridiemInput.inputValue().catch(() => '')) || (await meridiemInput.getAttribute('aria-valuetext').catch(() => '')) || '';
              return v.trim().toUpperCase();
            };
            actualMeridiem = await readMeridiem();
            if (actualMeridiem !== targetMeridiem) {
              await meridiemInput.click();
              await humanDelay(150);
              await page.keyboard.press(targetMeridiem === 'AM' ? 'a' : 'p');
              await humanDelay(200);
              actualMeridiem = await readMeridiem();
              if (actualMeridiem !== targetMeridiem) {
                await page.keyboard.press('ArrowUp');
                await humanDelay(200);
                actualMeridiem = await readMeridiem();
              }
              if (actualMeridiem !== targetMeridiem) {
                await page.keyboard.press('ArrowDown');
                await humanDelay(200);
                actualMeridiem = await readMeridiem();
              }
            }
          } else if (hasMeridiemBtn) {
            actualMeridiem = (await meridiemBtn.innerText().catch(() => '')).trim().toUpperCase();
            if (actualMeridiem !== targetMeridiem) {
              await meridiemBtn.click();
              await humanDelay(250);
              const opt = page.getByText(new RegExp('^' + targetMeridiem + '$', 'i')).last();
              if (await opt.isVisible().catch(() => false)) {
                await opt.click({ force: true });
                await humanDelay(200);
              }
              actualMeridiem = (await meridiemBtn.innerText().catch(() => '')).trim().toUpperCase();
            }
          }

          const actualHourRaw = (await hoursInput.inputValue().catch(() => '')) || (await hoursInput.getAttribute('aria-valuenow').catch(() => '')) || '';
          const actualMinRaw = (await minsInput.inputValue().catch(() => '')) || (await minsInput.getAttribute('aria-valuenow').catch(() => '')) || '';
          await writeLog(
            'INFO',
            `[Instagram] Xac nhan gio hen (12h): ${actualHourRaw}:${actualMinRaw} ${actualMeridiem || '(khong doc duoc AM/PM)'} (muc tieu ${hour12Str}:${targetMinute} ${targetMeridiem}).`
          );
          if (
            Number(actualHourRaw) !== hour12 ||
            Number(actualMinRaw) !== Number(targetMinute) ||
            (actualMeridiem && actualMeridiem !== targetMeridiem)
          ) {
            throw new Error(
              `INSTAGRAM_TIME_MISMATCH: Gio tren form (${actualHourRaw}:${actualMinRaw} ${actualMeridiem}) khong khop muc tieu (${hour12Str}:${targetMinute} ${targetMeridiem}).`
            );
          }
        }
        await humanDelay(300);
      }
    }

    const submitPattern =
      cfg.publishMode === 'schedule'
        ? /^(Lên lịch|Schedule|Chia sẻ|Share)$/i
        : /^(Chia sẻ|Share)$/i;
    const submitBtn = dialog
      .locator('[role="button"]:visible:not([aria-disabled="true"])')
      .filter({ hasText: submitPattern })
      .last();
    await submitBtn.waitFor({ state: 'visible', timeout: 30000 });

    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const shotPath = path.join(LOGS_DIR, `ig-dryrun-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: shotPath, fullPage: true });
      await writeLog('INFO', `[Instagram DRY-RUN] Da dien xong bai ${job.fileName}. Anh xac nhan: ${shotPath}`);
      return { dryRun: true, screenshotPath: shotPath };
    }

    await submitBtn.click();

    const confirmPattern =
      /Thước phim đã lên lịch đăng|Đã lên lịch đăng thước phim|Bài viết đã lên lịch|Đã lên lịch đăng bài viết|Đã chia sẻ bài viết|Đã chia sẻ thước phim|Your reel has been scheduled|Your post has been scheduled|Your post has been shared/i;
    const confirmLocator = page.getByText(confirmPattern).first();

    let state = null;
    try {
      state = await Promise.race([
        confirmLocator.waitFor({ state: 'visible', timeout: 45000 }).then(() => 'CONFIRMED_TEXT'),
        dialog.waitFor({ state: 'hidden', timeout: 45000 }).then(() => 'DIALOG_CLOSED')
      ]);
    } catch {
      throw new Error('INSTAGRAM_DANG_THAT_BAI: Khong thay thong bao xac nhan hoac hop thoai tu dong sau 45s.');
    }

    if (state === 'CONFIRMED_TEXT') {
      const doneBtn = page.locator('[role="button"]').filter({ hasText: /^(Xong|Done)$/i }).last();
      if (await doneBtn.isVisible().catch(() => false)) {
        await doneBtn.click();
        await dialog.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
      }
      if (await dialog.isVisible().catch(() => false)) {
        const closeBtn = page.locator('[role="button"][aria-label="Đóng"], [role="button"][aria-label="Close"]').last();
        if (await closeBtn.isVisible().catch(() => false)) {
          await closeBtn.click();
        }
      }
    }

    return { dryRun: false };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `ig-error-${job.id}-${Date.now()}.png`);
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

async function runInstagramQueue(options = {}) {
  stopRequested = false;
  const dryRun = Boolean(options.dryRun);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;
  const cfg = await loadInstagramConfig();
  let pending = await getPendingInstagramJobs();

  if (pending.length === 0) {
    await writeLog('INFO', '[Instagram] Khong co job PENDING nao.');
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }
  if (limit < pending.length) pending = pending.slice(0, limit);

  await writeLog('INFO', `[Instagram] Bat dau phien (${dryRun ? 'DRY-RUN' : 'REAL'}) voi ${pending.length} job.`);
  const context = await launchInstagramPersistentContext();
  activeBrowserContext = context;
  const pages = context.pages();
  if (pages.length === 0) await context.newPage();
  else for (let i = 1; i < pages.length; i += 1) await pages[i].close().catch(() => {});
  if (cfg.autoMinimizeWindow !== false) {
    await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
  } else {
    await writeLog('INFO', '[Instagram] Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
  }

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;

  try {
    for (const job of pending) {
      if (stopRequested) {
        await writeLog('WARN', '[Instagram] Da nhan lenh dung tu nguoi dung.');
        break;
      }
      processed += 1;
      try {
        await processSingleInstagramPost(context, job, cfg, { dryRun });
        if (!dryRun) {
          await updateInstagramJobStatus(job.id, 'DONE', { error: null });
        }
        consecutiveErrors = 0;
        succeeded += 1;
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;
        if (!dryRun) {
          await updateInstagramJobStatus(job.id, 'FAILED', {
            error: err.message,
            screenshotPath: err._screenshotPath || null
          });
        }
        await writeLog('ERROR', `[Instagram] Job ${job.id} that bai (${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message}`);
        if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          await writeLog('WARN', '[Instagram] CIRCUIT BREAKER KICH HOAT: Dung phien chay.');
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
  processSingleInstagramPost,
  runInstagramQueue,
  requestStopInstagram
};
