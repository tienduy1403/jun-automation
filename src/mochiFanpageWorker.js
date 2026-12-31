const fsSync = require('fs');
const fs = require('fs/promises');
const path = require('path');
const { chromium } = require('playwright');
const { getAutoMinimizeArgs, minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  ROOT_DIR,
  loadMochiConfig,
  readMochiPosts,
  extractFbPageId,
  updateMochiPostFanpageStatus,
  getEligibleMochiFanpagePosts,
  toVietnamIsoString
} = require('./mochiManager');
const {
  getMochiWorkerStatus,
  getMochiScanStatus,
  getMochiScheduleStatus,
  isChromeProfileLockedByProcess,
  cleanupOrphanProfileLocks,
  isChromeChannelMissingError
} = require('./mochiWorker');

const MOCHI_PROFILE_FB_DIR = path.join(ROOT_DIR, 'profiles', 'mochi-auto', 'chrome_profile_fb');
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const FANPAGE_MIN_LEAD_MINUTES = 20;
const MAX_CONSECUTIVE_FAILURES = 3;
const FANPAGE_ORDER_LINE = 'Order 7-10 ngày';

let fanpageBatchRunning = false;
let fanpageStopRequested = false;
let activeFanpageContext = null;

const fanpageState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  totalCount: 0,
  processedCount: 0,
  succeededCount: 0,
  failedCount: 0,
  currentPostId: null,
  currentPostCode: '',
  message: 'Sẵn sàng lên lịch Fanpage',
  lastError: null
};

function getMochiFanpageStatus() {
  return { ...fanpageState };
}

function stopMochiFanpageScheduleBatch() {
  if (!fanpageBatchRunning) {
    return { ok: true, running: false, message: 'Không có phiên lên lịch Fanpage nào đang chạy.' };
  }
  fanpageStopRequested = true;
  fanpageState.message = 'Đang dừng lên lịch Fanpage sau khi hoàn tất bài hiện tại...';
  return { ok: true, running: true, message: fanpageState.message };
}

