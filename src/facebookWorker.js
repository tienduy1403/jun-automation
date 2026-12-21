const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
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

let stopRequested = false;
let activeBrowserContext = null;

async function requestStopFacebook(force = false) {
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
  await fs.appendFile(FB_LOG_FILE, line + '\n', 'utf8');
}

async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((r) => setTimeout(r, ms));
}

async function probeFacebookVideo(filePath) {
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,codec_name,pix_fmt,duration:format=duration',
        '-of', 'json',
        filePath
      ],
      { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
    );
    const parsed = JSON.parse(stdout || '{}');
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : null;
    if (!stream) {
      return { ok: false, reason: 'Khong tim thay video stream trong file' };
    }
    const width = Number(stream.width);
    const height = Number(stream.height);
    const codec = String(stream.codec_name || '').toLowerCase();
    const pixFmt = String(stream.pix_fmt || '').toLowerCase();
    const duration = Number(stream.duration || parsed.format?.duration);

    const reasons = [];
    if (codec !== 'h264') reasons.push(`codec=${codec || 'unknown'}`);
    if (pixFmt !== 'yuv420p') reasons.push(`pix_fmt=${pixFmt || 'unknown'}`);
    if (!Number.isFinite(width) || width <= 0) reasons.push(`width=${stream.width}`);
    if (!Number.isFinite(height) || height < 720) reasons.push(`height=${stream.height}(<720)`);
    if (!Number.isFinite(duration) || duration <= 0) reasons.push(`duration=${stream.duration || parsed.format?.duration}`);

    if (reasons.length === 0) {
      return { ok: true, width, height, codec, pixFmt, duration };
    }
    return { ok: false, reason: reasons.join(', '), width, height, codec, pixFmt, duration };
  } catch (err) {
    const detail = String(err.stderr || err.message || '').trim().split(/\r?\n/).slice(-2).join(' | ');
    if (/^E:\\/i.test(filePath) && /No such file|I\/O error|Invalid argument|Permission denied|timed out|ETIMEDOUT/i.test(detail)) {
      throw new Error(`FB_VIDEO_PROBE_ERROR: Khong doc duoc file tren Google Drive (${filePath}) - co the file chua tai kip ve may. Chi tiet: ${detail}`);
    }
    return { ok: false, reason: `ffprobe loi: ${detail || 'khong ro'}` };
  }
}

async function normalizeFacebookVideo(filePath) {
  const tmpPath = path.join(os.tmpdir(), `fb-reels-norm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.mp4`);
  const args = [
    '-y',
    '-i', filePath,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-vf', "scale='if(lt(ih,720),trunc(iw*720/ih/2)*2,trunc(iw/2)*2)':'if(lt(ih,720),720,trunc(ih/2)*2)'",
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '23',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    tmpPath
  ];
  try {
    await execFileAsync('ffmpeg', args, { timeout: 300000, maxBuffer: 8 * 1024 * 1024 });
    const stat = await fs.stat(tmpPath);
    if (!stat || stat.size <= 0) {
      throw new Error('File tam sau khi convert co dung luong 0 byte');
    }
    return { tmpPath, sizeBytes: stat.size };
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    const detail = String(err.stderr || err.message || '').trim().split(/\r?\n/).slice(-6).join(' | ');
    if (/^E:\\/i.test(filePath) && /No such file|I\/O error|Invalid argument|Permission denied|timed out|ETIMEDOUT/i.test(detail)) {
      throw new Error(`FB_VIDEO_NORMALIZE_ERROR: Khong doc duoc file video tren o Google Drive (${filePath}) - co the file chua tai kip ve may. Chi tiet: ${detail}`);
    }
    throw new Error(`FB_VIDEO_NORMALIZE_ERROR: Loi chuan hoa video bang ffmpeg cho ${path.basename(filePath)}: ${detail}`);
  }
}

