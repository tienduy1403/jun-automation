const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  ROOT_DIR,
  loadMochiConfig,
  readMochiPosts,
  updateMochiPostThreadsStatus,
  getEligibleMochiThreadsPosts,
  toVietnamIsoString
} = require('./mochiManager');
const {
  getMochiWorkerStatus,
  getMochiScanStatus,
  getMochiScheduleStatus
} = require('./mochiWorker');

const MOCHI_THREADS_PROFILE_DIR = path.join(ROOT_DIR, 'profiles', 'mochi-auto', 'chrome_profile_threads');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const THREADS_MAX_CAPTION_LEN = 500;
const THREADS_MIN_LEAD_MINUTES = 15;
const MAX_CALENDAR_MONTH_STEPS = 12;

let threadsBatchRunning = false;
let threadsStopRequested = false;
let activeThreadsContext = null;
let threadsLoginContext = null;
let threadsLoginOpening = false;

const threadsState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  totalCount: 0,
  processedCount: 0,
  succeededCount: 0,
  failedCount: 0,
  currentPostId: null,
  currentPostCode: '',
  message: 'Sẵn sàng lên lịch Threads',
  lastError: null
};

function getMochiThreadsStatus() {
  return { ...threadsState };
}

function stopMochiThreadsScheduleBatch() {
  if (!threadsBatchRunning) {
    return { ok: true, running: false, message: 'Không có phiên lên lịch Threads nào đang chạy.' };
  }
  threadsStopRequested = true;
  threadsState.message = 'Đang dừng lên lịch Threads sau khi hoàn tất bài hiện tại...';
  return { ok: true, running: true, message: threadsState.message };
}

