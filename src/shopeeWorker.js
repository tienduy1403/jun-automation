const fs = require('fs/promises');
const path = require('path');
const {
  ROOT_DIR,
  INPUT_VIDEOS_DIR,
  loadCampaignConfig,
  getPendingJobs,
  updateJobStatus,
  getMinValidStartTimeMs,
  toLocalISOString
} = require('./queueManager');
const { launchShopeePersistentContext } = require('./recordShopee');
const { minimizeBrowserWindow } = require('./browserWindowHelper');

const ARCHIVE_DIR = path.join(ROOT_DIR, 'archive');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const WORKER_LOG_FILE = path.join(LOGS_DIR, 'worker.log');
const CIRCUIT_BREAKER_THRESHOLD = 2;

let stopRequested = false;
let activeBrowserContext = null;
let shopeeLiveStatus = {
  state: 'idle',
  action: 'Sẵn sàng',
  currentVideo: '',
  productName: '',
  updatedAt: null,
  recent: []
};

function updateShopeeLiveStatus(patch = {}, recentText = null) {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  Object.assign(shopeeLiveStatus, patch, { updatedAt: toLocalISOString(now) });
  if (recentText) {
    shopeeLiveStatus.recent.unshift({ time: hh + ':' + mm + ':' + ss, text: String(recentText) });
    if (shopeeLiveStatus.recent.length > 6) shopeeLiveStatus.recent.length = 6;
  }
}

function getShopeeLiveStatus() {
  return { ...shopeeLiveStatus, recent: [...shopeeLiveStatus.recent] };
}

async function requestStopShopee(force = false) {
  stopRequested = true;
  updateShopeeLiveStatus({ state: 'stopping', action: 'Đang dừng theo yêu cầu...' }, 'Nhận lệnh dừng Shopee Worker');
  if (force && activeBrowserContext) {
    try {
      await activeBrowserContext.close();
    } catch (_) {}
    activeBrowserContext = null;
  }
}

/**
 * Append a timestamped line to logs/worker.log and print to console.
 */
async function writeLog(level, message) {
  const timestamp = toLocalISOString(new Date());
  const line = `[${timestamp}] [${level}] ${message}`;
  if (level === 'ERROR' || level === 'WARN') {
    console.error(line);
  } else {
    console.log(line);
  }
  await fs.mkdir(LOGS_DIR, { recursive: true });
  await fs.appendFile(WORKER_LOG_FILE, line + '\n', 'utf8');
}

/**
 * Natural human-like delay around baseMs (±30%).
 */