async function processSingleFacebookPost(context, job, cfg, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(cfg.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(cfg.actionDelayMs) || 1200;
  const targetUrl = (cfg.facebookUrl || 'https://www.facebook.com/post/create').trim();

  let page = null;
  let normalizedTempPath = null;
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
    const probe = await probeFacebookVideo(job.filePath);
    let uploadFilePath = job.filePath;
    if (probe.ok) {
      await writeLog(
        'INFO',
        `[Facebook] Video ${job.fileName} dat chuan (${probe.codec}, ${probe.pixFmt}, ${probe.width}x${probe.height}, ${probe.duration.toFixed(1)}s) -> upload thang file goc.`
      );
    } else {
      await writeLog(
        'WARN',
        `[Facebook] Video ${job.fileName} can chuan hoa (${probe.reason}) -> dang convert bang ffmpeg sang file tam...`
      );
      const norm = await normalizeFacebookVideo(job.filePath);
      normalizedTempPath = norm.tmpPath;
      uploadFilePath = normalizedTempPath;
      await writeLog(
        'INFO',
        `[Facebook] Da convert xong file tam ${path.basename(normalizedTempPath)} (${(norm.sizeBytes / 1024 / 1024).toFixed(2)} MB).`
      );
    }
    await fileInput.setInputFiles(uploadFilePath);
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

    // Bat "Chia se len tin" (Share to story) neu cfg.shareToStory !== false
    if (cfg.shareToStory !== false) {
      try {
        const storyBtn = page
          .locator('[role="button"]')
          .filter({ hasText: /Chia sẻ lên tin|Share to story/i })
          .first();
        if (await storyBtn.isVisible().catch(() => false)) {
          const storyText = (await storyBtn.textContent().catch(() => '')) || '';
          if (/Bật|On/i.test(storyText) && !/Tắt|Off/i.test(storyText)) {
            await writeLog('INFO', '[FB-STORY] Da o trang thai Bat chia se len tin.');
          } else if (/Tắt|Off/i.test(storyText)) {
            await storyBtn.scrollIntoViewIfNeeded().catch(() => {});
            const btnBox = await storyBtn.boundingBox().catch(() => null);
            if (btnBox) {
              await page.mouse.click(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
            } else {
              await storyBtn.click({ force: true });
            }
            await humanDelay(700);

            const storyHeading = page
              .locator('h2, span, div')
              .filter({ hasText: /^Bạn muốn chia sẻ lên tin\?$|^Share to story\?$/i })
              .last();
            await storyHeading.waitFor({ state: 'visible', timeout: 8000 });

            const shareOnceRadio = page
              .locator('input[type="radio"][name="share_to_story"][value="shareOnce"]')
              .last();
            const isRadioSelected = async () =>
              shareOnceRadio
                .evaluate((el) => Boolean(el.checked || el.getAttribute('aria-checked') === 'true'))
                .catch(() => false);

            if (!(await isRadioSelected())) {
              const thisReelRow = page
                .locator('label, div, span')
                .filter({ hasText: /^Chỉ chia sẻ thước phim này$|^Share this reel only$/i })
                .last();
              const rowBox = await thisReelRow.boundingBox().catch(() => null);
              if (rowBox) {
                await page.mouse.click(rowBox.x + rowBox.width / 2, rowBox.y + rowBox.height / 2);
              } else {
                await shareOnceRadio.click({ force: true }).catch(() => {});
              }
              await humanDelay(400);

              if (!(await isRadioSelected())) {
                await shareOnceRadio
                  .evaluate((el) => {
                    el.click();
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                  })
                  .catch(() => {});
                await humanDelay(400);
              }
            }

            if (await isRadioSelected()) {
              await writeLog('INFO', '[FB-STORY] Da chon Chi chia se thuoc phim nay (shareOnce).');
            }

            const saveStoryBtn = page
              .locator('[role="button"][aria-label="Lưu"], [role="button"]')
              .filter({ hasText: /^Lưu$|^Save$/i })
              .last();
            await page
              .waitForFunction(
                (btn) => btn && !btn.hasAttribute('disabled') && btn.getAttribute('aria-disabled') !== 'true',
                await saveStoryBtn.elementHandle(),
                { timeout: 6000 }
              )
              .catch(() => {});
            await saveStoryBtn.click({ force: true });
            await storyHeading.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
            await writeLog('INFO', `[FB-STORY] Da chon chia se len tin va bam Luu cho ${job.fileName}.`);
            await humanDelay(actionDelayMs);
          }
        }
      } catch (storyErr) {
        await writeLog('WARN', `[FB-STORY] Khong bat duoc chia se len tin: ${storyErr.message}`);
        await page.keyboard.press('Escape').catch(() => {});
      }
    }

    // Len lich neu publishMode === "schedule"
    if (cfg.publishMode === 'schedule') {
      let effectiveIso = job.scheduledAt;
      const ms = new Date(job.scheduledAt).getTime();
      if (Number.isNaN(ms) || ms < Date.now() + 20 * 60 * 1000) {
        effectiveIso = toLocalISOString(new Date(getMinValidStartTimeMs()));
        await writeLog('WARN', `[Facebook] Lich hen ${job.fileName} qua gan/qua khu, tu dong nang len ${effectiveIso}.`);
      }

      const directScheduleBtn = page
        .locator('[role="button"]')
        .filter({ hasText: /^Lên lịch$/i })
        .or(page.locator('[role="button"][aria-label="Lên lịch đăng bài"]'))
        .first();
      const dotsBtn = page
        .locator(
          '[role="button"][aria-label="Lựa chọn khác cho bài viết"], [role="button"][aria-haspopup="menu"][aria-label*="Lựa chọn khác"], [role="button"][aria-haspopup="menu"][aria-label*="More options"]'
        )
        .first();

      await directScheduleBtn.or(dotsBtn).first().waitFor({ state: 'visible', timeout: 12000 }).catch(() => {
        throw new Error('FB_SCHEDULE_UI_ERROR: Khong tim thay nut "Len lich" truc tiep hoac nut ba cham "Lua chon khac cho bai viet".');
      });

      let scheduleLayout = '';
      if (await directScheduleBtn.isVisible().catch(() => false)) {
        scheduleLayout = 'truc tiep';
        await directScheduleBtn.click();
        await writeLog('INFO', '[Facebook] Da bam nut "Len lich" truc tiep.');
      } else {
        scheduleLayout = 'menu 3 cham';
        await dotsBtn.click();
        await writeLog('INFO', '[Facebook] Da mo menu tuy chon (...).');
        await humanDelay(600);

        const schedMenuItem = page
          .locator('[role="menuitem"], [role="menuitemradio"], [role="button"]')
          .filter({ hasText: /Lên lịch đăng bài|Schedule post/i })
          .first();
        await schedMenuItem.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
          throw new Error('FB_SCHEDULE_UI_ERROR: Khong tim thay muc "Lên lịch đăng bài" trong menu ba cham.');
        });
        await schedMenuItem.click();
        await writeLog('INFO', '[Facebook] Da chon "Len lich dang bai".');
      }
      await humanDelay(800);

      const scheduleHeader = page.locator('[role="dialog"][aria-label="Lựa chọn lịch đăng"]').last();
      await scheduleHeader.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
        throw new Error('FB_SCHEDULE_UI_ERROR: Khong thay hop thoai "Lua chon lich dang" hien thi.');
      });

      // Header [role="dialog"][aria-label="Lựa chọn lịch đăng"] chi chua tieu de + nut dong;
      // toan bo radio, combobox Ngay/Gio va nut Xong nam trong container cha (parentElement).
      let modalRoot = scheduleHeader.locator('..');
      await modalRoot.locator('input[role="combobox"], input[type="radio"]').first().waitFor({ state: 'attached', timeout: 5000 }).catch(() => {});
      let hasModalControls = (await modalRoot.locator('input[role="combobox"]').count()) >= 2;
      if (!hasModalControls) {
        const grandParent = scheduleHeader.locator('../..');
        const gpCombos = await grandParent.locator('input[role="combobox"]').count();
        const gpHasNavbarSearch = (await grandParent.locator('input[aria-label="Tìm kiếm trên Facebook"]').count()) > 0;
        if (gpCombos >= 2 && !gpHasNavbarSearch) {
          modalRoot = grandParent;
          hasModalControls = true;
        }
      }
      if (!hasModalControls) {
        throw new Error('FB_SCHEDULE_UI_ERROR: Khong tim thay vung chua o Ngay/Gio (combobox) ben trong container cha cua hop thoai "Lua chon lich dang".');
      }
      await writeLog('INFO', `[Facebook] Da xac dinh container modal "Lua chon lich dang" (layout: ${scheduleLayout}).`);

      // Chon radio SCHEDULE_FOR_LATER neu chua duoc chon
      const schedRadio = modalRoot.locator('input[type="radio"][value="SCHEDULE_FOR_LATER"]').first();
      if ((await schedRadio.count()) > 0) {
        let isChecked = await schedRadio.isChecked().catch(() => false);
        if (!isChecked) {
          await schedRadio.click({ force: true });
          await humanDelay(400);
          isChecked = await schedRadio.isChecked().catch(() => false);
          if (!isChecked) {
            await schedRadio.locator('..').click({ force: true }).catch(() => {});
            await humanDelay(400);
            isChecked = await schedRadio.isChecked().catch(() => false);
          }
        }
        await writeLog('INFO', `[Facebook] Radio SCHEDULE_FOR_LATER checked=${isChecked}.`);
        if (!isChecked) {
          throw new Error('FB_SCHEDULE_UI_ERROR: Khong the tich chon radio SCHEDULE_FOR_LATER trong hop thoai len lich.');
        }
      }

      // Dien Ngay va Gio vao 2 o input[role="combobox"] ben trong modalRoot
      const combos = modalRoot.locator('input[role="combobox"]');
      const comboCount = await combos.count();
      if (comboCount < 2) {
        throw new Error(`FB_SCHEDULE_UI_ERROR: Chi tim thay ${comboCount} combobox trong hop thoai len lich (can 2 o Ngay va Gio).`);
      }
      const dateInput = combos.nth(0);
      const timeInput = combos.nth(1);
      const currentDateVal = await dateInput.inputValue().catch(() => '');

      const targetDate = new Date(effectiveIso);
      if (Number.isNaN(targetDate.getTime())) {
        throw new Error(`FB_SCHEDULE_UI_ERROR: Thoi gian hen dang khong hop le: ${effectiveIso}`);
      }
      const ddNum = targetDate.getDate();
      const ddPad = String(ddNum).padStart(2, '0');
      const mmNum = targetDate.getMonth() + 1;
      const mmPad = String(mmNum).padStart(2, '0');
      const yyyy = targetDate.getFullYear();

      let targetDateStr = `${ddPad} Tháng ${mmNum}, ${yyyy}`;
      if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(currentDateVal.trim())) {
        targetDateStr = `${ddPad}/${mmPad}/${yyyy}`;
      } else if (/Tháng/i.test(currentDateVal)) {
        const usePad = /^\d{2}\s/.test(currentDateVal.trim());
        targetDateStr = `${usePad ? ddPad : ddNum} Tháng ${mmNum}, ${yyyy}`;
      }
      const targetTimeStr = `${String(targetDate.getHours()).padStart(2, '0')}:${String(targetDate.getMinutes()).padStart(2, '0')}`;

      await dateInput.click({ force: true });
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.type(targetDateStr, { delay: 30 });
      await page.keyboard.press('Enter');
      await humanDelay(400);
      const actualDateVal = await dateInput.inputValue().catch(() => '');

      await timeInput.click({ force: true });
      await page.keyboard.press('Control+A');
      await page.keyboard.press('Backspace');
      await page.keyboard.type(targetTimeStr, { delay: 30 });
      await page.keyboard.press('Enter');
      await humanDelay(400);
      const actualTimeVal = await timeInput.inputValue().catch(() => '');

      await writeLog('INFO', `[Facebook] Da dien lich hen: Ngay="${targetDateStr}" (doc lai: "${actualDateVal}"), Gio="${targetTimeStr}" (doc lai: "${actualTimeVal}").`);

      const doneBtn = modalRoot.locator('[role="button"][aria-label="Xong"]').last();
      await doneBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {
        throw new Error('FB_SCHEDULE_UI_ERROR: Khong tim thay nut "Xong" trong hop thoai len lich.');
      });
      const doneDisabled = await doneBtn.getAttribute('aria-disabled').catch(() => null);
      if (doneDisabled === 'true') {
        const errText = await modalRoot.locator('[role="alert"]').first().innerText().catch(() => '');
        throw new Error(`FB_SCHEDULE_UI_ERROR: Nut "Xong" bi vo hieu hoa sau khi dien ngay/gio (${actualDateVal} ${actualTimeVal}). ${errText}`.trim());
      }
      await doneBtn.click();
      await writeLog('INFO', '[Facebook] Da bam nut "Xong" trong hop thoai len lich.');

      await scheduleHeader.waitFor({ state: 'hidden', timeout: 8000 }).catch(async () => {
        const errText = await modalRoot.locator('[role="alert"]').first().innerText().catch(() => '');
        throw new Error(`FB_SCHEDULE_UI_ERROR: Hop thoai "Lua chon lich dang" khong dong sau khi bam "Xong" (co the thoi gian khong hop le). ${errText}`.trim());
      });
      await writeLog('INFO', '[Facebook] Hop thoai "Lua chon lich dang" da dong hoan toan.');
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
    if (normalizedTempPath) {
      await fs.unlink(normalizedTempPath).catch(() => {});
      await writeLog('INFO', `[Facebook] Da xoa file video tam: ${normalizedTempPath}`).catch(() => {});
    }
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

async function runFacebookQueue(options = {}) {
  stopRequested = false;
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
  activeBrowserContext = context;
  const pages = context.pages();
  if (pages.length === 0) await context.newPage();
  else for (let i = 1; i < pages.length; i += 1) await pages[i].close().catch(() => {});
  if (cfg.autoMinimizeWindow !== false) {
    await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
  } else {
    await writeLog('INFO', '[Facebook] Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
  }

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;

  try {
    for (const job of pending) {
      if (stopRequested) {
        await writeLog('WARN', '[Facebook] Da nhan lenh dung tu nguoi dung.');
        break;
      }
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
  processSingleFacebookPost,
  runFacebookQueue,
  requestStopFacebook
};