function randomBetween(minMs, maxMs) {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

async function humanDelay(baseMs = 1100) {
  const min = Math.max(350, Math.floor(baseMs * 0.7));
  const max = Math.floor(baseMs * 1.3);
  await new Promise((r) => setTimeout(r, randomBetween(min, max)));
}

/**
 * Chuan bi caption cho Threads:
 * - GIU NGUYEN 100% finalCaption nhu Facebook, BAO GOM dong ma bai M+DDMMYY.NN o dong 1 (KHONG cat bo ma bai).
 * - Neu <= 500 ky tu: giu nguyen van ban goc (chi chuan hoa xuong dong va trim 2 dau).
 * - Neu > 500 ky tu: cat gon phan than mo ta o giua de tong <= 500 ky tu, uu tien giu dong ma bai o dau,
 *   dong Size va cac dong gia o cuoi.
 */
function prepareThreadsCaption(finalCaption, maxLength = THREADS_MAX_CAPTION_LEN) {
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) >= 20 ? Math.floor(Number(maxLength)) : THREADS_MAX_CAPTION_LEN;
  const normalized = String(finalCaption || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  const originalLength = normalized.length;

  if (originalLength <= limit) {
    return { text: normalized, truncated: false, originalLength };
  }

  const lines = normalized.split('\n');
  const hasCodeHeader = lines.length > 0 && /^M\d{6}\.\d+$/i.test(lines[0].trim());
  const headerLines = hasCodeHeader ? [lines[0].trim()] : [];
  let bodyStart = hasCodeHeader ? 1 : 0;

  // Xac dinh nhom dong cuoi quan trong (Size + gia #xxxk / Fullset)
  const footerLines = [];
  let footerStart = lines.length;
  for (let i = lines.length - 1; i >= bodyStart; i--) {
    const trimmed = lines[i].trim();
    const isFooter =
      !trimmed ||
      /^size\b/i.test(trimmed) ||
      /#\d+k\b/i.test(trimmed) ||
      /^fullset\b/i.test(trimmed);
    if (isFooter) {
      footerStart = i;
    } else {
      break;
    }
  }
  for (let i = footerStart; i < lines.length; i++) {
    footerLines.push(lines[i]);
  }

  const bodyLines = lines.slice(bodyStart, footerStart);
  const bodyText = bodyLines.join('\n').trim();

  const fixedPrefix = headerLines.length ? headerLines.join('\n') + '\n' : '';
  const fixedSuffix = footerLines.length ? '\n' + footerLines.join('\n') : '';
  const reservedLen = fixedPrefix.length + fixedSuffix.length;

  if (bodyText && reservedLen + 4 <= limit) {
    const allowedBody = limit - reservedLen - 1; // tru 1 ky tu cho dau "…"
    const trimmedBody = bodyText.slice(0, Math.max(1, allowedBody)).trimEnd() + '…';
    const combined = (fixedPrefix + trimmedBody + fixedSuffix).trim();
    if (combined.length <= limit) {
      return { text: combined, truncated: true, originalLength };
    }
  }

  // Fallback: giu header + cat cuoi an toan <= limit
  const headFooter = (fixedPrefix.trimEnd() + (fixedPrefix && fixedSuffix ? '\n' : '') + fixedSuffix.trimStart()).trim();
  if (headFooter.length > 0 && headFooter.length <= limit) {
    return { text: headFooter, truncated: true, originalLength };
  }

  return {
    text: normalized.slice(0, Math.max(1, limit - 1)).trimEnd() + '…',
    truncated: true,
    originalLength
  };
}

/**
 * Parse tieu de thang/nam tren popup lich Threads (Tieng Viet & Tieng Anh).
 * Tra ve { year, month } voi month tu 1..12, hoac null neu khong khop.
 */
function parseThreadsCalendarHeader(headerText = '') {
  const raw = String(headerText || '').replace(/\s+/g, ' ').trim();
  if (!raw) return null;

  // "Tháng 12 2026", "Tháng 1, 2027", "Tháng 12 năm 2026"
  const viMatch = raw.match(/th[aá]ng\s*(\d{1,2})\s*(?:,|năm|\/)?\s*(20\d{2})/i);
  if (viMatch) {
    const month = Number(viMatch[1]);
    const year = Number(viMatch[2]);
    if (month >= 1 && month <= 12) return { year, month };
  }

  // "2026年12月"
  const cnMatch = raw.match(/(20\d{2})\s*年\s*(\d{1,2})\s*月/);
  if (cnMatch) {
    const year = Number(cnMatch[1]);
    const month = Number(cnMatch[2]);
    if (month >= 1 && month <= 12) return { year, month };
  }

  // "12/2026" hoac "2026-12"
  const slashMatch = raw.match(/\b(\d{1,2})\/(20\d{2})\b/);
  if (slashMatch) {
    const month = Number(slashMatch[1]);
    const year = Number(slashMatch[2]);
    if (month >= 1 && month <= 12) return { year, month };
  }

  // English month names: "December 2026", "Jan 2027"
  const enMonths = {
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
  const enMatch = raw.match(/\b([a-z]{3,9})\.?\s*(?:,)?\s*(20\d{2})\b/i);
  if (enMatch) {
    const m = enMonths[enMatch[1].toLowerCase()];
    const year = Number(enMatch[2]);
    if (m) return { year, month: m };
  }

  return null;
}

/**
 * Tinh so buoc chuyen thang tu (currentYear, currentMonth) den (targetYear, targetMonth).
 * Duong (+) = bam thang sau, Am (-) = bam thang truoc, 0 = cung thang.
 */
function computeCalendarMonthSteps(currentYear, currentMonth, targetYear, targetMonth) {
  const cy = Number(currentYear);
  const cm = Number(currentMonth);
  const ty = Number(targetYear);
  const tm = Number(targetMonth);
  if (
    !Number.isInteger(cy) ||
    !Number.isInteger(cm) ||
    !Number.isInteger(ty) ||
    !Number.isInteger(tm) ||
    cm < 1 ||
    cm > 12 ||
    tm < 1 ||
    tm > 12
  ) {
    return null;
  }
  return (ty - cy) * 12 + (tm - cm);
}

/**
 * Chon dung o ngay thuoc thang hien tai tren luoi lich Threads.
 * Loai bo tuyet doi cac o bi disabled / aria-disabled / outsideMonth va dung bien luoi
 * [firstOneIdx, nextOneIdx) de chan dung cac ngay mo cua thang truoc (vd 29, 30) hoac thang sau (vd 1, 2).
 */
function selectThreadsCalendarDayCell(allGridCells, targetDayNum, options = {}) {
  const dayNum = Number(targetDayNum);
  if (!Number.isInteger(dayNum) || dayNum < 1 || dayNum > 31) return null;
  const cells = Array.isArray(allGridCells) ? allGridCells : [];
  if (cells.length === 0) return null;

  // Xac dinh bien thang hien tai neu truyen day du luoi lich (>= 28 o)
  let inMonthStart = 0;
  let inMonthEnd = cells.length;
  if (cells.length >= 28) {
    const firstOneIdx = cells.findIndex((c, idx) => idx <= 6 && Number(c && c.dayNum) === 1);
    if (firstOneIdx !== -1) {
      inMonthStart = firstOneIdx;
      const nextOneIdx = cells.findIndex(
        (c, idx) => idx >= firstOneIdx + 28 && Number(c && c.dayNum) === 1
      );
      if (nextOneIdx !== -1) {
        inMonthEnd = nextOneIdx;
      }
    }
  }

  const isCellDisabledOrOutside = (c) => {
    if (!c) return true;
    if (c.disabled === true) return true;
    if (c.ariaDisabled === true) return true;
    if (c.cursorNotAllowed === true) return true;
    if (c.outsideMonth === true) return true;
    if (c.pointerEventsNone === true) return true;
    if (typeof c.opacity === 'number' && Number.isFinite(c.opacity) && c.opacity < 0.7) return true;
    return false;
  };

  // Uu tien loc trong dung khoang thang hien tai [inMonthStart, inMonthEnd)
  const scopedMatches = [];
  for (let i = inMonthStart; i < inMonthEnd; i++) {
    const cell = cells[i];
    if (!cell || Number(cell.dayNum) !== dayNum) continue;
    if (isCellDisabledOrOutside(cell)) continue;
    scopedMatches.push(cell);
  }

  if (scopedMatches.length === 1) {
    return scopedMatches[0];
  }
  if (scopedMatches.length > 1) {
    // Fallback vi tri neu co nhieu o hop le trung so ngay (vd chi truyen danh sach rut gon)
    return dayNum >= 20 ? scopedMatches[scopedMatches.length - 1] : scopedMatches[0];
  }

  return null;
}

/**
 * Thuc thi nghiem ngat trinh tu len lich:
 * Buoc A (chon thang/nam) -> Buoc B+C (chon ngay + xac minh, toi da maxDayAttempts lan)
 * -> CHI khi da xac minh chon ngay thanh cong moi chay Buoc D (dien gio/phut + bam Done + xac minh banner).
 */
async function executeThreadsScheduleSequence({
  selectMonth,
  selectAndVerifyDay,
  fillTimeAndDone,
  verifyBanner,
  targetDayLabel = '',
  maxDayAttempts = 2
}) {
  if (typeof selectMonth === 'function') {
    await selectMonth();
  }

  const attempts = Math.max(1, Math.min(3, Number(maxDayAttempts) || 2));
  let dayResult = null;
  let lastReason = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    dayResult = await selectAndVerifyDay(attempt, attempts);
    if (dayResult && dayResult.verified === true) {
      break;
    }
    lastReason = (dayResult && dayResult.reason) ? String(dayResult.reason) : '';
  }

  if (!dayResult || dayResult.verified !== true) {
    const selectedInfo = dayResult && dayResult.detectedSelectedDay
      ? ` (ngày đang chọn: ${dayResult.detectedSelectedDay})`
      : '';
    const extraReason = lastReason ? ` — ${lastReason}` : '';
    throw new Error(
      `THREADS_CALENDAR_DAY_SELECT_FAILED: Chưa chọn được ngày ${targetDayLabel || 'mục tiêu'} trên popup lịch Threads${selectedInfo}${extraReason} — hủy điền giờ để tránh hẹn nhầm ngày.`
    );
  }

  await fillTimeAndDone();
  if (typeof verifyBanner === 'function') {
    await verifyBanner();
  }
  return { ok: true, dayResult };
}

/**
 * Chuan hoa va so khop banner thoi gian hen dang Threads (ho tro 24h, 12h AM/PM,
 * dau cach thuong / \u00a0 / \u202f, "Posting tomorrow...", "Posting Wed, Dec 30 at...", "Đăng vào...").
 */
function matchThreadsScheduleBanner(bannerText, { targetHour, targetMinute, targetDayNum } = {}) {
  const normalizedText = String(bannerText || '')
    .replace(/[\s\u00a0\u202f]+/g, ' ')
    .trim();

  if (!normalizedText) {
    return {
      matched: false,
      timeMatched: false,
      dayMatched: false,
      normalizedText: '',
      parsedBannerDay: null,
      reason: 'BANNER_EMPTY'
    };
  }

  const hNum = Number(targetHour);
  const mNum = Number(targetMinute);
  if (!Number.isInteger(hNum) || !Number.isInteger(mNum)) {
    return {
      matched: false,
      timeMatched: false,
      dayMatched: false,
      normalizedText,
      parsedBannerDay: null,
      reason: 'INVALID_TARGET_TIME'
    };
  }

  let timeMatched = false;

  // Uu tien bat dinh dang 12h co AM/PM (khong phan biet hoa/thuong, ranh gioi tu ro rang)
  const ampmMatches = [...normalizedText.matchAll(/(?<!\d)(\d{1,2}):(\d{2})\s*(AM|PM)\b/gi)];
  if (ampmMatches.length > 0) {
    for (const m of ampmMatches) {
      const h12 = Number(m[1]);
      const mm = Number(m[2]);
      const meridiem = String(m[3]).toUpperCase();
      if (h12 < 1 || h12 > 12 || mm < 0 || mm > 59) continue;
      let h24 = h12 % 12;
      if (meridiem === 'PM') h24 += 12;
      if (h24 === hNum && mm === mNum) {
        timeMatched = true;
        break;
      }
    }
  } else {
    // Dinh dang 24h (vd 09:00, 12:00, 15:00)
    const h24Matches = [...normalizedText.matchAll(/(?<!\d)(\d{1,2}):(\d{2})(?!\d)/g)];
    for (const m of h24Matches) {
      const hh = Number(m[1]);
      const mm = Number(m[2]);
      if (hh === hNum && mm === mNum) {
        timeMatched = true;
        break;
      }
    }
  }

  // Kiem tra ngay neu banner hien ro ngay/thang dang chu (bo qua neu chi ghi today/tomorrow/hôm nay/ngày mai)
  const explicitEnMonthFirst = normalizedText.match(
    /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\s+(\d{1,2})(?!\d|:)/i
  );
  const explicitEnDayFirst = normalizedText.match(
    /(?<!\d)(\d{1,2})\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?\b/i
  );
  const explicitViDay = normalizedText.match(/(?<!\d)(\d{1,2})\s*(?:thg|tháng|\/)\s*\d{1,2}\b/i);
  const parsedBannerDay = explicitEnMonthFirst
    ? Number(explicitEnMonthFirst[1])
    : explicitEnDayFirst
      ? Number(explicitEnDayFirst[1])
      : explicitViDay
        ? Number(explicitViDay[1])
        : null;

  const hasTargetDay = Number.isInteger(Number(targetDayNum));
  const dayMatched = !hasTargetDay || parsedBannerDay === null || parsedBannerDay === Number(targetDayNum);

  return {
    matched: Boolean(timeMatched && dayMatched),
    timeMatched,
    dayMatched,
    normalizedText,
    parsedBannerDay,
    reason: !timeMatched ? 'TIME_MISMATCH' : (!dayMatched ? 'DAY_MISMATCH' : 'OK')
  };
}

async function launchMochiThreadsContext(options = {}) {
  const loginOnly = Boolean(options.loginOnly);
  fsSync.mkdirSync(MOCHI_THREADS_PROFILE_DIR, { recursive: true });
  const args = getAutoMinimizeArgs({ loginOnly });
  const launchOpts = {
    headless: false,
    viewport: null,
    args
  };
  try {
    return await chromium.launchPersistentContext(MOCHI_THREADS_PROFILE_DIR, {
      ...launchOpts,
      channel: 'chrome'
    });
  } catch (_) {
    return await chromium.launchPersistentContext(MOCHI_THREADS_PROFILE_DIR, launchOpts);
  }
}

async function openMochiThreadsLoginBrowser() {
  if (threadsBatchRunning) {
    throw new Error('Đang chạy lên lịch hàng loạt Threads Mochi. Vui lòng dừng hoặc đợi xong trước khi mở Đăng nhập Threads.');
  }
  if (threadsLoginOpening) {
    return { ok: true, message: 'Đang mở cửa sổ Chrome đăng nhập Threads Mochi...' };
  }
  if (threadsLoginContext) {
    try {
      const pages = threadsLoginContext.pages();
      if (pages.length > 0 && !pages[0].isClosed()) {
        await pages[0].bringToFront().catch(() => {});
        return { ok: true, message: 'Cửa sổ Chrome đăng nhập Threads Mochi đang mở sẵn.' };
      }
    } catch (_) {}
    threadsLoginContext = null;
  }

  threadsLoginOpening = true;
  try {
    const ctx = await launchMochiThreadsContext({ loginOnly: true });
    threadsLoginContext = ctx;
    ctx.on('close', () => {
      if (threadsLoginContext === ctx) threadsLoginContext = null;
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    return {
      ok: true,
      profileDir: MOCHI_THREADS_PROFILE_DIR,
      message: 'Đã mở Chrome profile riêng cho Threads Mochi. Hãy đăng nhập tài khoản Threads rồi đóng cửa sổ trước khi chạy lên lịch.'
    };
  } finally {
    threadsLoginOpening = false;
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

async function attachThreadsCommunity(page, dialog, communityName) {
  const community = String(communityName || '').trim();
  if (!community) return;

  const topicCandidates = [
    dialog.locator('input[placeholder="Cộng đồng hoặc chủ đề"]').first(),
    dialog.locator('input[placeholder*="Cộng đồng" i], input[placeholder*="Chủ đề" i]').first(),
    dialog.locator('input[placeholder*="Add a topic" i], input[placeholder*="topic" i], input[placeholder*="community" i]').first()
  ];

  let topicInput = null;
  for (const cand of topicCandidates) {
    if ((await cand.count().catch(() => 0)) > 0 && (await cand.isVisible().catch(() => false))) {
      topicInput = cand;
      break;
    }
  }
  if (!topicInput) {
    throw new Error(`THREADS_COMMUNITY_INPUT_MISSING: Không tìm thấy ô "Cộng đồng hoặc chủ đề" để gắn "${community}".`);
  }

  await topicInput.click();
  await topicInput.fill(community);
  await humanDelay(1000);

  const escaped = community.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const suggestion = page
    .locator('[role="option"], [role="menuitem"], [role="listbox"] [role="button"]')
    .filter({ hasText: new RegExp(escaped, 'i') })
    .first();

  let pickedFromDropdown = false;
  if ((await suggestion.count().catch(() => 0)) > 0 && (await suggestion.isVisible().catch(() => false))) {
    await suggestion.click();
    pickedFromDropdown = true;
    await humanDelay(700);
  } else {
    await page.keyboard.press('Enter');
    await humanDelay(700);
  }

  // Xac minh lai Cong dong thuc su da duoc gan (KHONG nuot loi am tham)
  const verified = await dialog
    .evaluate((el, targetText) => {
      const targetLow = targetText.toLowerCase();
      const inputs = Array.from(el.querySelectorAll('input'));
      for (const inp of inputs) {
        const val = String(inp.value || '').trim().toLowerCase();
        if (val && (val === targetLow || val.includes(targetLow))) return true;
      }
      const text = String(el.innerText || '').toLowerCase();
      return text.includes(targetLow);
    }, community)
    .catch(() => false);

  if (!pickedFromDropdown && !verified) {
    throw new Error(
      `THREADS_COMMUNITY_NOT_ATTACHED: Không tìm thấy gợi ý và không xác nhận được đã gắn Cộng đồng "${community}" trên Threads.`
    );
  }
}

async function uploadMochiImagesToThreads(dialog, imagePaths = []) {
  const validImages = (Array.isArray(imagePaths) ? imagePaths : [])
    .map((p) => String(p || '').trim())
    .filter((p) => p && fsSync.existsSync(p));

  if (!validImages.length) {
    return { uploadedCount: 0 };
  }

  const fileInput = dialog.locator('input[type="file"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 10000 }).catch(() => {
    throw new Error('THREADS_MEDIA_INPUT_MISSING: Không tìm thấy input[type="file"] trong khung soạn bài Threads.');
  });

  await fileInput.setInputFiles(validImages);

  // Cho du so luong anh/nut thao tac anh hien thi on dinh (khong nuot loi neu thieu anh)
  const expectedCount = validImages.length;
  const deadline = Date.now() + Math.max(35000, expectedCount * 12000);
  let readyCount = 0;

  while (Date.now() < deadline) {
    readyCount = await dialog
      .evaluate(() => {
        const actionBtns = document.querySelectorAll(
          '[role="dialog"] [role="button"][aria-label="Hành động với file đính kèm"], ' +
          '[role="dialog"] [role="button"][aria-label*="file đính kèm" i], ' +
          '[role="dialog"] [role="button"][aria-label*="Remove" i], ' +
          '[role="dialog"] [role="button"][aria-label*="Xóa" i], ' +
          '[role="dialog"] [role="button"][aria-label*="Media actions" i]'
        );
        if (actionBtns.length > 0) return actionBtns.length;
        const previewImgs = Array.from(document.querySelectorAll('[role="dialog"] img')).filter((img) => {
          const src = String(img.getAttribute('src') || '');
          const rect = img.getBoundingClientRect();
          return rect.width >= 60 && rect.height >= 60 && (src.startsWith('blob:') || src.startsWith('data:') || /cdninstagram|fbcdn|threads/i.test(src));
        });
        return previewImgs.length;
      })
      .catch(() => 0);

    if (readyCount >= expectedCount) {
      break;
    }
    await new Promise((r) => setTimeout(r, 700));
  }

  if (readyCount < expectedCount) {
    throw new Error(`THREADS_MEDIA_UPLOAD_INCOMPLETE: Chỉ xác nhận được ${readyCount}/${expectedCount} ảnh tải lên Threads.`);
  }

  await humanDelay(1000);
  return { uploadedCount: readyCount };
}

async function resolveThreadsScheduleContainer(page, doneBtn, hourInput) {
  // Tim container bao quanh CA nut Done, o nhap gio va header lich thang/nam (tranh lay nham footer qua hep)
  for (let depth = 2; depth <= 8; depth++) {
    const candidate = doneBtn.locator(`xpath=ancestor::div[${depth}]`);
    if ((await candidate.count().catch(() => 0)) === 0) break;
    const info = await candidate
      .evaluate((el) => {
        const hasHour = Boolean(el.querySelector('input[placeholder="hh"]'));
        const text = String(el.innerText || '');
        return { hasHour, text };
      })
      .catch(() => ({ hasHour: false, text: '' }));
    if (info.hasHour && parseThreadsCalendarHeader(info.text)) {
      return candidate;
    }
  }
  const lastDialog = page.locator('[role="dialog"]').last();
  if ((await lastDialog.count().catch(() => 0)) > 0) {
    return lastDialog;
  }
  return doneBtn.locator('xpath=ancestor::div[4]');
}

async function inspectThreadsCalendarGrid(scheduleContainer, targetMonth, targetYear) {
  return await scheduleContainer.evaluate(
    (root, ctx) => {
      const parseRgba = (colorStr) => {
        if (!colorStr) return null;
        const m = String(colorStr).match(/rgba?\((\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\)/i);
        if (!m) return null;
        return {
          r: Number(m[1]),
          g: Number(m[2]),
          b: Number(m[3]),
          a: m[4] === undefined ? 1 : Number(m[4])
        };
      };
      const luminance = (rgb) => (rgb ? 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b : null);

      // Xoa danh dau tam cua lan quet truoc
      root.querySelectorAll('[data-mc-cal-idx]').forEach((n) => n.removeAttribute('data-mc-cal-idx'));

      const hourEl = root.querySelector('input[placeholder="hh"]');
      const hourTop = hourEl ? hourEl.getBoundingClientRect().top : Infinity;

      const dayRegex = /^([1-9]|[12]\d|3[01])$/;
      const rawCandidates = [];

      // DOM that cua Threads dung leaf SPAN cho so ngay (vd <span>29</span>) nam trong 2 lop DIV (grandparent DIV mang cham tron nen den rgb(0,0,0))
      const allNodes = Array.from(root.querySelectorAll('span, button, [role="button"], [role="gridcell"], div, td'));
      for (const el of allNodes) {
        if (el.closest('input, textarea, select')) continue;
        const isLeaf = el.children.length === 0;
        const isInteractive = el.matches('button, [role="button"], [role="gridcell"]');
        if (!isLeaf && !isInteractive) continue;
        const txt = String(el.innerText || el.textContent || '').trim();
        if (!dayRegex.test(txt)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0 || rect.width > 80 || rect.height > 80) continue;
        if (Number.isFinite(hourTop) && rect.top >= hourTop - 2) continue;
        rawCandidates.push({ textEl: el, text: txt, rect });
      }

      // Khu trung theo toa do & text (uu tien leaf SPAN)
      const uniqueMap = new Map();
      for (const item of rawCandidates) {
        const key = `${Math.round(item.rect.left / 12)}_${Math.round(item.rect.top / 12)}_${item.text}`;
        const prev = uniqueMap.get(key);
        if (!prev || (item.textEl.tagName === 'SPAN' && prev.textEl.tagName !== 'SPAN')) {
          uniqueMap.set(key, item);
        }
      }

      // Sap xep theo thu tu doc luoi lich: hang tren -> duoi, trai -> phai
      const sorted = Array.from(uniqueMap.values()).sort((a, b) => {
        const rowDiff = Math.round(a.rect.top / 14) - Math.round(b.rect.top / 14);
        if (rowDiff !== 0) return rowDiff;
        return a.rect.left - b.rect.left;
      });

      const enMonthNames = [
        '', 'january', 'february', 'march', 'april', 'may', 'june',
        'july', 'august', 'september', 'october', 'november', 'december'
      ];
      const enShortNames = [
        '', 'jan', 'feb', 'mar', 'apr', 'may', 'jun',
        'jul', 'aug', 'sep', 'oct', 'nov', 'dec'
      ];

      const mentionsOtherMonth = (str) => {
        if (!str) return false;
        const lower = String(str).toLowerCase();
        for (let m = 1; m <= 12; m++) {
          if (m === ctx.targetMonth) continue;
          const fullRe = new RegExp(`\\b${enMonthNames[m]}\\b`, 'i');
          const shortRe = new RegExp(`\\b${enShortNames[m]}\\.?\\b`, 'i');
          const viRe = new RegExp(`th[aá]ng\\s*${m}(?!\\d)`, 'i');
          if (fullRe.test(lower) || shortRe.test(lower) || viRe.test(lower)) {
            return true;
          }
        }
        return false;
      };

      const inspected = sorted.map((item, gridIndex) => {
        const { textEl, text, rect } = item;

        // Leo len toi da 4 cap cha (van trong kich thuoc o ngay <= 68x68) de lay cham tron nen den (grandparent DIV),
        // trang thai cursor:not-allowed, aria-* va text ngay day du (vd "Sunday, November 29, 2026 29")
        const cellChain = [];
        let cur = textEl;
        for (let up = 0; up <= 4 && cur && cur !== root; up++, cur = cur.parentElement) {
          const cr = cur.getBoundingClientRect();
          if (cr.width <= 0 || cr.height <= 0) continue;
          if (up > 0 && (cr.width > 68 || cr.height > 68)) break;
          cellChain.push({ el: cur, rect: cr });
        }

        const clickTarget = cellChain.length > 0 ? cellChain[cellChain.length - 1] : { el: textEl, rect };
        clickTarget.el.setAttribute('data-mc-cal-idx', String(gridIndex));

        const textStyle = window.getComputedStyle(textEl);
        let opacity = parseFloat(textStyle.opacity || '1') || 1;
        let disabled = Boolean(textEl.disabled || textEl.hasAttribute('disabled'));
        let ariaDisabled = textEl.getAttribute('aria-disabled') === 'true';
        let pointerEventsNone = textStyle.pointerEvents === 'none';
        let cursorNotAllowed = textStyle.cursor === 'not-allowed';
        let explicitSelected = false;
        let ariaLabel = '';
        let cellFullText = '';

        let solidBg = '';
        let solidBgLum = null;
        let solidBgAlpha = 0;

        for (const node of cellChain) {
          const n = node.el;
          const st = window.getComputedStyle(n);
          const op = parseFloat(st.opacity || '1');
          if (Number.isFinite(op)) opacity = Math.min(opacity, op);
          if (n.disabled || n.hasAttribute('disabled')) disabled = true;
          if (n.getAttribute('aria-disabled') === 'true') ariaDisabled = true;
          if (st.pointerEvents === 'none') pointerEventsNone = true;
          if (st.cursor === 'not-allowed') cursorNotAllowed = true;

          if (
            n.getAttribute('aria-selected') === 'true' ||
            n.getAttribute('aria-pressed') === 'true' ||
            n.getAttribute('aria-current') === 'date' ||
            n.getAttribute('aria-current') === 'true' ||
            n.getAttribute('data-selected') === 'true' ||
            /\b(active|selected)\b/i.test(String(n.className || ''))
          ) {
            explicitSelected = true;
          }

          if (!ariaLabel) {
            const al = String(n.getAttribute('aria-label') || '').trim();
            if (al) ariaLabel = al;
          }

          const innerTxt = String(n.innerText || n.textContent || '').replace(/\s+/g, ' ').trim();
          if (innerTxt.length > cellFullText.length && innerTxt.length <= 60) {
            cellFullText = innerTxt;
          }

          if (!solidBg) {
            const bg = parseRgba(st.backgroundColor);
            if (bg && bg.a >= 0.75) {
              solidBg = `${bg.r},${bg.g},${bg.b}`;
              solidBgLum = luminance(bg);
              solidBgAlpha = bg.a;
            }
          }
        }

        const outsideByLabel = mentionsOtherMonth(ariaLabel) || mentionsOtherMonth(cellFullText);

        const fgRgb = parseRgba(textStyle.color);
        const fgLum = luminance(fgRgb);
        const contrast =
          solidBgLum !== null && fgLum !== null ? Math.abs(solidBgLum - fgLum) : 0;

        const clickRect = clickTarget.rect || rect;
        return {
          gridIndex,
          text,
          dayNum: Number(text),
          disabled,
          ariaDisabled,
          cursorNotAllowed,
          pointerEventsNone,
          opacity,
          outsideMonth: Boolean(
            disabled ||
            ariaDisabled ||
            cursorNotAllowed ||
            pointerEventsNone ||
            opacity < 0.7 ||
            outsideByLabel
          ),
          explicitSelected,
          solidBg,
          solidBgAlpha,
          solidBgLum,
          fgLum,
          contrast,
          ariaLabel,
          cellFullText,
          centerX: clickRect.left + clickRect.width / 2,
          centerY: clickRect.top + clickRect.height / 2
        };
      });

      // Dem tan suat solidBg de nhan dien dung cham tron nen den/trang cua o ngay dang duoc chon
      const bgCounts = {};
      for (const c of inspected) {
        if (c.solidBg) {
          bgCounts[c.solidBg] = (bgCounts[c.solidBg] || 0) + 1;
        }
      }

      return inspected.map((c) => {
        const isUniqueHighContrastCircle =
          Boolean(c.solidBg) &&
          c.solidBgAlpha >= 0.75 &&
          (bgCounts[c.solidBg] || 0) <= 2 &&
          c.contrast >= 115;
        return {
          ...c,
          selected: Boolean(c.explicitSelected || isUniqueHighContrastCircle)
        };
      });
    },
    { targetMonth, targetYear }
  );
}

async function fillThreadsSchedulePopup(page, dialog, scheduledAtIso) {
  const schedMs = new Date(scheduledAtIso).getTime();
  if (!Number.isFinite(schedMs)) {
    throw new Error(`THREADS_INVALID_SCHEDULE_TIME: Thời gian hẹn đăng không hợp lệ (${scheduledAtIso}).`);
  }
  const vnDate = new Date(schedMs + 7 * 60 * 60 * 1000);
  const targetYear = vnDate.getUTCFullYear();
  const targetMonth = vnDate.getUTCMonth() + 1; // 1..12
  const targetDayNum = vnDate.getUTCDate();
  const targetDay = String(targetDayNum);
  const targetHour = String(vnDate.getUTCHours()).padStart(2, '0');
  const targetMinute = String(vnDate.getUTCMinutes()).padStart(2, '0');
  const expectedTimeStr = `${targetHour}:${targetMinute}`;
  const targetDayLabel = `${String(targetDayNum).padStart(2, '0')}/${String(targetMonth).padStart(2, '0')}/${targetYear}`;

  const moreBtn = dialog
    .getByRole('button', { name: /Xem thêm|More/i })
    .first();
  await moreBtn.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
    throw new Error('THREADS_SCHEDULE_MENU_MISSING: Không tìm thấy nút "Xem thêm" (...) trên khung soạn Threads.');
  });
  await moreBtn.click();
  await humanDelay(600);

  const scheduleMenuItem = page
    .locator('[role="menuitem"]')
    .filter({ hasText: /Lên lịch|Schedule/i })
    .first();
  await scheduleMenuItem.waitFor({ state: 'visible', timeout: 8000 }).catch(() => {
    throw new Error('THREADS_SCHEDULE_OPTION_MISSING: Không tìm thấy mục "Lên lịch / Schedule" trong menu Threads.');
  });
  await scheduleMenuItem.click();
  await humanDelay(800);

  const doneBtn = page.getByRole('button', { name: /^(Xong|Done)$/i }).last();
  await doneBtn.waitFor({ state: 'visible', timeout: 8000 });

  const hourInput = page.locator('input[placeholder="hh"]').last();
  const minInput = page.locator('input[placeholder="mm"]').last();
  await hourInput.waitFor({ state: 'visible', timeout: 8000 });

  const scheduleContainer = await resolveThreadsScheduleContainer(page, doneBtn, hourInput);

  await executeThreadsScheduleSequence({
    targetDayLabel,
    maxDayAttempts: 2,

    // BUOC A: Chuyen dung thang/nam dich (ho tro Tieng Anh "December 2026" & Tieng Viet)
    selectMonth: async () => {
      for (let step = 0; step < MAX_CALENDAR_MONTH_STEPS; step++) {
        const headerText = await scheduleContainer
          .evaluate((el) => String(el.innerText || ''))
          .catch(() => '');
        const curHeader = parseThreadsCalendarHeader(headerText);
        if (!curHeader) {
          throw new Error(
            `THREADS_CALENDAR_HEADER_MISSING: Không đọc được tiêu đề tháng/năm trên popup lịch Threads (kỳ vọng ${targetMonth}/${targetYear}).`
          );
        }

        const diff = computeCalendarMonthSteps(curHeader.year, curHeader.month, targetYear, targetMonth);
        if (diff === null || diff === 0) break;

        const navRegex = diff > 0 ? /Next Month|Tháng sau|Tiếp|Next/i : /Previous Month|Tháng trước|Trước|Prev|Previous/i;
        let navBtn = scheduleContainer.getByRole('button', { name: navRegex }).first();
        let clicked = false;
        if ((await navBtn.count().catch(() => 0)) > 0 && (await navBtn.isVisible().catch(() => false))) {
          await navBtn.click();
          clicked = true;
        } else {
          // Fallback: tim 2 nut icon mui ten nam tren header lich (truoc/sau)
          const arrowBtns = scheduleContainer.locator('button, [role="button"]').filter({ has: page.locator('svg') });
          const cnt = await arrowBtns.count().catch(() => 0);
          if (cnt >= 2) {
            const pickBtn = diff > 0 ? arrowBtns.nth(1) : arrowBtns.nth(0);
            if (await pickBtn.isVisible().catch(() => false)) {
              await pickBtn.click();
              clicked = true;
            }
          }
        }
        if (!clicked) {
          throw new Error(
            `THREADS_CALENDAR_NAV_FAILED: Không chuyển được lịch Threads từ ${curHeader.month}/${curHeader.year} sang ${targetMonth}/${targetYear}.`
          );
        }
        await humanDelay(450);
      }

      // Xac minh lai thang/nam sau khi chuyen
      const finalHeaderText = await scheduleContainer.evaluate((el) => String(el.innerText || '')).catch(() => '');
      const finalHeader = parseThreadsCalendarHeader(finalHeaderText);
      if (!finalHeader || finalHeader.year !== targetYear || finalHeader.month !== targetMonth) {
        const actualLabel = finalHeader ? `${finalHeader.month}/${finalHeader.year}` : 'không xác định';
        throw new Error(
          `THREADS_CALENDAR_MONTH_MISMATCH: Lịch đang ở ${actualLabel}, kỳ vọng ${targetMonth}/${targetYear}.`
        );
      }
    },

    // BUOC B + C: Chon dung o ngay thuoc thang hien tai (loai bo ngay mo thang truoc/sau) & XAC MINH ngay da duoc chon
    selectAndVerifyDay: async (attempt) => {
      const gridBefore = await inspectThreadsCalendarGrid(scheduleContainer, targetMonth, targetYear);
      const targetCell = selectThreadsCalendarDayCell(gridBefore, targetDayNum, { targetMonth, targetYear });
      if (!targetCell) {
        return {
          verified: false,
          reason: `Không tìm thấy ô ngày hợp lệ "${targetDay}" thuộc tháng ${targetMonth}/${targetYear}`
        };
      }

      // Neu ngay dich da o trang thai duoc chon san
      if (targetCell.selected) {
        return { verified: true, alreadySelected: true, gridIndex: targetCell.gridIndex };
      }

      const exactLocator = scheduleContainer.locator(`[data-mc-cal-idx="${targetCell.gridIndex}"]`).first();
      if (attempt === 1) {
        await exactLocator.click({ timeout: 5000 }).catch(async () => {
          await page.mouse.click(targetCell.centerX, targetCell.centerY);
        });
      } else {
        await page.mouse.click(targetCell.centerX, targetCell.centerY);
      }

      await humanDelay(300);

      // Xac minh lai trang thai selected cua dung o ngay dich trong DOM (cham tron nen den o grandparent DIV + chu trang)
      const gridAfter = await inspectThreadsCalendarGrid(scheduleContainer, targetMonth, targetYear);
      const checkedCell = selectThreadsCalendarDayCell(gridAfter, targetDayNum, { targetMonth, targetYear });
      if (checkedCell && checkedCell.selected) {
        return { verified: true, gridIndex: checkedCell.gridIndex };
      }

      const activeCell = gridAfter.find((c) => c.selected);
      return {
        verified: false,
        detectedSelectedDay: activeCell ? activeCell.dayNum : null,
        reason: `Lần thử ${attempt}: ô ngày ${targetDay} chưa chuyển sang trạng thái đã chọn`
      };
    },

    // BUOC D: CHI sau khi xac minh chon ngay thanh cong moi dien gio/phut (xac minh inputValue) va bam Done
    fillTimeAndDone: async () => {
      const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';

      const setTwoDigitInput = async (inputLoc, expectedVal, fieldLabel) => {
        await inputLoc.click();
        await page.keyboard.press(selectAllKey);
        await page.keyboard.type(expectedVal, { delay: 30 });
        await humanDelay(200);
        let actual = String(await inputLoc.inputValue().catch(() => '')).trim();
        if (actual !== expectedVal && Number(actual) !== Number(expectedVal)) {
          await inputLoc.fill(expectedVal);
          await humanDelay(200);
          actual = String(await inputLoc.inputValue().catch(() => '')).trim();
        }
        if (actual !== expectedVal && Number(actual) !== Number(expectedVal)) {
          throw new Error(
            `THREADS_SCHEDULE_TIME_INPUT_FAILED: Không điền được ${fieldLabel} "${expectedVal}" trên popup lịch Threads (giá trị hiện tại: "${actual}").`
          );
        }
      };

      await setTwoDigitInput(hourInput, targetHour, 'giờ');
      await setTwoDigitInput(minInput, targetMinute, 'phút');

      await doneBtn.click();
      await doneBtn.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {
        throw new Error('THREADS_SCHEDULE_DONE_FAILED: Đã bấm nút Done nhưng popup lịch Threads không đóng.');
      });
      await humanDelay(600);
    },

    // Xac minh lai banner thoi gian hen dang (polling toi da 3s, loai tru vung caption textbox, ho tro moi dinh dang ngay/gio Threads)
    verifyBanner: async () => {
      const readBannerFromDialog = async () => {
        return await dialog
          .evaluate((root) => {
            const scheduleLineRe =
              /(?:\b(?:Posting|Scheduled)\b[^\n]{0,80}\d{1,2}:\d{2}|\b(?:Đăng|Lên lịch)\b[^\n]{0,80}\d{1,2}:\d{2})/i;
            const nodes = Array.from(root.querySelectorAll('span, div'));
            const hits = [];
            for (const el of nodes) {
              if (el.closest('[role="textbox"], textarea, input')) continue;
              if (el.children.length > 2) continue;
              const txt = String(el.innerText || el.textContent || '')
                .replace(/[\s\u00a0\u202f]+/g, ' ')
                .trim();
              if (!txt || txt.length < 8 || txt.length > 120) continue;
              if (scheduleLineRe.test(txt)) {
                hits.push(txt);
              }
            }
            if (hits.length > 0) {
              // Uu tien chuoi ngan gon nhat khop dung dong banner (khong dinh cac dong cha)
              hits.sort((a, b) => a.length - b.length);
              return { bannerText: hits[0], debugLines: [] };
            }
            // Thu thap vai dong header (ngoai textbox) de bao loi ro rang neu khong thay banner
            const debugLines = [];
            for (const el of nodes) {
              if (el.closest('[role="textbox"], textarea, input')) continue;
              if (el.children.length > 0) continue;
              const t = String(el.innerText || '').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
              if (t && t.length <= 100 && !debugLines.includes(t)) {
                debugLines.push(t);
                if (debugLines.length >= 6) break;
              }
            }
            return { bannerText: '', debugLines };
          })
          .catch(() => ({ bannerText: '', debugLines: [] }));
      };

      const deadline = Date.now() + 3000;
      let bannerText = '';
      let debugLines = [];
      while (Date.now() < deadline) {
        const res = await readBannerFromDialog();
        bannerText = res.bannerText;
        debugLines = res.debugLines;
        if (bannerText) break;
        await new Promise((r) => setTimeout(r, 250));
      }

      const hNum = Number(targetHour);
      const h12 = hNum % 12 === 0 ? 12 : hNum % 12;
      const ampm = hNum >= 12 ? 'PM' : 'AM';
      const expected12h = `${h12}:${targetMinute} ${ampm}`;

      const check = matchThreadsScheduleBanner(bannerText, {
        targetHour,
        targetMinute,
        targetDayNum
      });

      if (!check.timeMatched) {
        const ctxNote = !bannerText && debugLines.length > 0
          ? ` (dialog: ${debugLines.join(' | ')})`
          : '';
        throw new Error(
          `THREADS_SCHEDULE_BANNER_MISMATCH: Kỳ vọng "${expectedTimeStr}" (hoặc "${expected12h}") nhưng banner đang hiển thị "${bannerText}"${ctxNote}.`
        );
      }

      if (!check.dayMatched) {
        throw new Error(
          `THREADS_SCHEDULE_BANNER_DAY_MISMATCH: Kỳ vọng ngày ${targetDayLabel} nhưng banner hiển thị "${check.normalizedText}".`
        );
      }
    }
  });
}

const MAX_CONSECUTIVE_FAILURES = 3;

function createBatchCircuitBreaker(maxConsecutive = MAX_CONSECUTIVE_FAILURES) {
  const limit = Math.max(1, Number(maxConsecutive) || MAX_CONSECUTIVE_FAILURES);
  let consecutiveFailures = 0;
  return {
    onSuccess() {
      consecutiveFailures = 0;
      return { shouldStop: false, reason: null, consecutiveFailures };
    },
    onFailure(errCode = '') {
      consecutiveFailures += 1;
      if (errCode === 'THREADS_SCHEDULE_LIMIT_REACHED') {
        return { shouldStop: true, reason: 'LIMIT_REACHED', consecutiveFailures };
      }
      if (consecutiveFailures >= limit) {
        return { shouldStop: true, reason: 'CIRCUIT_BREAKER', consecutiveFailures };
      }
      return { shouldStop: false, reason: null, consecutiveFailures };
    },
    getCount() {
      return consecutiveFailures;
    }
  };
}

async function detectThreadsScheduleLimitPopup(page) {
  if (!page || page.isClosed()) return { limitReached: false, text: '' };
  const limitRe = /You can schedule up to 25 threads|Can['’]t schedule thread|tối đa 25 thread|không thể lên lịch thread/i;
  const hitText = await page
    .evaluate(() => {
      const re = /You can schedule up to 25 threads|Can['’]t schedule thread|tối đa 25 thread|không thể lên lịch thread/i;
      const nodes = Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], div, span'));
      for (const el of nodes) {
        const txt = String(el.innerText || '').trim();
        if (txt && txt.length <= 400 && re.test(txt)) {
          return txt;
        }
      }
      return '';
    })
    .catch(() => '');

  if (!hitText || !limitRe.test(hitText)) {
    return { limitReached: false, text: '' };
  }

  // Bam nut OK/Dong de dong popup an toan
  const okBtn = page.getByRole('button', { name: /^(OK|Đóng|Close)$/i }).last();
  if (await okBtn.isVisible().catch(() => false)) {
    await okBtn.click().catch(() => {});
    await humanDelay(300);
  }
  return { limitReached: true, text: hitText };
}

async function scheduleSingleMochiPostOnThreads(context, post, config) {
  let page = null;
  try {
    page = await context.newPage();
    await page.goto('https://www.threads.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await humanDelay(1400);

    // 1. Kiem tra dang nhap & mo khung soan bai
    const composerCandidates = [
      page.getByRole('button', { name: 'Thread mới' }).first(),
      page.getByRole('button', { name: 'New thread' }).first(),
      page.locator('[role="button"][aria-label="Tạo"], [role="button"][aria-label="Create"], a[aria-label="Tạo"], a[aria-label="Create"]').first(),
      page.getByText('Có gì mới?', { exact: true }).first(),
      page.getByText("What's new?", { exact: true }).first()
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

    if (!newThreadBtn) {
      const loggedOut = await isThreadsLoggedOut(page);
      if (loggedOut) {
        const err = new Error('Tài khoản Threads Mochi chưa đăng nhập. Hãy bấm nút "🔐 Đăng nhập Threads Mochi" ở Mục 1.');
        err.code = 'MOCHI_THREADS_NOT_LOGGED_IN';
        throw err;
      }
      throw new Error(`THREADS_COMPOSER_NOT_FOUND: Không tìm thấy nút tạo bài mới trên Threads (${page.url()}).`);
    }

    await newThreadBtn.click();
    const dialog = page.locator('[role="dialog"]').filter({ has: page.locator('[role="textbox"]') }).last();
    await dialog.waitFor({ state: 'visible', timeout: 10000 }).catch(() => {
      throw new Error('THREADS_DIALOG_NOT_OPENED: Khung soạn bài Threads không mở sau khi bấm tạo bài.');
    });
    await humanDelay(1000);

    // 2. Chuan bi & go caption (GIU NGUYEN ma bai M+DDMMYY.NN o dong 1, kiem tra tran 500 ky tu)
    const { text: captionText, truncated, originalLength } = prepareThreadsCaption(post.finalCaption);
    if (truncated) {
      console.warn(`[mochi:threads] Bai ${post.postCode || post.id} vuot 500 ky tu (${originalLength} -> ${captionText.length}), da rut gon phan mo ta nhung giu nguyen ma bai va Size/gia.`);
    }
    if (captionText) {
      const textbox = dialog.locator('[role="textbox"]').first();
      await textbox.click();
      const lines = captionText.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].length > 0) {
          await page.keyboard.insertText(lines[i]);
        }
        if (i < lines.length - 1) {
          await page.keyboard.press('Enter');
        }
      }
      await humanDelay(900);
    }

    // 3. Gan Cong dong / Chu de neu threadsCommunity khac rong
    const threadsCommunity = String((config && config.threadsCommunity) || '').trim();
    if (threadsCommunity) {
      await attachThreadsCommunity(page, dialog, threadsCommunity);
    }

    // 4. Upload toan bo 4-6 anh hop le cua bai
    await uploadMochiImagesToThreads(dialog, post.images || []);

    // 5. Mo popup lich native Threads, chuyen thang/nam & chon dung ngay/gio
    await fillThreadsSchedulePopup(page, dialog, post.scheduledAt);

    // 6. Bam nut xac nhan Len lich & kiem tra popup cham tran 25 bai hen gio
    const submitBtn = dialog.getByRole('button', { name: /^(Lên lịch|Schedule)$/i }).last();
    await submitBtn.waitFor({ state: 'visible', timeout: 8000 });
    await submitBtn.click();

    const submitDeadline = Date.now() + 60000;
    let dialogClosed = false;
    while (Date.now() < submitDeadline) {
      if (!(await dialog.isVisible().catch(() => false))) {
        dialogClosed = true;
        break;
      }
      const limitCheck = await detectThreadsScheduleLimitPopup(page);
      if (limitCheck.limitReached) {
        const limitErr = new Error(
          'THREADS_SCHEDULE_LIMIT_REACHED: Đã chạm trần 25 bài hẹn giờ tối đa của Threads — hủy bớt hoặc chờ bài cũ đăng rồi chạy tiếp.'
        );
        limitErr.code = 'THREADS_SCHEDULE_LIMIT_REACHED';
        throw limitErr;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!dialogClosed) {
      throw new Error('THREADS_SUBMIT_TIMEOUT: Khung soan bài không đóng sau khi bấm nút Lên lịch.');
    }

    return { ok: true, truncated };
  } catch (err) {
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        const shot = path.join(LOGS_DIR, `mochi-threads-error-${post.id}-${Date.now()}.png`);
        await page.screenshot({ path: shot, fullPage: true });
        err._screenshotPath = shot;
      } catch (_) {}
    }
    throw err;
  } finally {
    if (page && !page.isClosed()) {
      await page.close().catch(() => {});
    }
  }
}

async function validateMochiThreadsBatchBeforeRun() {
  if (threadsBatchRunning) {
    throw new Error('Đang chạy lên lịch hàng loạt Threads Mochi. Vui lòng đợi xong hoặc bấm Dừng.');
  }
  if (threadsLoginContext || threadsLoginOpening) {
    throw new Error('Cửa sổ "Đăng nhập Threads Mochi" đang mở. Hãy đóng lại trước khi chạy lên lịch Threads.');
  }
  // Khoa tranh mo nhieu trinh duyet Playwright cung luc ngon RAM Windows
  const scanSt = getMochiScanStatus();
  const schedSt = getMochiScheduleStatus();
  const workerSt = getMochiWorkerStatus();
  if ((scanSt && scanSt.running) || (schedSt && schedSt.running) || (workerSt && workerSt.running)) {
    throw new Error('Mochi-Auto đang chạy tác vụ Chrome khác (Quét 1688 / Lên lịch FB). Hãy đợi xong để tránh quá tải RAM Windows rồi chạy Threads.');
  }

  const config = await loadMochiConfig();
  const posts = await readMochiPosts();
  const eligible = getEligibleMochiThreadsPosts(posts, Date.now(), THREADS_MIN_LEAD_MINUTES);
  if (!eligible.length) {
    throw new Error('Không có bài nào đủ điều kiện lên lịch Threads (cần có lịch hẹn tương lai >= 15 phút và chưa lên lịch Threads).');
  }
  return { config, eligible };
}

async function runMochiThreadsScheduleBatch() {
  const { config, eligible } = await validateMochiThreadsBatchBeforeRun();

  threadsBatchRunning = true;
  threadsStopRequested = false;
  threadsState.running = true;
  threadsState.startedAt = new Date().toISOString();
  threadsState.finishedAt = null;
  threadsState.totalCount = eligible.length;
  threadsState.processedCount = 0;
  threadsState.succeededCount = 0;
  threadsState.failedCount = 0;
  threadsState.currentPostId = null;
  threadsState.currentPostCode = '';
  threadsState.lastError = null;
  threadsState.message = `Đang mở Chrome profile Threads Mochi cho ${eligible.length} bài...`;

  let ctx = null;
  try {
    ctx = await launchMochiThreadsContext({ loginOnly: false });
    activeThreadsContext = ctx;
    if (config.autoMinimizeBrowser) {
      const firstPage = ctx.pages()[0] || (await ctx.newPage());
      await minimizeBrowserWindow(ctx, firstPage, { loginOnly: false }).catch(() => {});
    }

    const breaker = createBatchCircuitBreaker(MAX_CONSECUTIVE_FAILURES);
    let stoppedByBreaker = false;
    let stoppedByLimit = false;

    for (let i = 0; i < eligible.length; i++) {
      if (threadsStopRequested) break;
      const post = eligible[i];
      threadsState.currentPostId = post.id;
      threadsState.currentPostCode = post.postCode || post.id;
      threadsState.message = `Đang lên lịch Threads bài ${i + 1}/${eligible.length} (${post.postCode || post.id})...`;

      try {
        await scheduleSingleMochiPostOnThreads(ctx, post, config);
        await updateMochiPostThreadsStatus(post.id, {
          status: 'SCHEDULED',
          scheduledAt: post.scheduledAt,
          postedAt: null,
          errorMessage: ''
        });
        threadsState.succeededCount += 1;
        breaker.onSuccess();
        console.log(`[mochi:threads] Da len lich thanh cong ${post.postCode || post.id} luc ${post.scheduledAt}`);
      } catch (err) {
        const msg = String((err && err.message) || err || 'Lỗi không xác định').slice(0, 240);
        const errCode = (err && err.code) || (/THREADS_SCHEDULE_LIMIT_REACHED/i.test(msg) ? 'THREADS_SCHEDULE_LIMIT_REACHED' : '');
        await updateMochiPostThreadsStatus(post.id, {
          status: 'FAILED',
          scheduledAt: post.scheduledAt || null,
          errorMessage: msg
        }).catch(() => {});
        threadsState.failedCount += 1;
        threadsState.lastError = msg;
        console.error(`[mochi:threads] Loi len lich bai ${post.postCode || post.id}:`, msg);

        if (errCode === 'MOCHI_THREADS_NOT_LOGGED_IN') {
          threadsState.message = msg;
          break;
        }

        const decision = breaker.onFailure(errCode);
        if (decision.shouldStop && decision.reason === 'LIMIT_REACHED') {
          stoppedByLimit = true;
          threadsState.message = `Đã dừng ngay: chạm trần 25 bài hẹn giờ tối đa của Threads (đã xong ${threadsState.succeededCount}/${threadsState.totalCount}, lỗi ${threadsState.failedCount}).`;
          console.warn('[mochi:threads]', threadsState.message);
          break;
        }
        if (decision.shouldStop && decision.reason === 'CIRCUIT_BREAKER') {
          stoppedByBreaker = true;
          threadsState.message = `Đã tự dừng sau ${MAX_CONSECUTIVE_FAILURES} bài lỗi liên tiếp (đã xong ${threadsState.succeededCount}/${threadsState.totalCount}, lỗi ${threadsState.failedCount}). Vui lòng kiểm tra bài lỗi gần nhất.`;
          console.warn('[mochi:threads]', threadsState.message);
          break;
        }
      } finally {
        threadsState.processedCount += 1;
      }

      if (i < eligible.length - 1 && !threadsStopRequested) {
        await humanDelay(3000);
      }
    }

    threadsState.finishedAt = new Date().toISOString();
    if (stoppedByLimit || stoppedByBreaker) {
      // Giu nguyen thong bao tu dung da ghi o tren
    } else if (threadsStopRequested) {
      threadsState.message = `Đã dừng lên lịch Threads: xong ${threadsState.succeededCount}/${threadsState.totalCount} bài (lỗi: ${threadsState.failedCount}).`;
    } else if (!threadsState.lastError || threadsState.processedCount === threadsState.totalCount) {
      threadsState.message = `Hoàn tất lên lịch Threads: thành công ${threadsState.succeededCount}/${threadsState.totalCount} bài (lỗi: ${threadsState.failedCount}).`;
    }
  } catch (err) {
    const msg = String((err && err.message) || err || 'Lỗi lên lịch Threads').slice(0, 240);
    threadsState.lastError = msg;
    threadsState.finishedAt = new Date().toISOString();
    threadsState.message = `Lỗi phiên Threads: ${msg}`;
    console.error('[mochi:threads] Loi phien:', msg);
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
    activeThreadsContext = null;
    threadsBatchRunning = false;
    threadsState.running = false;
    threadsState.currentPostId = null;
    threadsState.currentPostCode = '';
  }

  return getMochiThreadsStatus();
}

async function startMochiThreadsScheduleBatchInBackground() {
  await validateMochiThreadsBatchBeforeRun();
  runMochiThreadsScheduleBatch().catch((err) => {
    console.error('[mochi:threads] Loi nen:', err && err.message ? err.message : err);
    threadsState.lastError = err && err.message ? err.message : String(err);
    threadsState.message = `Lỗi lên lịch Threads: ${threadsState.lastError}`;
  });
  return {
    ok: true,
    started: true,
    threadsSchedule: getMochiThreadsStatus(),
    message: 'Đã bắt đầu lên lịch hàng loạt lên Threads Mochi.'
  };
}

module.exports = {
  MOCHI_THREADS_PROFILE_DIR,
  prepareThreadsCaption,
  parseThreadsCalendarHeader,
  computeCalendarMonthSteps,
  selectThreadsCalendarDayCell,
  executeThreadsScheduleSequence,
  matchThreadsScheduleBanner,
  fillThreadsSchedulePopup,
  MAX_CONSECUTIVE_FAILURES,
  createBatchCircuitBreaker,
  getMochiThreadsStatus,
  stopMochiThreadsScheduleBatch,
  openMochiThreadsLoginBrowser,
  validateMochiThreadsBatchBeforeRun,
  runMochiThreadsScheduleBatch,
  startMochiThreadsScheduleBatchInBackground
};