async function humanDelay(baseMs = 1200) {
  const min = Math.max(400, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  const ms = Math.floor(Math.random() * (max - min + 1)) + min;
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Move completed video (and optional .txt caption file) from input_videos/ to archive/.
 */
async function archiveJobFiles(job) {
  await fs.mkdir(ARCHIVE_DIR, { recursive: true });

  const srcVideo = path.join(INPUT_VIDEOS_DIR, job.fileName);
  const destVideo = path.join(ARCHIVE_DIR, job.fileName);
  await fs.rename(srcVideo, destVideo);

  if (job.txtFileName) {
    const srcTxt = path.join(INPUT_VIDEOS_DIR, job.txtFileName);
    const destTxt = path.join(ARCHIVE_DIR, job.txtFileName);
    try {
      await fs.rename(srcTxt, destTxt);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw err;
      }
    }
  }
}

/**
 * Format ISO scheduledAt in Vietnam timezone (+07:00) into { dateStr: 'DD-MM-YYYY', timeStr: 'HH:mm' }.
 * Rounds minutes to the nearest multiple of 5 (rolling over 60 -> +1h, 24h -> +1d).
 */
function formatScheduleParts(scheduledAt) {
  const d = new Date(scheduledAt);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Thoi gian scheduledAt khong hop le: ${scheduledAt}`);
  }
  const vnDate = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const roundedMin = Math.round(vnDate.getUTCMinutes() / 5) * 5;
  if (roundedMin === 60) {
    vnDate.setUTCHours(vnDate.getUTCHours() + 1, 0, 0, 0);
  } else {
    vnDate.setUTCMinutes(roundedMin, 0, 0);
  }

  const yyyy = vnDate.getUTCFullYear();
  const mm = String(vnDate.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vnDate.getUTCDate()).padStart(2, '0');
  const hh = String(vnDate.getUTCHours()).padStart(2, '0');
  const min = String(vnDate.getUTCMinutes()).padStart(2, '0');
  return {
    dateStr: `${dd}-${mm}-${yyyy}`,
    timeStr: `${hh}:${min}`
  };
}

/**
 * Parse nhan thang trong header lich Shopee (vd "Th12", "Th1", "Tháng 12", "Dec", "January", "12").
 * Tra ve so nguyen 1..12 hoac null.
 */
function parseShopeeMonthText(monthText = '') {
  const raw = String(monthText || '').trim();
  if (!raw) return null;
  const numMatch = raw.match(/(?:th[aá]ng|thg|th)?\s*(\d{1,2})\s*月?/i);
  if (numMatch) {
    const m = Number(numMatch[1]);
    if (m >= 1 && m <= 12) return m;
  }
  const enMap = {
    jan: 1, january: 1,
    feb: 2, february: 2,
    mar: 3, march: 3,
    apr: 4, april: 4,
    may: 5,
    jun: 6, june: 6,
    jul: 7, july: 7,
    aug: 8, august: 8,
    sep: 9, sept: 9, september: 9,
    oct: 10, october: 10,
    nov: 11, november: 11,
    dec: 12, december: 12
  };
  const enMatch = raw.toLowerCase().match(/\b([a-z]{3,9})\b/);
  if (enMatch && enMap[enMatch[1]]) return enMap[enMatch[1]];
  return null;
}

/**
 * Chon dung ngay DD-MM-YYYY tren eds-react-date-picker cua Shopee Video.
 * Ho tro chuyen thang/nam (vd Th12 2026 -> Th1 2027), loai tru tuyet doi o .out-of-range va .disabled.
 */
async function selectShopeeScheduleDate(page, dateInput, dateStr) {
  const currentDateVal = (await dateInput.inputValue().catch(() => '')).trim();
  if (currentDateVal === dateStr) {
    return { updated: false, actualDate: currentDateVal };
  }

  const parts = String(dateStr || '').split('-');
  if (parts.length !== 3) {
    throw new Error(`DINH_DANG_NGAY_KHONG_HOP_LE: "${dateStr}" (ky vong DD-MM-YYYY).`);
  }
  const targetDayNum = Number(parts[0]);
  const targetMonthNum = Number(parts[1]);
  const targetYearNum = Number(parts[2]);
  if (!Number.isInteger(targetDayNum) || !Number.isInteger(targetMonthNum) || !Number.isInteger(targetYearNum)) {
    throw new Error(`DINH_DANG_NGAY_KHONG_HOP_LE: "${dateStr}".`);
  }

  await dateInput.scrollIntoViewIfNeeded().catch(() => {});
  await humanDelay(300);
  await dateInput.click({ force: true });
  await humanDelay(450);

  const visiblePanel = page.locator('.eds-react-date-picker__panel:visible').last();
  const panelOpened = await visiblePanel.waitFor({ state: 'visible', timeout: 5000 }).then(() => true).catch(() => false);
  if (!panelOpened) {
    const pickerWrap = dateInput.locator('xpath=ancestor::div[contains(@class,"eds-react-date-picker__input")][1]');
    await pickerWrap.click({ force: true }).catch(() => {});
    await visiblePanel.waitFor({ state: 'visible', timeout: 6000 }).catch(() => {
      throw new Error('KHONG_MO_DUOC_LICH_NGAY: Popover .eds-react-date-picker__panel khong hien thi sau khi click Select Date.');
    });
  }

  const readHeader = async () => {
    return await visiblePanel.evaluate((panel) => {
      const mEl = panel.querySelector('.eds-react-date-picker__header .month');
      const yEl = panel.querySelector('.eds-react-date-picker__header .year');
      return {
        monthText: mEl ? String(mEl.textContent || '').trim() : '',
        yearText: yEl ? String(yEl.textContent || '').trim() : ''
      };
    });
  };

  // Chuyen thang/nam (toi da 18 buoc tranh lap vo han, ho tro qua nam moi 12/2026 -> 01/2027)
  const MAX_MONTH_STEPS = 18;
  for (let step = 0; step < MAX_MONTH_STEPS; step += 1) {
    const hdr = await readHeader();
    const curMonth = parseShopeeMonthText(hdr.monthText);
    const curYear = Number(String(hdr.yearText || '').replace(/[^\d]/g, ''));
    if (!curMonth || !Number.isInteger(curYear) || curYear < 2000) {
      throw new Error(
        `KHONG_DOC_DUOC_HEADER_LICH: Khong parse duoc thang/nam tren lich Shopee (month="${hdr.monthText}", year="${hdr.yearText}").`
      );
    }

    const diff = (targetYearNum - curYear) * 12 + (targetMonthNum - curMonth);
    if (diff === 0) break;

    const arrowSelector = diff > 0
      ? '.eds-react-date-picker__header .icon-arrow-right'
      : '.eds-react-date-picker__header .icon-arrow-left';
    const arrowBtn = visiblePanel.locator(arrowSelector).first();
    await arrowBtn.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {
      throw new Error(`KHONG_TIM_THAY_NUT_CHUYEN_THANG: Khong thay nut "${arrowSelector}" de chuyen lich.`);
    });
    await arrowBtn.click({ force: true });
    await new Promise((r) => setTimeout(r, 280));
  }

  // Xac minh lai header thang/nam sau khi chuyen
  const finalHdr = await readHeader();
  const finalMonth = parseShopeeMonthText(finalHdr.monthText);
  const finalYear = Number(String(finalHdr.yearText || '').replace(/[^\d]/g, ''));
  if (finalMonth !== targetMonthNum || finalYear !== targetYearNum) {
    throw new Error(
      `KHONG_CHUYEN_DUOC_THANG_LICH: Lich dang o Th${finalMonth || '?'}/${finalYear || '?'}, ky vong Th${targetMonthNum}/${targetYearNum}.`
    );
  }

  // Chon dung o ngay thuoc thang hien tai (loai tru tuyet doi .out-of-range va .disabled)
  const targetDayStr = String(targetDayNum);
  const validDayCells = visiblePanel.locator(
    '.eds-react-date-picker__table-row .eds-react-date-picker__table-cell:not(.out-of-range):not(.disabled)'
  );
  const cellCount = await validDayCells.count();
  let dayClicked = false;
  for (let i = 0; i < cellCount; i += 1) {
    const cell = validDayCells.nth(i);
    const txt = String((await cell.textContent().catch(() => '')) || '').trim();
    if (txt === targetDayStr) {
      await cell.click().catch(async () => {
        await cell.click({ force: true });
      });
      dayClicked = true;
      break;
    }
  }

  if (!dayClicked) {
    throw new Error(
      `KHONG_TIM_THAY_O_NGAY: Khong tim thay o ngay hop le "${targetDayStr}" trong Th${targetMonthNum}/${targetYearNum} (co the bi khoa/out-of-range).`
    );
  }
  await humanDelay(500);

  const actualDate = (await dateInput.inputValue().catch(() => '')).trim();
  if (actualDate !== dateStr) {
    throw new Error(`CHUA_CAP_NHAT_NGAY_HEN: Ky vong "${dateStr}" nhung Select Date dang la "${actualDate}".`);
  }
  return { updated: true, actualDate };
}

/**
 * Process a single Shopee video upload & schedule job using real selectors.
 */
async function processSingleVideo(context, job, campaignConfig, options = {}) {
  const dryRun = Boolean(options.dryRun);
  const uploadTimeoutMs = Number(campaignConfig.uploadTimeoutMs) || 180000;
  const actionDelayMs = Number(campaignConfig.actionDelayMs) || 1200;
  const productMatchMode = campaignConfig.productMatchMode === 'exact' ? 'exact' : 'first';

  const targetUrl = campaignConfig.shopeeUploadUrl && campaignConfig.shopeeUploadUrl.trim();
  if (!targetUrl) {
    throw new Error('THIEU_CAU_HINH: shopeeUploadUrl trong config/campaign.json dang trong.');
  }

  const products =
    Array.isArray(job.fixedProducts) && job.fixedProducts.length > 0
      ? job.fixedProducts
      : Array.isArray(campaignConfig.fixedProducts)
      ? campaignConfig.fixedProducts
      : [];

  let page = null;

  try {
    page = await context.newPage();
    // Buoc 1: Dieu huong & kiem tra dang nhap / Captcha
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(actionDelayMs);

    const currentUrl = page.url();
    if (/signin|login|passport\.shopee/i.test(currentUrl)) {
      throw new Error(
        `CHUA_DANG_NHAP: Phien dang nhap Shopee da het han (${currentUrl}). Vui long bam nut "Dang nhap lai" o muc 3 tren Web Dashboard de dang nhap roi chay lai.`
      );
    }

    const hasCaptcha = await page
      .locator('iframe[src*="captcha"], [class*="captcha"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (hasCaptcha) {
      throw new Error('GAP_CAPTCHA: Phat hien man hinh xac minh bao mat/Captcha tren Shopee.');
    }

    // Buoc 2: Upload file video qua input[type="file"]
    const targetFileInput = page.locator('input[type="file"][name="file"], input[type="file"]').first();
    await targetFileInput.waitFor({ state: 'attached', timeout: 20000 }).catch(() => {
      throw new Error('KHONG_TIM_THAY_INPUT_UPLOAD: Khong thay input[type="file"] tren trang.');
    });

    updateShopeeLiveStatus({ state: 'running', action: 'Đang tải video lên Shopee...', currentVideo: job.fileName, productName: products[0] || '' }, 'Tải video: ' + job.fileName);
    await targetFileInput.setInputFiles(job.filePath);
    await writeLog('INFO', `Da chon file ${job.fileName}, dang cho Shopee xu ly/transcode...`);

    // Cho form sau upload hien thi va chu "Tai thanh cong" 100%
    const captionLocator = page.locator('[contenteditable="true"], textarea').first();
    await captionLocator.waitFor({ state: 'visible', timeout: uploadTimeoutMs });

    const uploadSuccessText = page.getByText(/Tải thành công/i).first();
    const uploadFailText = page.getByText(/Tải lên thất bại/i).first();
    await Promise.race([
      uploadSuccessText.waitFor({ state: 'visible', timeout: uploadTimeoutMs }),
      uploadFailText.waitFor({ state: 'visible', timeout: uploadTimeoutMs }).then(() => {
        throw new Error('TAI_VIDEO_THAT_BAI: Shopee bao "Tai len that bai".');
      })
    ]);

    const submitBtn = page
      .getByRole('button', { name: 'Đăng', exact: true })
      .or(page.getByRole('button', { name: 'Lưu và quay lại danh sách', exact: true }))
      .last();
    await submitBtn.waitFor({ state: 'visible', timeout: uploadTimeoutMs });
    await humanDelay(actionDelayMs);

    updateShopeeLiveStatus({ state: 'running', action: 'Đang điền tiêu đề (Caption)...', currentVideo: job.fileName });
    // Buoc 3: Nhap caption
    if (job.caption) {
      await captionLocator.click();
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
      await page.keyboard.press('Backspace');
      await captionLocator.fill(job.caption).catch(async () => {
        await page.keyboard.type(job.caption, { delay: 15 });
      });
      await humanDelay(actionDelayMs);
    }

    // Buoc 4: Gan danh sach san pham co dinh (tranh bam nham menu ben trai)
    if (products.length > 0) {
      const addProductBtn = page.locator('[class*="addProduct"]').first();

      await addProductBtn.waitFor({ state: 'visible', timeout: 15000 });
      await addProductBtn.click();

      const searchInput = page.locator('input[placeholder="Tìm kiếm tên sản phẩm"]').first();
      try {
        await searchInput.waitFor({ state: 'visible', timeout: 4000 });
      } catch {
        // Retry click 1 lan neu popup chua bat kip
        await addProductBtn.click({ force: true });
        await searchInput.waitFor({ state: 'visible', timeout: 15000 });
      }
      const modal = page
        .locator('.eds-react-modal, [role="dialog"]')
        .filter({ has: page.locator('input[placeholder="Tìm kiếm tên sản phẩm"]') })
        .first();

      for (const keyword of products) {
        const normalizeText = (s) =>
          String(s || '')
            .normalize('NFC')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();

        const beforeFirstRow = normalizeText(
          await modal.locator('tr, [class*="item"], [class*="row"]').first().innerText().catch(() => '')
        );

        const modalSearchInput = modal.locator('input[placeholder="Tìm kiếm tên sản phẩm"]').first();
        await modalSearchInput.waitFor({ state: 'visible', timeout: 10000 });
        await modalSearchInput.click();
        await modalSearchInput.fill('');
        await modalSearchInput.fill(keyword);
        await modalSearchInput.dispatchEvent('input');
        await modalSearchInput.dispatchEvent('change');
        updateShopeeLiveStatus({ state: 'running', action: 'Đang tìm sản phẩm để gắn giỏ: ' + keyword, currentVideo: job.fileName, productName: keyword }, 'Tìm SP: ' + keyword);
        await writeLog('INFO', `[SHOPEE-PRODUCT] Da nhap tu khoa vao o tim kiem: "${keyword}"`);

        const applyBtn = modal
          .locator('button, [role="button"]')
          .filter({ hasText: /^Áp dụng$/ })
          .first();
        if ((await applyBtn.count()) === 0 || !(await applyBtn.isVisible().catch(() => false))) {
          const btnTexts = await modal
            .locator('button, [role="button"]')
            .allInnerTexts()
            .catch(() => []);
          await writeLog('ERROR', `[SHOPEE-PRODUCT] Khong thay nut "Áp dụng" trong modal. Buttons: ${btnTexts.join(' | ')}`);
          throw new Error('KHONG_THAY_NUT_AP_DUNG: Khong tim thay nut "Áp dụng" trong modal Them san pham.');
        }

        await applyBtn.scrollIntoViewIfNeeded();
        await applyBtn.click();
        await writeLog('INFO', '[SHOPEE-PRODUCT] Da bam nut "Áp dụng" trong modal.');

        await page.waitForTimeout(1500);
        const afterFirstRowCheck = normalizeText(
          await modal.locator('tr, [class*="item"], [class*="row"]').first().innerText().catch(() => '')
        );
        if (afterFirstRowCheck === beforeFirstRow) {
          await applyBtn.click({ force: true }).catch(() => {});
          await modalSearchInput.press('Enter').catch(() => {});
          await writeLog('INFO', '[SHOPEE-PRODUCT] Danh sach chua doi sau 1.5s, da bam force "Áp dụng" + Enter du phong.');
        }

        if (productMatchMode === 'exact') {
          const targetLower = normalizeText(keyword);
          let matched = false;
          const deadline = Date.now() + 12000;
          let lastSampleRows = [];

          while (Date.now() < deadline) {
            const rows = modal.locator('tr, [class*="item"], [class*="row"]');
            const rowCount = await rows.count();
            const samples = [];
            for (let i = 0; i < rowCount; i += 1) {
              const rowEl = rows.nth(i);
              const cb = rowEl.locator('.eds-react-checkbox__indicator').first();
              if ((await cb.count()) === 0) continue;
              const combinedText = await rowEl
                .evaluate((el) => {
                  const titles = [...el.querySelectorAll('[title]')].map((n) => n.getAttribute('title') || '').join(' ');
                  return `${el.innerText || ''} ${el.textContent || ''} ${titles}`;
                })
                .catch(() => '');
              const rowText = normalizeText(combinedText);
              if (rowText && samples.length < 5) samples.push(rowText.slice(0, 120));
              if (rowText.includes(targetLower)) {
                await cb.click({ force: true });
                matched = true;
                break;
              }
            }
            lastSampleRows = samples;
            if (matched) break;
            await new Promise((r) => setTimeout(r, 400));
          }

          if (!matched) {
            const curFirst = lastSampleRows[0] || '';
            const listChanged = curFirst !== beforeFirstRow;
            await writeLog(
              'WARN',
              `[SHOPEE-PRODUCT] Het timeout 12s cho "${keyword}" (listChanged=${listChanged}). 5 dong thuc te: ${lastSampleRows.join(' | ')}`
            );
            throw new Error(`KHONG_TIM_THAY_SAN_PHAM_EXACT: Khong thay dong khop chinh xac "${keyword}".`);
          }
        } else {
          await humanDelay(Math.max(1200, actionDelayMs));
          const checkboxes = modal.locator('.eds-react-checkbox__indicator');
          const count = await checkboxes.count();
          if (count === 0) {
            throw new Error(`KHONG_TIM_THAY_SAN_PHAM: Khong co ket qua nao cho tu khoa "${keyword}".`);
          }
          await checkboxes.first().click({ force: true });
        }

        await humanDelay(actionDelayMs);
      }

      const confirmBtn = modal.getByRole('button', { name: 'Xác nhận' }).first();
      await confirmBtn.click();
      if (modal !== page) {
        await modal.waitFor({ state: 'hidden', timeout: 10000 }).catch(() => {});
      }
      await humanDelay(actionDelayMs);

      const attachedIndicator = page
        .locator('[class*="addProduct"]')
        .or(page.locator('div').filter({ hasText: /^Thêm sản phẩm\s*\([1-6]\/6\)$/i }))
        .first();
      const attachedText = (await attachedIndicator.innerText().catch(() => '')).trim();
      if (!/^Thêm sản phẩm\s*\([1-6]\/6\)/i.test(attachedText)) {
        throw new Error(`CHUA_GAN_DUOC_SAN_PHAM: Trang thai nut sau khi Xac nhan la "${attachedText}".`);
      }
    }

    // Buoc 5: Chon radio Len lich dang bai sau & dien Ngay (DD-MM-YYYY) / Gio (HH:mm)
    let effectiveScheduledAt = job.scheduledAt;
    const scheduledMs = new Date(job.scheduledAt).getTime();
    const nowMs = Date.now();
    if (Number.isNaN(scheduledMs) || scheduledMs < nowMs + 20 * 60 * 1000) {
      const bumpedMs = getMinValidStartTimeMs(nowMs);
      effectiveScheduledAt = toLocalISOString(new Date(bumpedMs));
      await writeLog(
        'WARN',
        `Lich hen cua ${job.fileName} (${job.scheduledAt}) da qua gan/qua khu. Tu dong nang len ${effectiveScheduledAt}.`
      );
    }

    const { dateStr, timeStr } = formatScheduleParts(effectiveScheduledAt);
    const scheduleRadio = page
      .locator('label.eds-react-radio')
      .filter({ has: page.locator('input[value="schedule"]') })
      .or(page.locator('label.eds-react-radio', { hasText: 'Lên lịch đăng bài sau' }))
      .first();

    await scheduleRadio.waitFor({ state: 'visible', timeout: 10000 });
    await scheduleRadio.click();
    await humanDelay(actionDelayMs);

    const dateInput = page.locator('input[placeholder="Select Date"]').first();
    const timeInput = page.locator('input[placeholder="Select Time"]').first();
    await dateInput.waitFor({ state: 'visible', timeout: 10000 });
    await timeInput.waitFor({ state: 'visible', timeout: 10000 });

    await selectShopeeScheduleDate(page, dateInput, dateStr);

    // Select Time (readonly input -> click de mo eds-react-time-picker, chon boi so 5 va bam Xac nhan)
    const [targetHour, targetMinute] = timeStr.split(':');

    async function openTimePickerPopover() {
      await timeInput.scrollIntoViewIfNeeded().catch(() => {});
      await new Promise((r) => setTimeout(r, 200));
      await timeInput.click({ force: true });
      await humanDelay(450);
      const confirmBtn = page.getByRole('button', { name: 'Xác nhận' }).last();
      await confirmBtn.waitFor({ state: 'visible', timeout: 8000 });
      const popover = confirmBtn.locator(
        'xpath=ancestor::div[contains(@class,"eds-react-popover") or contains(@class,"eds-popper")][1]'
      );
      const box = await popover.boundingBox();
      if (!box) {
        throw new Error('KHONG_LAY_DUOC_KICH_THUOC_TIME_PICKER: Popover Select Time khong co boundingBox.');
      }
      return { confirmBtn, popover, box };
    }

    async function readTimePickerSnapshot(popover) {
      return await popover.evaluate((root) => {
        const rootRect = root.getBoundingClientRect();
        const midX = rootRect.left + rootRect.width / 2;
        const cols = [[], []];
        const active = [null, null];
        for (const el of root.querySelectorAll('*')) {
          if (el.children.length > 0) continue;
          const txt = (el.textContent || '').trim();
          if (!/^\d{2}$/.test(txt)) continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          const ci = (r.left + r.width / 2) <= midX ? 0 : 1;
          if (r.bottom > rootRect.top && r.top < rootRect.bottom - 36) {
            cols[ci].push(txt);
          }
          const host = el.closest('li, [role="option"], [class*="item"], [class*="cell"]') || el.parentElement || el;
          const cls = `${el.className || ''} ${host.className || ''}`;
          if (/active|selected|current/i.test(cls) || host.getAttribute('aria-selected') === 'true') {
            active[ci] = txt;
          }
        }
        return { activeHour: active[0], activeMin: active[1], hourVis: cols[0], minVis: cols[1] };
      }).catch(() => ({ activeHour: null, activeMin: null, hourVis: [], minVis: [] }));
    }

    async function selectColumnValue(popover, confirmBtn, popBox, colIndex, text) {
      const colLabel = colIndex === 0 ? 'gio' : 'phut';
      let stepsTried = 0;

      // Helper: chi cuon scroller noi bo cua dung cot (TUYET DOI khong goi scrollIntoView lam dich window/Popper)
      async function tryAlignAndClickInColumn() {
        // Buoc A: tim phan tu trong dung cot va can giua ben trong scroller noi bo cua cot do
        const aligned = await popover.evaluate((root, { targetText, colIdx }) => {
          const rootRect = root.getBoundingClientRect();
          if (!rootRect || rootRect.width === 0 || rootRect.height === 0) return { found: false, visible: [] };
          const midX = rootRect.left + rootRect.width / 2;
          const leafNumEls = [];
          for (const el of root.querySelectorAll('*')) {
            if (el.children.length > 0) continue;
            const txt = (el.textContent || '').trim();
            if (!/^\d{2}$/.test(txt)) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 && r.height === 0) continue;
            const cx = r.left + r.width / 2;
            if ((colIdx === 0 && cx <= midX) || (colIdx === 1 && cx >= midX)) {
              leafNumEls.push({ el, txt, r });
            }
          }
          const visible = leafNumEls
            .filter((x) => x.r.bottom > rootRect.top && x.r.top < rootRect.bottom - 36)
            .map((x) => x.txt);
          const match = leafNumEls.find((x) => x.txt === targetText);
          if (!match) return { found: false, visible };

          // Tim container cuon noi bo gan nhat nam BEN TRONG popover (khong bao gom window/body)
          let scroller = match.el.parentElement;
          while (scroller && scroller !== root && scroller !== document.body) {
            if (scroller.scrollHeight > scroller.clientHeight + 2) break;
            scroller = scroller.parentElement;
          }
          if (scroller && scroller !== root && scroller !== document.body && scroller.scrollHeight > scroller.clientHeight + 2) {
            const sRect = scroller.getBoundingClientRect();
            const eRect = match.el.getBoundingClientRect();
            const delta = (eRect.top + eRect.height / 2) - (sRect.top + sRect.height / 2);
            if (Math.abs(delta) > 2) {
              scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight, scroller.scrollTop + delta));
            }
          }
          return { found: true, visible };
        }, { targetText: text, colIdx: colIndex }).catch(() => ({ found: false, visible: [] }));

        if (!aligned.found) {
          return { clicked: false, visible: aligned.visible || [] };
        }

        // Cho 150ms cho layout/scroll noi bo on dinh roi moi do lai toa do thuc te de click
        await new Promise((r) => setTimeout(r, 150));

        const targetPos = await popover.evaluate((root, { targetText, colIdx }) => {
          const rootRect = root.getBoundingClientRect();
          const midX = rootRect.left + rootRect.width / 2;
          const footerTop = rootRect.bottom - 36;
          for (const el of root.querySelectorAll('*')) {
            if (el.children.length > 0) continue;
            const txt = (el.textContent || '').trim();
            if (txt !== targetText) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            const cx = r.left + r.width / 2;
            const inCol = colIdx === 0 ? cx <= midX : cx >= midX;
            if (!inCol) continue;
            const inView = r.top >= rootRect.top + 4 && r.bottom <= footerTop;
            return { ok: true, inView, x: cx, y: r.top + r.height / 2 };
          }
          return { ok: false, inView: false };
        }, { targetText: text, colIdx: colIndex }).catch(() => ({ ok: false, inView: false }));

        if (!targetPos.ok || !targetPos.inView) {
          return { clicked: false, visible: aligned.visible || [] };
        }

        await page.mouse.click(targetPos.x, targetPos.y);
        await new Promise((r) => setTimeout(r, 200));

        // Xac nhan muc da duoc active/selected trong cot; neu chua, click truc tiep DOM item du phong 1 lan
        const snap = await readTimePickerSnapshot(popover);
        const activeVal = colIndex === 0 ? snap.activeHour : snap.activeMin;
        if (activeVal && activeVal !== text) {
          await popover.evaluate((root, { targetText, colIdx }) => {
            const rootRect = root.getBoundingClientRect();
            const midX = rootRect.left + rootRect.width / 2;
            for (const el of root.querySelectorAll('*')) {
              if (el.children.length > 0) continue;
              if ((el.textContent || '').trim() !== targetText) continue;
              const r = el.getBoundingClientRect();
              const cx = r.left + r.width / 2;
              if ((colIdx === 0 && cx <= midX) || (colIdx === 1 && cx >= midX)) {
                const clickable = el.closest('li, [role="option"], button, [role="button"]') || el;
                clickable.click();
                break;
              }
            }
          }, { targetText: text, colIdx: colIndex }).catch(() => {});
          await new Promise((r) => setTimeout(r, 200));
        }
        return { clicked: true, visible: aligned.visible || [] };
      }

      async function stepScrollColumn(deltaY) {
        const scrolled = await popover.evaluate((root, { colIdx, dy }) => {
          const rootRect = root.getBoundingClientRect();
          const midX = rootRect.left + rootRect.width / 2;
          const candidates = Array.from(root.querySelectorAll('*')).filter((el) => {
            if (el.scrollHeight <= el.clientHeight + 2) return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) return false;
            const cx = r.left + r.width / 2;
            return colIdx === 0 ? cx <= midX : cx >= midX;
          });
          if (candidates.length === 0) return false;
          candidates.sort((a, b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width);
          const scroller = candidates[0];
          const prev = scroller.scrollTop;
          scroller.scrollTop = Math.max(0, Math.min(scroller.scrollHeight, prev + dy));
          return scroller.scrollTop !== prev;
        }, { colIdx: colIndex, dy: deltaY }).catch(() => false);
        if (!scrolled) {
          const curBox = await popover.boundingBox().catch(() => popBox);
          const cx = curBox.x + curBox.width * (colIndex === 0 ? 0.3 : 0.7);
          const cy = curBox.y + curBox.height * 0.45;
          await page.mouse.move(cx, cy);
          await page.mouse.wheel(0, deltaY);
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      async function clickColumnArrow(direction) {
        return await popover.evaluate((root, { colIdx, dir }) => {
          const rootRect = root.getBoundingClientRect();
          const midX = rootRect.left + rootRect.width / 2;
          const footerTop = rootRect.bottom - 42;
          const btns = Array.from(root.querySelectorAll('button, [role="button"], i, span, div')).filter((el) => {
            const cls = String(el.className || '');
            const isArrowLike = /arrow|chevron|up|down|prev|next|caret/i.test(cls) || (el.tagName === 'BUTTON' && el.querySelector('svg'));
            if (!isArrowLike) return false;
            if (el.disabled || el.getAttribute('aria-disabled') === 'true' || /disabled/i.test(cls)) return false;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0 || r.bottom > footerTop) return false;
            const cx = r.left + r.width / 2;
            const inCol = colIdx === 0 ? cx <= midX : cx >= midX;
            if (!inCol) return false;
            return dir === 'down' ? r.top > rootRect.top + rootRect.height * 0.45 : r.bottom < rootRect.top + rootRect.height * 0.45;
          });
          if (btns.length === 0) return false;
          btns[0].click();
          return true;
        }, { colIdx: colIndex, dir: direction }).catch(() => false);
      }

      let lastVisible = [];
      let attempt = await tryAlignAndClickInColumn();
      lastVisible = attempt.visible;
      if (attempt.clicked) return;

      const maxSteps = colIndex === 0 ? 24 : 18;
      for (const dirSign of [1, -1]) {
        let unchangedStreak = 0;
        let prevSig = lastVisible.join(',');
        for (let i = 0; i < maxSteps; i += 1) {
          if (!(await confirmBtn.isVisible().catch(() => false))) break;
          stepsTried += 1;
          await stepScrollColumn(dirSign * 110);
          attempt = await tryAlignAndClickInColumn();
          lastVisible = attempt.visible;
          if (attempt.clicked) return;
          const curSig = lastVisible.join(',');
          if (curSig === prevSig) {
            unchangedStreak += 1;
            if (unchangedStreak >= 2) break;
          } else {
            unchangedStreak = 0;
            prevSig = curSig;
          }
        }
      }

      for (const dir of ['down', 'up']) {
        let unchangedStreak = 0;
        let prevSig = lastVisible.join(',');
        for (let i = 0; i < maxSteps; i += 1) {
          if (!(await confirmBtn.isVisible().catch(() => false))) break;
          const clickedArrow = await clickColumnArrow(dir);
          if (!clickedArrow) break;
          stepsTried += 1;
          await new Promise((r) => setTimeout(r, 200));
          attempt = await tryAlignAndClickInColumn();
          lastVisible = attempt.visible;
          if (attempt.clicked) return;
          const curSig = lastVisible.join(',');
          if (curSig === prevSig) {
            unchangedStreak += 1;
            if (unchangedStreak >= 2) break;
          } else {
            unchangedStreak = 0;
            prevSig = curSig;
          }
        }
      }

      const visibleSummary = lastVisible.length > 0
        ? `${lastVisible[0]}..${lastVisible[lastVisible.length - 1]}`
        : 'khong thay gia tri nao';
      throw new Error(
        `KHONG_TIM_THAY_MUC_TIME_PICKER: Khong tim thay "${text}" (cot ${colLabel}, da thu ${stepsTried} buoc, dang thay: ${visibleSummary}).`
      );
    }

    let actualTime = '';
    for (let round = 1; round <= 2; round += 1) {
      const { confirmBtn: timeConfirmBtn, popover: timePopover, box: popBox } = await openTimePickerPopover();
      const snapOpen = await readTimePickerSnapshot(timePopover);
      const valOpen = (await timeInput.inputValue().catch(() => '')).trim();
      await writeLog('INFO', `[TIME-PICKER][lan ${round}] Mo popup (muc tieu ${timeStr}): active=${snapOpen.activeHour || '?'} : ${snapOpen.activeMin || '?'}, input="${valOpen}"`);

      await selectColumnValue(timePopover, timeConfirmBtn, popBox, 0, targetHour);
      await humanDelay(250);
      const snapAfterHour = await readTimePickerSnapshot(timePopover);
      const valAfterHour = (await timeInput.inputValue().catch(() => '')).trim();
      await writeLog('INFO', `[TIME-PICKER][lan ${round}] Sau chon gio "${targetHour}": active=${snapAfterHour.activeHour || '?'} : ${snapAfterHour.activeMin || '?'}, input="${valAfterHour}"`);

      await selectColumnValue(timePopover, timeConfirmBtn, popBox, 1, targetMinute);
      await humanDelay(250);
      const snapAfterMin = await readTimePickerSnapshot(timePopover);
      const valAfterMin = (await timeInput.inputValue().catch(() => '')).trim();
      await writeLog('INFO', `[TIME-PICKER][lan ${round}] Sau chon phut "${targetMinute}": active=${snapAfterMin.activeHour || '?'} : ${snapAfterMin.activeMin || '?'}, input="${valAfterMin}"`);

      await timeConfirmBtn.click();
      await timeConfirmBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {});
      await humanDelay(350);

      actualTime = (await timeInput.inputValue().catch(() => '')).trim();
      if (actualTime === timeStr) break;
      if (round === 1) {
        await writeLog('WARN', `[TIME-PICKER] Select Time dang la "${actualTime}" (ky vong "${timeStr}") -> mo lai chon lai 1 lan...`);
      }
    }

    if (actualTime !== timeStr) {
      throw new Error(`CHUA_CAP_NHAT_GIO_HEN: Ky vong "${timeStr}" nhung Select Time dang la "${actualTime}".`);
    }

    // Buoc 6: Dry-Run hoac Xac nhan dang
    if (dryRun) {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const dryRunShot = path.join(LOGS_DIR, `dryrun-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: dryRunShot, fullPage: true });
      await writeLog('INFO', `[DRY-RUN] Da dien xong form cho ${job.fileName} (hen ${dateStr} ${timeStr}). Anh xac nhan: ${dryRunShot}`);
      return { dryRun: true, screenshotPath: dryRunShot };
    }

    // Double-check "Tai thanh cong" van dang hien thi truoc khi luu
    await uploadSuccessText.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error('CHUA_TAI_XONG_VIDEO: Khong thay trang thai "Tai thanh cong" truoc khi luu.');
    });

    const isEnabled = await submitBtn.isEnabled().catch(() => false);
    if (!isEnabled) {
      throw new Error('NUT_LUU_BI_VO_HIEU_HOA: Nut "Lưu và quay lại danh sách" dang bi disabled.');
    }

    await submitBtn.click();

    try {
      await page.waitForURL((url) => !url.href.includes('/video-upload/upload'), {
        timeout: 25000
      });
    } catch {
      await fs.mkdir(LOGS_DIR, { recursive: true });
      const saveErrShot = path.join(LOGS_DIR, `error-save-${job.id}-${Date.now()}.png`);
      await page.screenshot({ path: saveErrShot, fullPage: true }).catch(() => {});
      const toastText = await page
        .locator('.eds-react-message, .eds-message, [role="alert"], [class*="error"]')
        .first()
        .innerText()
        .catch(() => '');
      throw new Error(
        `LUU_LICH_THAT_BAI: Trinh duyet van o trang upload sau 25s${toastText ? ` (${toastText.trim()})` : ''}. Anh: ${saveErrShot}`
      );
    }

    return { dryRun: false };
  } catch (err) {
    // Chup anh loi ngay truoc khi finally dong tab (bo qua neu context/page da bi dong)
    const errMsg = err && err.message ? err.message : String(err || '');
    if (page && !page.isClosed() && !errMsg.includes('Target page, context or browser has been closed')) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const screenshotPath = path.join(LOGS_DIR, `error-${job.id}-${Date.now()}.png`);
        await page.screenshot({ path: screenshotPath, fullPage: true });
        err._screenshotPath = screenshotPath;
      } catch {}
    }
    throw err;
  } finally {
    // Giai phong RAM/CPU: luon dong tab sau khi hoan thanh hoac loi (neu khong can giu cho chup anh loi)
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

/**
 * Run PENDING jobs in data/queue.json with circuit breaker & error screenshot capture.
 */
async function runShopeeQueue(options = {}) {
  stopRequested = false;
  const dryRun = Boolean(options.dryRun);
  const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : Infinity;

  const campaignConfig = await loadCampaignConfig();
  let pendingJobs = await getPendingJobs();

  if (pendingJobs.length === 0) {
    await writeLog('INFO', 'Khong co job PENDING nao trong hang doi.');
    return { processed: 0, succeeded: 0, failed: 0, circuitBroken: false, dryRun };
  }

  if (limit < pendingJobs.length) {
    pendingJobs = pendingJobs.slice(0, limit);
  }

  await writeLog(
    'INFO',
    `Bat dau phien chay (${dryRun ? 'DRY-RUN' : 'REAL'}) voi ${pendingJobs.length} job PENDING.`
  );

  const context = await launchShopeePersistentContext({
    headless: Boolean(campaignConfig.headless)
  });
  activeBrowserContext = context;

  // Giu 1 tab mo neo nhe (about:blank) va dong cac tab thua truoc khi chay lo
  const existingPages = context.pages();
  if (existingPages.length === 0) {
    await context.newPage();
  } else {
    for (let i = 1; i < existingPages.length; i += 1) {
      await existingPages[i].close().catch(() => {});
    }
  }
  if (campaignConfig.autoMinimizeWindow !== false) {
    await minimizeBrowserWindow(context, context.pages()[0], { loginOnly: false });
  } else {
    await writeLog('INFO', 'Giu cua so trinh duyet hien thi (autoMinimizeWindow = false).');
  }

  let consecutiveErrors = 0;
  let processed = 0;
  let succeeded = 0;
  let failed = 0;
  let circuitBroken = false;
  const screenshots = [];

  try {
    for (const job of pendingJobs) {
      processed += 1;
      await writeLog('INFO', `Dang xu ly job ${job.id} (${job.fileName}), lich hen: ${job.scheduledAt}`);

      try {
        const res = await processSingleVideo(context, job, campaignConfig, { dryRun });

        if (dryRun) {
          if (res && res.screenshotPath) screenshots.push(res.screenshotPath);
          consecutiveErrors = 0;
          succeeded += 1;
        } else {
          const keepSourceFiles = campaignConfig.keepSourceFiles !== false;
          if (!keepSourceFiles) {
            await archiveJobFiles(job);
          }
          await updateJobStatus(job.id, 'DONE', {
            error: null,
            archivedAt: keepSourceFiles ? null : toLocalISOString(new Date())
          });
          consecutiveErrors = 0;
          succeeded += 1;
          await writeLog(
            'INFO',
            keepSourceFiles
              ? `Hoan thanh (giu nguyen file goc trong thu muc nguon): ${job.fileName}`
              : `Hoan thanh va da chuyen vao archive/: ${job.fileName}`
          );
        }
      } catch (err) {
        consecutiveErrors += 1;
        failed += 1;

        let screenshotPath = err._screenshotPath || null;
        if (!screenshotPath) {
          const timestamp = Date.now();
          await fs.mkdir(LOGS_DIR, { recursive: true });
          screenshotPath = path.join(LOGS_DIR, `error-${job.id}-${timestamp}.png`);
          try {
            const page = context.pages()[0] || (await context.newPage());
            await page.screenshot({ path: screenshotPath, fullPage: true });
          } catch (shotErr) {
            await writeLog('ERROR', `Khong the chup anh man hinh loi cho ${job.id}: ${shotErr.message}`);
          }
        }
        screenshots.push(screenshotPath);

        if (!dryRun) {
          await updateJobStatus(job.id, 'FAILED', {
            error: err.message,
            screenshotPath
          });
        }

        await writeLog(
          'ERROR',
          `Job ${job.id} that bai (loi lien tiep ${consecutiveErrors}/${CIRCUIT_BREAKER_THRESHOLD}): ${err.message} | Screenshot: ${screenshotPath}`
        );

        if (/CHUA_DANG_NHAP/i.test(err.message || '')) {
          circuitBroken = true;
          await writeLog(
            'WARN',
            'CHUA_DANG_NHAP: Dung ngay phien chay hien tai. Vui long bam nut "Dang nhap lai" o muc 3 tren Web Dashboard.'
          );
          break;
        }

        if (consecutiveErrors >= CIRCUIT_BREAKER_THRESHOLD) {
          circuitBroken = true;
          await writeLog(
            'WARN',
            `CIRCUIT BREAKER KICH HOAT: Da xay ra ${consecutiveErrors} loi lien tiep. Dung toan bo phien chay de bao ve tai khoan.`
          );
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

  await writeLog(
    'INFO',
    `Ket thuc phien chay. Da xu ly: ${processed}, Thanh cong: ${succeeded}, That bai: ${failed}, Circuit breaker: ${circuitBroken}`
  );

  return { processed, succeeded, failed, circuitBroken, dryRun, screenshots };
}

module.exports = {
  parseShopeeMonthText,
  selectShopeeScheduleDate,
  ARCHIVE_DIR,
  LOGS_DIR,
  CIRCUIT_BREAKER_THRESHOLD,
  processSingleVideo,
  runShopeeQueue,
  requestStopShopee,
  getShopeeLiveStatus
};