function createBatchCircuitBreaker(maxConsecutive = MAX_CONSECUTIVE_FAILURES) {
  const limit = Number.isFinite(Number(maxConsecutive)) && Number(maxConsecutive) >= 1
    ? Math.floor(Number(maxConsecutive))
    : MAX_CONSECUTIVE_FAILURES;
  let consecutiveFailures = 0;
  return {
    recordSuccess() {
      consecutiveFailures = 0;
      return { consecutiveFailures, tripped: false, limit };
    },
    recordFailure() {
      consecutiveFailures += 1;
      return { consecutiveFailures, tripped: consecutiveFailures >= limit, limit };
    },
    getCount() {
      return consecutiveFailures;
    },
    getLimit() {
      return limit;
    }
  };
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
 * Chuan hoa caption cho Fanpage Facebook:
 * - Giu nguyen ma bai (M+DDMMYY.NN), noi dung chinh (Dong 2), dong Size.
 * - Bo hoan toan moi dong / doan bao gia (#...k, tach mon, Fullset, COST, Gia:...).
 * - Thay bang dung 1 dong: "Order 7-10 ngày" (khong trung lap, xoa dong trong thua).
 * - Ham thuan (pure function), KHONG ghi de finalCaption goc.
 */
function formatFanpageCaption(rawCaption) {
  const normalized = String(rawCaption || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!normalized) return FANPAGE_ORDER_LINE;

  const isPriceLine = (line) => {
    const t = String(line || '').trim();
    if (!t) return false;
    // Dong tach mon co tu 2 moc gia tro len (VD: "Áo ghi-le #229k · Áo trong #149k · Chân váy #199k")
    const hashPrices = t.match(/#\s*\d+(?:[.,]\d+)?\s*k\b/gi) || [];
    if (hashPrices.length >= 2) return true;
    // Dong tach mon / Fullset / COST / Gia ban
    if (/^(?:full\s*set|set|giá|gia|cost|tách\s*món|tach\s*mon|lẻ|le)\b/i.test(t) &&
        /(?:#?\d+(?:[.,]\d+)?\s*k\b|\d{2,3}[.,]\d{3}\s*(?:đ|d|vnđ|vnd)?|ndt|¥)/i.test(t)) {
      return true;
    }
    // Dong chua nhieu moc gia kieu "Áo 199k · Quần 159k" hoac "199k / 159k"
    const kPrices = t.match(/(?:^|[\s·|•/\-#])\d{2,4}\s*k\b/gi) || [];
    if (kPrices.length >= 2) return true;
    // Dong chi toan gia (VD: "#219k", "159k", "159.000đ", "159,000 vnđ")
    if (/^(?:chỉ\s*|full\s*set\s*)?(?:#?\s*\d+(?:[.,]\d+)?\s*k|\d{2,3}(?:[.,]\d{3})+\s*(?:đ|d|vnđ|vnd)?)[\s!.💰🔥✨]*$/i.test(t)) {
      return true;
    }
    return false;
  };

  const isOrderLine = (line) => /^order\s*7\s*[-–]\s*10\s*ngày\.?$/i.test(String(line || '').trim());

  const stripInlinePriceFragment = (line) => {
    let s = String(line || '').trim();
    // Loai bo doan gia dinh kem cuoi dong nhu " - #159k", " (#159k)", " | Fullset #299k", " #159k"
    s = s.replace(/(?:\s*[\-|·•]\s*)?(?:full\s*set\s*)?#\s*\d+(?:[.,]\d+)?\s*k\b/gi, '');
    s = s.replace(/\(\s*(?:full\s*set\s*)?#?\s*\d+(?:[.,]\d+)?\s*k\s*\)/gi, '');
    s = s.replace(/[\s\-|·•]+$/g, '').trim();
    return s;
  };

  const keptLines = [];
  for (const rawLine of normalized.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (isOrderLine(trimmed)) continue;
    if (isPriceLine(trimmed)) continue;
    const cleaned = stripInlinePriceFragment(trimmed);
    if (!cleaned || isPriceLine(cleaned) || isOrderLine(cleaned)) continue;
    keptLines.push(cleaned);
  }

  keptLines.push(FANPAGE_ORDER_LINE);
  return keptLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function buildFanpageComposerUrl(config = {}) {
  const rawUrl = String(config.fbPageUrl || '').trim();
  const pageId = extractFbPageId(config.fbPageId || rawUrl);
  if (pageId) {
    return `https://business.facebook.com/latest/composer?asset_id=${pageId}`;
  }
  if (/^https?:\/\/business\.facebook\.com\/latest\/composer/i.test(rawUrl)) {
    return rawUrl;
  }
  throw new Error('Chưa cấu hình Fanpage Facebook (Page ID / link Meta Business Suite) ở Mục 1.');
}

function getVietnamDateParts(isoString) {
  const d = new Date(isoString);
  if (!Number.isFinite(d.getTime())) {
    throw new Error(`Thời gian scheduledAt không hợp lệ: ${isoString}`);
  }
  const vnMs = d.getTime() + 7 * 60 * 60 * 1000;
  const vn = new Date(vnMs);
  const year = vn.getUTCFullYear();
  const month = vn.getUTCMonth() + 1;
  const day = vn.getUTCDate();
  const hour = vn.getUTCHours();
  const minute = vn.getUTCMinutes();
  const pad2 = (n) => String(n).padStart(2, '0');
  return {
    year,
    month,
    day,
    hour,
    minute,
    ddmmyyyy: `${pad2(day)}/${pad2(month)}/${year}`,
    hh: pad2(hour),
    mm: pad2(minute)
  };
}

function matchesExpectedDateValue(actualVal, parts) {
  const s = String(actualVal || '').trim();
  if (!s) return false;
  const { day, month, year, ddmmyyyy } = parts;
  if (s.includes(ddmmyyyy)) return true;
  if (new RegExp(`\\b0?${day}\\s+tháng\\s+0?${month},?\\s+${year}\\b`, 'i').test(s)) return true;
  if (new RegExp(`\\b0?${day}[/.-]0?${month}[/.-]${year}\\b`).test(s)) return true;
  const monthNamesEn = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const mEn = monthNamesEn[month - 1];
  if (mEn && new RegExp(`\\b${mEn}[a-z]*\\s+0?${day},?\\s+${year}\\b`, 'i').test(s)) return true;
  if (mEn && new RegExp(`\\b0?${day}\\s+${mEn}[a-z]*,?\\s+${year}\\b`, 'i').test(s)) return true;
  return false;
}

async function saveDebugScreenshot(page, tag) {
  try {
    await fs.mkdir(LOGS_DIR, { recursive: true });
    const file = path.join(LOGS_DIR, `mochi-fanpage-${tag}-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return '';
  }
}

async function launchFanpageChromeContext(autoMinimize = false) {
  await fs.mkdir(MOCHI_PROFILE_FB_DIR, { recursive: true });

  const lockCheck = isChromeProfileLockedByProcess(MOCHI_PROFILE_FB_DIR);
  if (lockCheck && lockCheck.locked) {
    throw new Error(`Profile Chrome Facebook đang được mở bởi tiến trình khác (PID: ${(lockCheck.pids || []).join(', ')}). Vui lòng đóng cửa sổ Chrome Facebook Mochi trước khi chạy.`);
  }
  await cleanupOrphanProfileLocks(MOCHI_PROFILE_FB_DIR);

  const minArgs = autoMinimize ? getAutoMinimizeArgs() : [];
  const launchOpts = {
    channel: 'chrome',
    headless: false,
    viewport: { width: 1366, height: 900 },
    args: ['--disable-blink-features=AutomationControlled', ...minArgs]
  };

  let context;
  try {
    context = await chromium.launchPersistentContext(MOCHI_PROFILE_FB_DIR, launchOpts);
  } catch (err) {
    if (isChromeChannelMissingError(err)) {
      const fallbackOpts = { ...launchOpts };
      delete fallbackOpts.channel;
      context = await chromium.launchPersistentContext(MOCHI_PROFILE_FB_DIR, fallbackOpts);
    } else {
      throw err;
    }
  }

  if (autoMinimize) {
    await minimizeBrowserWindow(context).catch(() => {});
  }
  return context;
}

function isMbsAuthRedirect(url) {
  const u = String(url || '').toLowerCase();
  return u.includes('/login') || u.includes('loginpage') || u.includes('checkpoint') || u.includes('two_step_verification');
}

async function uploadImagesToMbs(page, imagePaths) {
  const validFiles = (Array.isArray(imagePaths) ? imagePaths : [])
    .filter((p) => p && fsSync.existsSync(p))
    .slice(0, 6);
  if (!validFiles.length) {
    throw new Error('FANPAGE_NO_IMAGES: Bài viết không có ảnh hợp lệ trên ổ đĩa.');
  }

  // Uu tien bat filechooser khi bam nut "Thêm ảnh/video" (hoac menu "Tải lên từ máy tính")
  const addMediaBtn = page.locator('[role="button"]').filter({
    hasText: /Thêm ảnh\/video|Add photo\/video|Thêm ảnh|Add photo/i
  }).first();
  await addMediaBtn.waitFor({ state: 'visible', timeout: 20000 });
  await addMediaBtn.scrollIntoViewIfNeeded();
  await humanDelay(600);

  let uploaded = false;
  try {
    const [fc] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 4500 }),
      addMediaBtn.click({ timeout: 5000 })
    ]);
    await fc.setFiles(validFiles);
    uploaded = true;
  } catch {
    // Co the mo dropdown menu ("Tải lên từ máy tính") hoac hien input[type="file"]
    const uploadMenuItem = page.locator('[role="menuitem"], [role="button"], span, div').filter({
      hasText: /^Tải lên từ máy tính$|^Upload from desktop$|^Tải ảnh lên$/i
    }).first();
    if (await uploadMenuItem.count()) {
      try {
        const [fc2] = await Promise.all([
          page.waitForEvent('filechooser', { timeout: 5000 }),
          uploadMenuItem.click({ timeout: 5000 })
        ]);
        await fc2.setFiles(validFiles);
        uploaded = true;
      } catch {}
    }
    if (!uploaded) {
      const fileInput = page.locator('input[type="file"][accept*="image"], input[type="file"]').first();
      if (await fileInput.count()) {
        await fileInput.setInputFiles(validFiles);
        uploaded = true;
      }
    }
  }

  if (!uploaded) {
    throw new Error('FANPAGE_UPLOAD_FAILED: Không mở được hộp thoại tải ảnh trên Meta Business Suite.');
  }

  // Cho anh upload va hien preview (toi da 25s)
  await humanDelay(3500);
  const startWait = Date.now();
  while (Date.now() - startWait < 25000) {
    const busy = await page.evaluate(() => {
      const text = document.body ? document.body.innerText : '';
      return /Đang tải lên|Uploading|Đang xử lý/i.test(text);
    }).catch(() => false);
    if (!busy) break;
    await page.waitForTimeout(1000);
  }
  await humanDelay(1500);
}

async function fillCaptionInMbs(page, captionText) {
  const textbox = page.locator(
    'div[role="combobox"][aria-label*="thêm văn bản"], div[role="combobox"][aria-label*="add text" i], div[role="textbox"][contenteditable="true"]'
  ).first();
  await textbox.waitFor({ state: 'visible', timeout: 20000 });
  await textbox.scrollIntoViewIfNeeded();
  await textbox.click({ timeout: 5000 });
  await humanDelay(400);
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.insertText(captionText);
  await humanDelay(700);
}

async function setScheduleInMbs(page, scheduledAtIso) {
  const parts = getVietnamDateParts(scheduledAtIso);

  const schedSwitch = page.locator(
    'input[role="switch"][aria-label*="Đặt ngày"], input[role="switch"][aria-label*="Set date" i]'
  ).first();
  await schedSwitch.waitFor({ state: 'visible', timeout: 15000 });
  await schedSwitch.scrollIntoViewIfNeeded();
  await humanDelay(400);

  const checkedBefore = await schedSwitch.getAttribute('aria-checked');
  if (checkedBefore !== 'true') {
    await schedSwitch.click({ force: true });
    await humanDelay(1200);
  }
  const checkedAfter = await schedSwitch.getAttribute('aria-checked');
  if (checkedAfter !== 'true') {
    throw new Error('FANPAGE_SCHEDULE_TOGGLE_FAILED: Không bật được công tắc "Đặt ngày và giờ".');
  }

  // 1. Dien ngay (dd/mm/yyyy)
  const dateInput = page.locator('input[placeholder*="dd/mm/yyyy" i], input[placeholder*="mm/dd/yyyy" i]').first();
  await dateInput.waitFor({ state: 'visible', timeout: 10000 });
  await dateInput.scrollIntoViewIfNeeded();
  await dateInput.click({ clickCount: 3 });
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await page.keyboard.type(parts.ddmmyyyy, { delay: 35 });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await humanDelay(800);

  const actualDateVal = await dateInput.inputValue().catch(() => '');
  if (!matchesExpectedDateValue(actualDateVal, parts)) {
    // Thu lai 1 lan bang fill + Enter
    await dateInput.fill(parts.ddmmyyyy);
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await humanDelay(800);
    const retryDateVal = await dateInput.inputValue().catch(() => '');
    if (!matchesExpectedDateValue(retryDateVal, parts)) {
      throw new Error(`FANPAGE_DATE_MISMATCH: Kỳ vọng ngày ${parts.ddmmyyyy} nhưng ô ngày đang là "${retryDateVal}".`);
    }
  }

  // 2. Dien gio (spinbutton 24h)
  const hourInput = page.locator('input[role="spinbutton"][aria-label="giờ"], input[role="spinbutton"][aria-label*="hour" i]').first();
  await hourInput.waitFor({ state: 'visible', timeout: 10000 });
  await hourInput.click();
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.type(parts.hh, { delay: 40 });
  await humanDelay(400);

  const actualHour = Number(await hourInput.getAttribute('aria-valuenow'));
  if (!Number.isFinite(actualHour) || actualHour !== parts.hour) {
    throw new Error(`FANPAGE_HOUR_MISMATCH: Kỳ vọng giờ ${parts.hh} nhưng ô giờ đang là "${actualHour}".`);
  }

  // 3. Dien phut (spinbutton)
  const minuteInput = page.locator('input[role="spinbutton"][aria-label="phút"], input[role="spinbutton"][aria-label*="minute" i]').first();
  await minuteInput.waitFor({ state: 'visible', timeout: 10000 });
  await minuteInput.click();
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.type(parts.mm, { delay: 40 });
  await page.keyboard.press('Tab');
  await humanDelay(600);

  const actualMinute = Number(await minuteInput.getAttribute('aria-valuenow'));
  if (!Number.isFinite(actualMinute) || actualMinute !== parts.minute) {
    throw new Error(`FANPAGE_MINUTE_MISMATCH: Kỳ vọng phút ${parts.mm} nhưng ô phút đang là "${actualMinute}".`);
  }

  return parts;
}

const MBS_SCHEDULE_SUCCESS_REGEX = /Đã lên lịch đăng bài viết|Đã lên lịch bài viết|Bài viết của bạn đã được lên lịch|Your post is scheduled|Post scheduled|Your post has been scheduled/i;
const MBS_PAID_ACTION_DENY_REGEX = /Quảng bá|Boost|Quảng cáo ngay|Tạo quảng cáo|Promote/i;
const MBS_SAFE_DISMISS_LABELS = [
  'Để sau',
  'Lúc khác',
  'Không phải bây giờ',
  'Bỏ qua',
  'Đóng',
  'Xong',
  'Not now',
  'Maybe later',
  'Skip',
  'Close',
  'Done'
];

function isSafeDismissButtonCandidate(text = '', ariaLabel = '') {
  const combined = `${text} ${ariaLabel}`.trim();
  if (!combined) return false;
  if (MBS_PAID_ACTION_DENY_REGEX.test(combined)) return false;
  const normText = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
  const normAria = String(ariaLabel || '').trim().replace(/\s+/g, ' ').toLowerCase();
  for (const label of MBS_SAFE_DISMISS_LABELS) {
    const target = label.toLowerCase();
    if (normText === target || normAria === target) return true;
  }
  return false;
}

async function dismissPostSchedulePopups(page) {
  let dismissedCount = 0;
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.waitForTimeout(700);
    let clicked = false;

    try {
      // 1. Uu tien tim nut an toan ben trong [role="dialog"] dang hien thi
      const dialogButtons = page.locator('[role="dialog"] [role="button"], [role="dialog"] button');
      const dCount = await dialogButtons.count().catch(() => 0);
      for (let i = 0; i < dCount; i++) {
        const btn = dialogButtons.nth(i);
        const vis = await btn.isVisible().catch(() => false);
        if (!vis) continue;
        const txt = (await btn.innerText().catch(() => '')).trim();
        const aria = (await btn.getAttribute('aria-label').catch(() => '')) || '';
        if (isSafeDismissButtonCandidate(txt, aria)) {
          await btn.click({ timeout: 3000 });
          dismissedCount += 1;
          clicked = true;
          console.log(`[mochi:fanpage] Da dong popup hau ky (dialog): "${txt || aria}"`);
          break;
        }
      }

      // 2. Fallback: tim nut dong dau X theo aria-label trong [role="dialog"]
      if (!clicked) {
        const closeIcon = page.locator('[role="dialog"] [aria-label="Đóng"], [role="dialog"] [aria-label="Close"]').first();
        if (await closeIcon.count().catch(() => 0)) {
          const vis = await closeIcon.isVisible().catch(() => false);
          const txt = (await closeIcon.innerText().catch(() => '')).trim();
          const aria = (await closeIcon.getAttribute('aria-label').catch(() => '')) || '';
          if (vis && !MBS_PAID_ACTION_DENY_REGEX.test(`${txt} ${aria}`)) {
            await closeIcon.click({ timeout: 3000 });
            dismissedCount += 1;
            clicked = true;
            console.log(`[mochi:fanpage] Da dong popup hau ky (icon X): "${aria}"`);
          }
        }
      }

      // 3. Fallback cuoi: tim nut nhan an toan ("Để sau", "Lúc khác", "Không phải bây giờ", "Not now", "Maybe later") tren trang
      if (!clicked) {
        const safePopupBtn = page.locator('[role="button"], button').filter({
          hasText: /^(?:Để sau|Lúc khác|Không phải bây giờ|Bỏ qua|Not now|Maybe later|Skip)$/i
        }).first();
        if (await safePopupBtn.count().catch(() => 0)) {
          const vis = await safePopupBtn.isVisible().catch(() => false);
          const txt = (await safePopupBtn.innerText().catch(() => '')).trim();
          const aria = (await safePopupBtn.getAttribute('aria-label').catch(() => '')) || '';
          if (vis && isSafeDismissButtonCandidate(txt, aria)) {
            await safePopupBtn.click({ timeout: 3000 });
            dismissedCount += 1;
            clicked = true;
            console.log(`[mochi:fanpage] Da dong popup hau ky (page): "${txt}"`);
          }
        }
      }
    } catch (warnErr) {
      console.warn(`[mochi:fanpage] Canh bao khi dong popup hau ky (bo qua, khong fail bai): ${warnErr && warnErr.message ? warnErr.message : warnErr}`);
      break;
    }

    if (!clicked) break;
  }
  return dismissedCount;
}

async function submitMbsSchedule(page) {
  const submitBtn = page.locator('[role="button"], button').filter({
    hasText: /^Lên lịch$|^Schedule$/i
  }).last();
  await submitBtn.waitFor({ state: 'visible', timeout: 15000 });
  await submitBtn.scrollIntoViewIfNeeded();

  // Cho nut het aria-disabled="true" (toi da 20s)
  const waitStart = Date.now();
  while (Date.now() - waitStart < 20000) {
    const dis = await submitBtn.getAttribute('aria-disabled');
    if (dis !== 'true') break;
    await page.waitForTimeout(800);
  }
  const finalDis = await submitBtn.getAttribute('aria-disabled');
  if (finalDis === 'true') {
    throw new Error('FANPAGE_SUBMIT_DISABLED: Nút "Lên lịch" vẫn bị khóa (kiểm tra ảnh/caption/giờ hẹn phải cách hiện tại >= 20 phút).');
  }

  const urlBefore = page.url();
  await submitBtn.click({ timeout: 8000 });

  // Buoc 1: Xac nhan len lich thanh cong (tach rieng khoi viec dong popup)
  const confirmStart = Date.now();
  let confirmedBy = '';
  while (Date.now() - confirmStart < 25000) {
    await page.waitForTimeout(1000);
    const curUrl = page.url();
    if (curUrl !== urlBefore && !curUrl.includes('/composer')) {
      confirmedBy = 'url_redirect';
      break;
    }
    const toastOrError = await page.evaluate(() => {
      const txt = document.body ? document.body.innerText : '';
      if (/Đã lên lịch đăng bài viết|Đã lên lịch bài viết|Bài viết của bạn đã được lên lịch|Your post is scheduled|Post scheduled|Your post has been scheduled/i.test(txt)) {
        return { ok: true, signal: 'text_confirmed' };
      }
      const errMatch = txt.match(/(?:Không thể lên lịch|Vui lòng chọn thời gian|must be at least \d+ minutes|cannot schedule)[^\n]{0,120}/i);
      if (errMatch) return { err: errMatch[0] };
      return null;
    }).catch(() => null);
    if (toastOrError && toastOrError.ok) {
      confirmedBy = toastOrError.signal || 'text_confirmed';
      break;
    }
    if (toastOrError && toastOrError.err) {
      throw new Error(`FANPAGE_MBS_REJECTED: ${toastOrError.err}`);
    }
  }

  if (!confirmedBy) {
    throw new Error('FANPAGE_CONFIRM_TIMEOUT: Đã bấm Lên lịch nhưng không thấy xác nhận hoàn tất trong 25s.');
  }

  return { confirmed: true, confirmedBy };
}

async function scheduleSingleFanpagePost(page, post, composerUrl) {
  const fpCaption = formatFanpageCaption(post.finalCaption);

  await page.goto(composerUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await humanDelay(3500);

  if (isMbsAuthRedirect(page.url())) {
    throw new Error('FANPAGE_AUTH_REQUIRED: Phiên Meta Business Suite chưa đăng nhập hoặc bị checkpoint. Hãy mở "Đăng nhập Facebook Mochi" và vào business.facebook.com.');
  }

  await uploadImagesToMbs(page, post.images || []);
  await fillCaptionInMbs(page, fpCaption);
  await setScheduleInMbs(page, post.scheduledAt);
  const confirmResult = await submitMbsSchedule(page);

  return { fpCaption, composerUrl, confirmedBy: confirmResult.confirmedBy };
}

async function validateMochiFanpageBatchBeforeRun() {
  if (fanpageBatchRunning) {
    throw new Error('Phiên lên lịch Fanpage đang chạy rồi.');
  }
  const scanSt = getMochiScanStatus();
  const schedSt = getMochiScheduleStatus();
  const workerSt = getMochiWorkerStatus();
  if (scanSt.running || schedSt.running || workerSt.running) {
    throw new Error('Đang có luồng Facebook Group / Quét 1688 chạy (dùng chung profile Chrome FB). Vui lòng đợi xong rồi hãy chạy Fanpage.');
  }
  const lockCheck = isChromeProfileLockedByProcess(MOCHI_PROFILE_FB_DIR);
  if (lockCheck && lockCheck.locked) {
    throw new Error(`Profile Chrome Facebook đang được mở bởi tiến trình khác (PID: ${(lockCheck.pids || []).join(', ')}). Vui lòng đóng Chrome Facebook Mochi trước.`);
  }

  const config = await loadMochiConfig();
  const composerUrl = buildFanpageComposerUrl(config);
  const posts = await readMochiPosts();
  const eligible = getEligibleMochiFanpagePosts(posts, Date.now(), FANPAGE_MIN_LEAD_MINUTES);
  if (!eligible.length) {
    throw new Error(`Không có bài nào đủ điều kiện lên lịch Fanpage (cần bài đã lên lịch FB còn cách hiện tại >= ${FANPAGE_MIN_LEAD_MINUTES} phút và chưa lên lịch Fanpage).`);
  }
  return { config, composerUrl, eligible };
}

async function runMochiFanpageScheduleBatch() {
  const { config, composerUrl, eligible } = await validateMochiFanpageBatchBeforeRun();

  fanpageBatchRunning = true;
  fanpageStopRequested = false;
  fanpageState.running = true;
  fanpageState.startedAt = toVietnamIsoString(new Date());
  fanpageState.finishedAt = null;
  fanpageState.totalCount = eligible.length;
  fanpageState.processedCount = 0;
  fanpageState.succeededCount = 0;
  fanpageState.failedCount = 0;
  fanpageState.currentPostId = null;
  fanpageState.currentPostCode = '';
  fanpageState.lastError = null;
  fanpageState.message = `Đang mở Meta Business Suite (${eligible.length} bài chờ lên lịch Fanpage)...`;

  const breaker = createBatchCircuitBreaker(MAX_CONSECUTIVE_FAILURES);
  let context = null;

  try {
    context = await launchFanpageChromeContext(Boolean(config.autoMinimizeBrowser));
    activeFanpageContext = context;
    const page = context.pages()[0] || await context.newPage();

    for (let i = 0; i < eligible.length; i++) {
      if (fanpageStopRequested) {
        fanpageState.message = `Đã dừng theo yêu cầu người dùng (${fanpageState.succeededCount}/${eligible.length} thành công).`;
        break;
      }

      const post = eligible[i];
      fanpageState.currentPostId = post.id;
      fanpageState.currentPostCode = post.postCode || post.id;
      fanpageState.message = `Đang lên lịch Fanpage bài ${i + 1}/${eligible.length}: ${fanpageState.currentPostCode}...`;

      try {
        const res = await scheduleSingleFanpagePost(page, post, composerUrl);
        // Chot trang thai SCHEDULED ngay lap tuc khi thay tin hieu thanh cong (co retry neu Windows EPERM/EBUSY)
        let savedScheduled = false;
        for (let saveTry = 0; saveTry < 4; saveTry++) {
          try {
            await updateMochiPostFanpageStatus(post.id, {
              status: 'SCHEDULED',
              scheduledAt: post.scheduledAt,
              pageUrl: composerUrl,
              errorMessage: ''
            });
            savedScheduled = true;
            break;
          } catch (saveErr) {
            const msg = saveErr && saveErr.message ? saveErr.message : String(saveErr);
            console.warn(`[mochi:fanpage] Retry luu SCHEDULED lan ${saveTry + 1}/4 cho ${fanpageState.currentPostCode}: ${msg}`);
            await new Promise((r) => setTimeout(r, 350 * (saveTry + 1)));
          }
        }
        if (!savedScheduled) {
          console.error(`[mochi:fanpage] CANH BAO: Bai ${fanpageState.currentPostCode} DA LEN LICH TREN MBS nhung khong ghi duoc trang thai SCHEDULED vao JSON (khong ghi de FAILED).`);
        }
        fanpageState.succeededCount += 1;
        fanpageState.processedCount += 1;
        breaker.recordSuccess();
        console.log(`[mochi:fanpage] OK ${fanpageState.currentPostCode} (${res.confirmedBy}) -> ${post.scheduledAt}`);
        // Dong cac popup hau ky (De sau / X); neu loi chi ghi warning, TUYET DOI khong chuyen sang FAILED
        try {
          await dismissPostSchedulePopups(page);
        } catch (popupErr) {
          console.warn(`[mochi:fanpage] Canh bao dong popup sau khi len lich ${fanpageState.currentPostCode}: ${popupErr && popupErr.message ? popupErr.message : popupErr}`);
        }
      } catch (err) {
        const errMsg = err && err.message ? err.message : String(err);
        await saveDebugScreenshot(page, `err-${fanpageState.currentPostCode}`);
        await updateMochiPostFanpageStatus(post.id, {
          status: 'FAILED',
          pageUrl: composerUrl,
          errorMessage: errMsg
        });
        fanpageState.failedCount += 1;
        fanpageState.processedCount += 1;
        fanpageState.lastError = errMsg;
        console.error(`[mochi:fanpage] FAIL ${fanpageState.currentPostCode}: ${errMsg}`);

        if (errMsg.includes('FANPAGE_AUTH_REQUIRED')) {
          fanpageState.message = `Dừng ngay do chưa đăng nhập Meta Business Suite: ${errMsg}`;
          break;
        }

        const cb = breaker.recordFailure();
        if (cb.tripped) {
          const tripMsg = `Tự dừng an toàn (Circuit Breaker): ${cb.consecutiveFailures} bài liên tiếp lỗi khi lên lịch Fanpage. Lỗi gần nhất: ${errMsg}`;
          fanpageState.lastError = tripMsg;
          fanpageState.message = tripMsg;
          console.warn(`[mochi:fanpage] ${tripMsg}`);
          break;
        }
      }

      if (i < eligible.length - 1 && !fanpageStopRequested) {
        await humanDelay(3000);
      }
    }

    if (!fanpageStopRequested && !breaker.getCount() && !fanpageState.lastError) {
      fanpageState.message = `Hoàn tất lên lịch Fanpage: ${fanpageState.succeededCount}/${eligible.length} thành công.`;
    } else if (!fanpageStopRequested && fanpageState.processedCount === eligible.length) {
      fanpageState.message = `Hoàn tất phiên Fanpage: ${fanpageState.succeededCount} thành công, ${fanpageState.failedCount} lỗi.`;
    }
  } finally {
    fanpageBatchRunning = false;
    fanpageStopRequested = false;
    fanpageState.running = false;
    fanpageState.finishedAt = toVietnamIsoString(new Date());
    fanpageState.currentPostId = null;
    fanpageState.currentPostCode = '';
    activeFanpageContext = null;
    if (context) {
      await context.close().catch(() => {});
    }
  }
}

async function startMochiFanpageScheduleBatchInBackground() {
  await validateMochiFanpageBatchBeforeRun();
  runMochiFanpageScheduleBatch().catch((err) => {
    console.error('[mochi:fanpage] Loi nen:', err && err.message ? err.message : err);
    fanpageState.running = false;
    fanpageBatchRunning = false;
    fanpageState.lastError = err && err.message ? err.message : String(err);
    fanpageState.message = `Lỗi lên lịch Fanpage: ${fanpageState.lastError}`;
  });
  return {
    ok: true,
    started: true,
    fanpageSchedule: getMochiFanpageStatus(),
    message: 'Đã bắt đầu lên lịch hàng loạt lên Fanpage Facebook.'
  };
}

module.exports = {
  MOCHI_PROFILE_FB_DIR,
  FANPAGE_MIN_LEAD_MINUTES,
  MAX_CONSECUTIVE_FAILURES,
  FANPAGE_ORDER_LINE,
  formatFanpageCaption,
  buildFanpageComposerUrl,
  getVietnamDateParts,
  matchesExpectedDateValue,
  MBS_SCHEDULE_SUCCESS_REGEX,
  MBS_PAID_ACTION_DENY_REGEX,
  isSafeDismissButtonCandidate,
  dismissPostSchedulePopups,
  createBatchCircuitBreaker,
  getMochiFanpageStatus,
  stopMochiFanpageScheduleBatch,
  validateMochiFanpageBatchBeforeRun,
  runMochiFanpageScheduleBatch,
  startMochiFanpageScheduleBatchInBackground
};
