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

async function fillThreadsSchedulePopup(page, dialog, scheduledAtIso) {
  const schedMs = new Date(scheduledAtIso).getTime();
  if (!Number.isFinite(schedMs)) {
    throw new Error(`THREADS_INVALID_SCHEDULE_TIME: Thời gian hẹn đăng không hợp lệ (${scheduledAtIso}).`);
  }
  const vnDate = new Date(schedMs + 7 * 60 * 60 * 1000);
  const targetYear = vnDate.getUTCFullYear();
  const targetMonth = vnDate.getUTCMonth() + 1; // 1..12
  const targetDay = String(vnDate.getUTCDate());
  const targetHour = String(vnDate.getUTCHours()).padStart(2, '0');
  const targetMinute = String(vnDate.getUTCMinutes()).padStart(2, '0');
  const expectedTimeStr = `${targetHour}:${targetMinute}`;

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

  // Chuyen thang/nam tren popup lich Threads (xu ly 12/2026 -> 01/2027, toi da 12 buoc chong lap vo han)
  const scheduleContainer = doneBtn.locator('xpath=ancestor::div[3]');
  for (let step = 0; step < MAX_CALENDAR_MONTH_STEPS; step++) {
    const headerText = await scheduleContainer
      .evaluate((el) => String(el.innerText || ''))
      .catch(() => '');
    const curHeader = parseThreadsCalendarHeader(headerText);
    if (!curHeader) break;

    const diff = computeCalendarMonthSteps(curHeader.year, curHeader.month, targetYear, targetMonth);
    if (diff === null || diff === 0) break;

    const navRegex = diff > 0 ? /Tháng sau|Tiếp|Next/i : /Tháng trước|Trước|Prev|Previous/i;
    let navBtn = scheduleContainer.getByRole('button', { name: navRegex }).first();
    let clicked = false;
    if ((await navBtn.count().catch(() => 0)) > 0 && (await navBtn.isVisible().catch(() => false))) {
      await navBtn.click();
      clicked = true;
    } else {
      // Fallback: tim 2 nut icon mui ten nam tren header lich (truoc/sau)
      const arrowBtns = scheduleContainer.locator('[role="button"], button').filter({ has: page.locator('svg') });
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

  // Xac minh lai thang/nam sau khi chuyen (neu doc duoc header)
  const finalHeaderText = await scheduleContainer.evaluate((el) => String(el.innerText || '')).catch(() => '');
  const finalHeader = parseThreadsCalendarHeader(finalHeaderText);
  if (finalHeader && (finalHeader.year !== targetYear || finalHeader.month !== targetMonth)) {
    throw new Error(
      `THREADS_CALENDAR_MONTH_MISMATCH: Lịch đang ở ${finalHeader.month}/${finalHeader.year}, kỳ vọng ${targetMonth}/${targetYear}.`
    );
  }

  // Chon ngay tren lich
  const dayCell = scheduleContainer.getByText(targetDay, { exact: true }).first();
  if (!(await dayCell.isVisible().catch(() => false))) {
    throw new Error(`THREADS_CALENDAR_DAY_MISSING: Không tìm thấy ngày ${targetDay}/${targetMonth}/${targetYear} trên popup lịch Threads.`);
  }
  await dayCell.click({ force: true });
  await humanDelay(400);

  // Dien Gio (00-23) va Phut (00-59)
  const selectAllKey = process.platform === 'darwin' ? 'Meta+A' : 'Control+A';
  await hourInput.click();
  await page.keyboard.press(selectAllKey);
  await page.keyboard.type(targetHour, { delay: 30 });
  await humanDelay(250);

  await minInput.click();
  await page.keyboard.press(selectAllKey);
  await page.keyboard.type(targetMinute, { delay: 30 });
  await humanDelay(300);

  await doneBtn.click();
  await doneBtn.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {});
  await humanDelay(600);

  // Xac minh banner thoi gian hen dang
  const bannerText = await dialog
    .getByText(/Đăng vào|Scheduled for|Posting on/i)
    .first()
    .innerText()
    .catch(() => '');
  if (!bannerText.includes(expectedTimeStr)) {
    throw new Error(
      `THREADS_SCHEDULE_BANNER_MISMATCH: Kỳ vọng "${expectedTimeStr}" nhưng banner đang hiển thị "${bannerText}".`
    );
  }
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

    // 6. Bam nut xac nhan Len lich
    const submitBtn = dialog.getByRole('button', { name: /^(Lên lịch|Schedule)$/i }).last();
    await submitBtn.waitFor({ state: 'visible', timeout: 8000 });
    await submitBtn.click();
    await dialog.waitFor({ state: 'hidden', timeout: 60000 }).catch(() => {
      throw new Error('THREADS_SUBMIT_TIMEOUT: Khung soan bài không đóng sau khi bấm nút Lên lịch.');
    });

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
        console.log(`[mochi:threads] Da len lich thanh cong ${post.postCode || post.id} luc ${post.scheduledAt}`);
      } catch (err) {
        const msg = String((err && err.message) || err || 'Lỗi không xác định').slice(0, 240);
        await updateMochiPostThreadsStatus(post.id, {
          status: 'FAILED',
          scheduledAt: post.scheduledAt || null,
          errorMessage: msg
        }).catch(() => {});
        threadsState.failedCount += 1;
        threadsState.lastError = msg;
        console.error(`[mochi:threads] Loi len lich bai ${post.postCode || post.id}:`, msg);

        if (err && err.code === 'MOCHI_THREADS_NOT_LOGGED_IN') {
          threadsState.message = msg;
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
    if (threadsStopRequested) {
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
  getMochiThreadsStatus,
  stopMochiThreadsScheduleBatch,
  openMochiThreadsLoginBrowser,
  validateMochiThreadsBatchBeforeRun,
  runMochiThreadsScheduleBatch,
  startMochiThreadsScheduleBatchInBackground
};
