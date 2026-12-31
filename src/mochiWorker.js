const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { DEFAULT_GEMINI_MODELS_FALLBACK } = require('./threadsCommentWorker');
const { minimizeBrowserWindow } = require('./browserWindowHelper');
const {
  ROOT_DIR,
  MOCHI_PROFILE_1688_DIR,
  MOCHI_PROFILE_FB_DIR,
  loadMochiConfig,
  normalizeShopUrlKey,
  dedupeShopUrls,
  updateMochiShopMeta,
  toVietnamIsoString,
  resolveEffectiveGeminiApiKey,
  detectIsFullSetFromText,
  generateNextMochiPostCode,
  getRecentlyPublishedOfferSet,
  isOfferRecentlyPublished,
  readMochiSeenHistory,
  addPostToExclusionSet,
  buildMochiExclusionSet,
  isOfferExcluded,
  hasDuplicateImagesInExclusion,
  calculateMochiCost,
  calculateMochiSplitPricing,
  formatMochiSplitPriceNote,
  buildMochiCaption,
  readMochiPosts,
  upsertMochiPost,
  saveMochiMediaBuffer,
  getMochiPostById,
  updateMochiPostStatus,
  recordMochiScheduleHistory
} = require('./mochiManager');

const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const loginContexts = { '1688': null, fb: null };
const loginOpening = { '1688': false, fb: false };

const disabledGeminiModels = new Set();
const geminiCooldownUntil = new Map();

let postingRunning = false;
const workerState = {
  running: false,
  postId: null,
  startedAt: null,
  message: 'Sẵn sàng',
  lastResult: null,
  lastError: null
};

let scanRunning = false;
let scanStopRequested = false;
function createInitialAiModelsMap() {
  const map = {};
  for (const m of DEFAULT_GEMINI_MODELS_FALLBACK) {
    map[m] = {
      status: 'idle',
      note: '',
      promptTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      calls: 0,
      lastMs: 0
    };
  }
  return map;
}

function createInitialTokenUsage() {
  return {
    promptTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    calls: 0
  };
}

const scanState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  phase: 'IDLE',
  captchaBlocked: false,
  captchaUrl: '',
  currentShopIndex: 0,
  totalShops: 0,
  currentShopUrl: '',
  scannedCount: 0,
  skippedRecent20dCount: 0,
  selectedCount: 0,
  createdDraftsCount: 0,
  createdPostIds: [],
  activeModel: '',
  tokenUsage: createInitialTokenUsage(),
  aiModels: createInitialAiModelsMap(),
  message: 'Sẵn sàng quét shop 1688',
  lastError: null,
  lastSummary: null
};

function resetMochiAiTracking() {
  scanState.activeModel = '';
  scanState.tokenUsage = createInitialTokenUsage();
  scanState.aiModels = createInitialAiModelsMap();
}

function ensureAiModelEntry(modelName) {
  if (!scanState.aiModels || typeof scanState.aiModels !== 'object') {
    scanState.aiModels = createInitialAiModelsMap();
  }
  if (!scanState.aiModels[modelName]) {
    scanState.aiModels[modelName] = {
      status: 'idle',
      note: '',
      promptTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      calls: 0,
      lastMs: 0
    };
  }
  return scanState.aiModels[modelName];
}

function markAiModelRunning(modelName, contextLabel = '') {
  const entry = ensureAiModelEntry(modelName);
  scanState.activeModel = modelName;
  entry.status = 'running';
  entry.note = 'Đang gọi...';
  if (scanRunning && contextLabel) {
    scanState.message = `${contextLabel} [${modelName}]...`;
  }
}

function markAiModelSuccess(modelName, usageMetadata, elapsedMs = 0) {
  const entry = ensureAiModelEntry(modelName);
  const promptTok = Number(usageMetadata && usageMetadata.promptTokenCount) || 0;
  const outputTok = Number(usageMetadata && usageMetadata.candidatesTokenCount) || 0;
  const totalTok = Number(usageMetadata && usageMetadata.totalTokenCount) || (promptTok + outputTok);
  const ms = Math.max(0, Math.round(Number(elapsedMs) || 0));

  entry.status = 'ok';
  entry.promptTokens += promptTok;
  entry.outputTokens += outputTok;
  entry.totalTokens += totalTok;
  entry.calls += 1;
  entry.lastMs = ms;
  entry.note = entry.totalTokens > 0 ? `${ms}ms · ${entry.totalTokens} tok` : `${ms}ms`;

  if (!scanState.tokenUsage) scanState.tokenUsage = createInitialTokenUsage();
  scanState.tokenUsage.promptTokens += promptTok;
  scanState.tokenUsage.outputTokens += outputTok;
  scanState.tokenUsage.totalTokens += totalTok;
  scanState.tokenUsage.calls += 1;
  scanState.activeModel = modelName;
}

function markAiModelError(modelName, err) {
  const entry = ensureAiModelEntry(modelName);
  const status = Number(err && err.status) || 0;
  const msg = String((err && err.message) || '');
  if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    entry.status = 'quota';
    entry.note = '429 Hết quota';
  } else if ((err && err.name === 'AbortError') || /TIMEOUT/i.test(msg)) {
    entry.status = 'error';
    entry.note = 'Timeout';
  } else if (status === 404) {
    entry.status = 'error';
    entry.note = '404 Không hỗ trợ';
  } else if (status === 503) {
    entry.status = 'error';
    entry.note = '503 Quá tải';
  } else {
    entry.status = 'error';
    entry.note = status ? `HTTP ${status}` : (msg.slice(0, 32) || 'Lỗi');
  }
}

function getMochiScanStatus() {
  const clonedModels = {};
  const srcModels = scanState.aiModels || {};
  for (const k of Object.keys(srcModels)) {
    clonedModels[k] = { ...srcModels[k] };
  }
  return {
    ...scanState,
    activeModel: scanState.activeModel || '',
    tokenUsage: { ...(scanState.tokenUsage || createInitialTokenUsage()) },
    aiModels: clonedModels,
    createdPostIds: Array.isArray(scanState.createdPostIds) ? scanState.createdPostIds.slice() : []
  };
}

function stopMochiScan1688() {
  if (!scanRunning) {
    return { ok: true, running: false, message: 'Hiện không có phiên quét 1688 nào đang chạy.' };
  }
  scanStopRequested = true;
  scanState.message = 'Đã nhận lệnh dừng quét 1688 — sẽ dừng an toàn sau bước hiện tại...';
  return { ok: true, running: true, message: scanState.message };
}

let scheduleBatchRunning = false;
let scheduleStopRequested = false;
const scheduleState = {
  running: false,
  startedAt: null,
  finishedAt: null,
  totalCount: 0,
  processedCount: 0,
  succeededCount: 0,
  failedCount: 0,
  currentPostId: null,
  currentPostCode: '',
  currentScheduledAt: '',
  message: 'Sẵn sàng lên lịch hàng loạt',
  lastError: null,
  lastSummary: null
};

function getMochiScheduleStatus() {
  return { ...scheduleState };
}

function stopMochiScheduleBatch() {
  if (!scheduleBatchRunning) {
    return { ok: true, running: false, message: 'Hiện không có phiên lên lịch hàng loạt nào đang chạy.' };
  }
  scheduleStopRequested = true;
  scheduleState.message = 'Đã nhận lệnh dừng — sẽ dừng an toàn sau khi xong bài hiện tại...';
  return { ok: true, running: true, message: scheduleState.message };
}

function getMochiWorkerStatus() {
  return {
    ...workerState,
    scan1688Running: scanRunning,
    scheduleBatchRunning,
    login1688Open: Boolean(loginContexts['1688']),
    loginFbOpen: Boolean(loginContexts.fb),
    profile1688Path: MOCHI_PROFILE_1688_DIR,
    profileFbPath: MOCHI_PROFILE_FB_DIR
  };
}

const MOCHI_1688_STATE_BACKUP_PATH = path.join(path.dirname(MOCHI_PROFILE_1688_DIR), '1688-state.backup.json');
const MOCHI_1688_CACHE_THRESHOLD_MB = 300;
const MOCHI_PROFILE_FLUSH_MS = 1500;
const ORPHAN_PROFILE_LOCK_FILES = ['lockfile', 'SingletonLock', 'SingletonCookie', 'SingletonSocket'];

/**
 * Kiem tra tren Windows (hoac POSIX) xem co tien trinh Chrome nao dang mo dung userDataDir hay khong.
 * KHONG bao gio kill tien trinh cua nguoi dung.
 */
function isChromeProfileLockedByProcess(profileDir) {
  const resolved = path.resolve(String(profileDir || ''));
  if (!resolved) return false;
  try {
    if (process.platform === 'win32') {
      const normNeedle = resolved.replace(/\//g, '\\').toLowerCase();
      const psCmd =
        `Get-CimInstance Win32_Process -Filter "Name='chrome.exe' OR Name='chromium.exe'" | Select-Object -ExpandProperty CommandLine`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const lines = String(out || '').split(/\r?\n/);
      for (const line of lines) {
        const lower = line.replace(/\//g, '\\').toLowerCase();
        if (lower.includes(normNeedle)) {
          return true;
        }
      }
      return false;
    }
    const out = execFileSync('ps', ['-eo', 'args'], {
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return String(out || '').toLowerCase().includes(resolved.toLowerCase());
  } catch (err) {
    console.warn('[mochi:profile] Khong kiem tra duoc tien trinh Chrome:', err && err.message ? err.message : err);
    return false;
  }
}

/**
 * Chi xoa cac file khoa mo coi o thu muc goc profile (lockfile, Singleton*) khi CHAC CHAN
 * khong co tien trinh Chrome nao dang giu profile. Tuyet doi khong dong vao Cookies / Local Storage.
 */
function cleanupOrphanProfileLocks(profileDir, options = {}) {
  const resolved = path.resolve(String(profileDir || ''));
  if (!resolved || !fsSync.existsSync(resolved)) {
    return { cleaned: [], skippedBecauseLocked: false };
  }
  const assumeUnlocked = Boolean(options.assumeUnlocked);
  if (!assumeUnlocked && isChromeProfileLockedByProcess(resolved)) {
    return { cleaned: [], skippedBecauseLocked: true };
  }
  const cleaned = [];
  for (const name of ORPHAN_PROFILE_LOCK_FILES) {
    const lockPath = path.join(resolved, name);
    try {
      if (fsSync.existsSync(lockPath)) {
        fsSync.unlinkSync(lockPath);
        cleaned.push(name);
      }
    } catch (err) {
      console.warn(`[mochi:profile] Khong xoa duoc lockfile mo coi ${name}:`, err && err.message ? err.message : err);
    }
  }
  if (cleaned.length > 0) {
    console.log(`[mochi:profile] Da don ${cleaned.length} lockfile mo coi tai ${path.basename(resolved)}: ${cleaned.join(', ')}`);
  }
  return { cleaned, skippedBecauseLocked: false };
}

function getDirSizeBytesSync(dirPath, maxDepth = 6) {
  let total = 0;
  const walk = (cur, depth) => {
    let entries = [];
    try {
      entries = fsSync.readdirSync(cur, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
      } else {
        try {
          total += fsSync.statSync(full).size;
        } catch (_) {}
      }
    }
  };
  if (fsSync.existsSync(dirPath)) walk(dirPath, 0);
  return total;
}

/**
 * Chi kiem tra & don dung 2 thu muc Default\Cache va Default\Code Cache cua profile 1688 khi vuot nguong MB.
 * TUYET DOI KHONG cham Network\Cookies, Local Storage, Session Storage hay IndexedDB.
 */
function trim1688ProfileCacheIfLarge(profileDir, thresholdMB = MOCHI_1688_CACHE_THRESHOLD_MB, options = {}) {
  const resolved = path.resolve(String(profileDir || ''));
  if (!resolved || !fsSync.existsSync(resolved)) {
    return { trimmed: false, beforeMB: 0, afterMB: 0, skippedBecauseLocked: false };
  }
  if (!options.assumeUnlocked && isChromeProfileLockedByProcess(resolved)) {
    return { trimmed: false, beforeMB: 0, afterMB: 0, skippedBecauseLocked: true };
  }
  const cacheDirs = [
    path.join(resolved, 'Default', 'Cache'),
    path.join(resolved, 'Default', 'Code Cache')
  ];
  let totalBytes = 0;
  for (const d of cacheDirs) {
    totalBytes += getDirSizeBytesSync(d);
  }
  const beforeMB = Number((totalBytes / (1024 * 1024)).toFixed(2));
  if (beforeMB <= Number(thresholdMB)) {
    return { trimmed: false, beforeMB, afterMB: beforeMB, skippedBecauseLocked: false };
  }

  for (const d of cacheDirs) {
    if (!fsSync.existsSync(d)) continue;
    let entries = [];
    try {
      entries = fsSync.readdirSync(d);
    } catch (_) {
      continue;
    }
    for (const name of entries) {
      try {
        fsSync.rmSync(path.join(d, name), { recursive: true, force: true });
      } catch (_) {}
    }
  }

  let afterBytes = 0;
  for (const d of cacheDirs) {
    afterBytes += getDirSizeBytesSync(d);
  }
  const afterMB = Number((afterBytes / (1024 * 1024)).toFixed(2));
  console.log(`[mochi:profile] Da don Cache 1688 an toan: ${beforeMB} MB -> ${afterMB} MB (giu nguyen Cookies & Local Storage).`);
  return { trimmed: true, beforeMB, afterMB, skippedBecauseLocked: false };
}

async function save1688StorageStateBackup(ctx) {
  if (!ctx) return false;
  try {
    const state = await ctx.storageState();
    const cookiesCount = Array.isArray(state && state.cookies) ? state.cookies.length : 0;
    if (cookiesCount === 0) return false;
    await fs.mkdir(path.dirname(MOCHI_1688_STATE_BACKUP_PATH), { recursive: true });
    const tmpPath = `${MOCHI_1688_STATE_BACKUP_PATH}.tmp.${Date.now()}`;
    await fs.writeFile(tmpPath, JSON.stringify(state), { encoding: 'utf8' });
    await fs.rename(tmpPath, MOCHI_1688_STATE_BACKUP_PATH);
    console.log(`[mochi:1688] Da luu snapshot storageState backup (${cookiesCount} cookies).`);
    return true;
  } catch (err) {
    console.warn('[mochi:1688] Khong luu duoc snapshot storageState backup:', err && err.message ? err.message : err);
    return false;
  }
}

async function tryRestore1688StorageState(ctx, page, targetUrl) {
  if (!ctx || !page || !fsSync.existsSync(MOCHI_1688_STATE_BACKUP_PATH)) {
    return false;
  }
  try {
    const raw = await fs.readFile(MOCHI_1688_STATE_BACKUP_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const cookies = Array.isArray(parsed && parsed.cookies)
      ? parsed.cookies.filter((c) => c && c.name && c.value && c.domain)
      : [];
    if (cookies.length === 0) return false;

    await ctx.addCookies(cookies);
    const reloadUrl = targetUrl || 'https://www.1688.com/';
    await page.goto(reloadUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    await page.waitForTimeout(2000);

    const blockAfter = await detect1688Block(page);
    if (!blockAfter.blocked) {
      console.log(`[mochi:1688] Da tu khoi phuc phien 1688 tu ban backup (${cookies.length} cookies).`);
      return true;
    }
    console.warn('[mochi:1688] Da thu nap backup cookie nhung van bi yeu cau dang nhap/xac minh:', blockAfter.reason);
    return false;
  } catch (err) {
    console.warn('[mochi:1688] Loi khi thu khoi phuc phien 1688 tu backup:', err && err.message ? err.message : err);
    return false;
  }
}

function isChromeChannelMissingError(err) {
  const msg = String((err && err.message) || err || '');
  if (/profile|lock|singleton|user data dir|in use|already running|processsingleton/i.test(msg)) {
    return false;
  }
  return /executable doesn't exist|chrome.*not found|cannot find.*chrome|ENOENT|channel.*chrome|failed to find.*chrome/i.test(msg);
}

async function launchChromeContext(profileDir, options = {}) {
  await fs.mkdir(profileDir, { recursive: true });
  const resolvedProfile = path.resolve(profileDir);

  if (isChromeProfileLockedByProcess(resolvedProfile)) {
    const label = path.basename(resolvedProfile);
    const lockErr = new Error(
      `Profile "${label}" đang được mở bởi cửa sổ Chrome khác — vui lòng đóng cửa sổ Chrome đó trước khi chạy.`
    );
    lockErr.code = 'MOCHI_PROFILE_IN_USE';
    throw lockErr;
  }

  cleanupOrphanProfileLocks(resolvedProfile, { assumeUnlocked: true });
  if (resolvedProfile.toLowerCase() === path.resolve(MOCHI_PROFILE_1688_DIR).toLowerCase()) {
    trim1688ProfileCacheIfLarge(resolvedProfile, MOCHI_1688_CACHE_THRESHOLD_MB, { assumeUnlocked: true });
  }

  const launchOpts = {
    headless: false,
    viewport: options.viewport !== undefined ? options.viewport : null,
    ignoreDefaultArgs: ['--enable-automation'],
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check'
    ]
  };
  try {
    return await chromium.launchPersistentContext(resolvedProfile, {
      ...launchOpts,
      channel: 'chrome'
    });
  } catch (err) {
    if (!isChromeChannelMissingError(err)) {
      throw err;
    }
    console.warn('[mochi] channel chrome khong kha dung, dung Chromium mac dinh:', err.message);
    return await chromium.launchPersistentContext(resolvedProfile, launchOpts);
  }
}

async function openMochiLoginBrowser(target) {
  const key = target === '1688' ? '1688' : 'fb';
  if (loginOpening[key] || loginContexts[key]) {
    const label = key === '1688' ? '1688' : 'Facebook Mochi';
    throw new Error(`Cửa sổ đăng nhập ${label} đang mở sẵn. Vui lòng hoàn tất và đóng cửa sổ đó trước khi mở lại.`);
  }
  if (key === 'fb' && (postingRunning || scheduleBatchRunning)) {
    throw new Error('Đang chạy đăng/lên lịch bài lên Group Facebook Mochi. Vui lòng đợi hoàn tất rồi mở đăng nhập.');
  }
  if (key === '1688' && scanRunning) {
    throw new Error('Đang chạy quét shop 1688. Vui lòng đợi hoặc bấm dừng quét trước khi mở cửa sổ đăng nhập 1688.');
  }

  loginOpening[key] = true;
  try {
    const config = await loadMochiConfig();
    const profileDir = key === '1688' ? MOCHI_PROFILE_1688_DIR : MOCHI_PROFILE_FB_DIR;
    const pendingCaptchaUrl =
      key === '1688' &&
      scanState.captchaBlocked &&
      /^https:\/\/[^\/\s]*1688\.com(?:\/|$)/i.test(String(scanState.captchaUrl || '').trim())
        ? String(scanState.captchaUrl).trim()
        : '';
    const targetUrl =
      key === '1688'
        ? (pendingCaptchaUrl || 'https://www.1688.com')
        : config.fbGroupUrl && /^https?:\/\//i.test(config.fbGroupUrl)
          ? config.fbGroupUrl
          : 'https://www.facebook.com';

    // Bắt buộc headless: false và KHÔNG tự thu nhỏ khi đăng nhập
    const ctx = await launchChromeContext(profileDir, { viewport: null });
    loginContexts[key] = ctx;

    let backupTimer = null;
    if (key === '1688') {
      let lastBackupAt = 0;
      const triggerBackupIfLoggedIn = async (p) => {
        if (!p || p.isClosed()) return;
        const nowMs = Date.now();
        if (nowMs - lastBackupAt < 6000) return;
        const curUrl = p.url() || '';
        if (!/1688\.com/i.test(curUrl)) return;
        if (/login\.1688\.com|login\.taobao\.com|passport\.1688|punish|sec\.1688/i.test(curUrl)) return;
        lastBackupAt = nowMs;
        await save1688StorageStateBackup(ctx);
      };
      ctx.on('page', (p) => {
        p.on('load', () => { triggerBackupIfLoggedIn(p).catch(() => {}); });
      });
      backupTimer = setInterval(() => {
        const pages = ctx.pages();
        if (pages.length > 0) {
          triggerBackupIfLoggedIn(pages[0]).catch(() => {});
        }
      }, 15000);
    }

    ctx.on('close', () => {
      if (backupTimer) {
        clearInterval(backupTimer);
        backupTimer = null;
      }
      loginContexts[key] = null;
    });

    const page = ctx.pages()[0] || (await ctx.newPage());
    if (key === '1688') {
      page.on('load', () => {
        const curUrl = page.url() || '';
        if (/1688\.com/i.test(curUrl) && !/login\.1688\.com|login\.taobao\.com|passport\.1688|punish|sec\.1688/i.test(curUrl)) {
          save1688StorageStateBackup(ctx).catch(() => {});
        }
      });
    }
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((err) => {
      console.warn(`[mochi:login-${key}] goto canh bao:`, err.message);
    });

    const label = key === '1688' ? '1688' : 'Facebook Mochi';
    return {
      ok: true,
      target: key,
      profilePath: profileDir,
      url: targetUrl,
      message: `Đã mở Chrome profile riêng cho ${label}. Anh đăng nhập xong hãy đóng cửa sổ Chrome đó lại.`
    };
  } catch (err) {
    loginContexts[key] = null;
    throw err;
  } finally {
    loginOpening[key] = false;
  }
}

function getMimeByExt(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.bmp': 'image/bmp',
    '.jfif': 'image/jpeg'
  };
  return map[ext] || 'image/jpeg';
}

async function callGeminiSingleLine(modelName, apiKey, promptText, imagePart) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);

  const parts = [{ text: promptText }];
  if (imagePart) {
    parts.push({ inlineData: imagePart });
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.8
        }
      })
    });
    if (!res.ok) {
      const err = new Error(`HTTP_${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    if (!rawText) {
      throw new Error('EMPTY_RESPONSE');
    }

    let line = '';
    let isFullSet = null;
    try {
      const parsed = JSON.parse(rawText);
      line = String(parsed.line || parsed.content || parsed.caption || '').trim();
      if (typeof parsed.isFullSet === 'boolean') {
        isFullSet = parsed.isFullSet;
      }
    } catch (_) {
      line = rawText.replace(/^```(?:json)?|```$/g, '').trim();
    }

    line = line.replace(/\r?\n+/g, ' ').replace(/#[^\s#]+/g, '').replace(/^["'“”]+|["'“”]+$/g, '').replace(/\s{2,}/g, ' ').trim();
    if (!line) {
      throw new Error('EMPTY_LINE');
    }
    return { line, isFullSet, usageMetadata: data && data.usageMetadata ? data.usageMetadata : null };
  } finally {
    clearTimeout(timer);
  }
}

const MOCHI_CONTENT_STYLES = [
  {
    id: 'whisper',
    label: 'Thủ thỉ / cảm thán tự nhiên',
    instruction: 'Kiểu thủ thỉ / cảm thán tự nhiên như đang nhắn tin nói chuyện trực tiếp với khách quen (không cần mở đầu bằng tên món đồ).'
  },
  {
    id: 'detail',
    label: 'Nhấn 1 chi tiết thật trên ảnh',
    instruction: 'Nhấn đúng 1 chi tiết đắt giá nhìn thấy trên sản phẩm/ảnh (cổ bèo, khuy gỗ, nơ nhỏ, phối màu, đường thêu, hình in...).'
  },
  {
    id: 'material',
    label: 'Nhấn chất liệu & cảm giác mặc',
    instruction: 'Nhấn chất liệu và cảm giác bé mặc thực tế (mềm, ấm, nhẹ, thấm hút, chạy nhảy cả ngày vẫn thoải mái).'
  },
  {
    id: 'styling',
    label: 'Gợi ý phối đồ đời thường',
    instruction: 'Gợi ý phối đồ 1 câu ngắn gọn đời thường, tự nhiên (dễ mix với đồ sẵn có trong tủ của bé).'
  },
  {
    id: 'occasion',
    label: 'Gợi ý hoàn cảnh mặc thực tế',
    instruction: 'Gợi ý hoàn cảnh mặc cụ thể ngoài đời (đi học, gió lạnh về, đi chơi cuối tuần, mặc ở nhà gọn gàng...).'
  },
  {
    id: 'clean_drop',
    label: 'Báo hàng mới gọn gàng, tỉnh táo',
    instruction: 'Giọng chủ shop báo hàng mới vừa về, gọn gàng, tỉnh táo, có gu, không sến.'
  },
  {
    id: 'mochi_friendly',
    label: 'Giọng Mochi thân quen gần gũi',
    instruction: 'Giọng Mochi thân quen gần gũi (được phép dùng tự nhiên "nhớ", "nha", "các mom", "xinh", "yêu" miễn không nằm trong mục Tạm nghỉ của bài này).'
  }
];

const MOCHI_CONTENT_FALLBACKS = [
  'Hàng mới về hôm nay, form gọn dễ mặc lắm nha',
  'Lên thêm một mẫu mới vừa cập bến cho bé diện đi chơi',
  'Mẫu mới chất mềm nhẹ, bé mặc chạy nhảy cả ngày vẫn êm',
  'Vừa lọc được một mẫu tông màu dịu mắt, dễ phối đồ hằng ngày',
  'Hàng mới chọn kỹ form dáng, lên ảnh ngoài đời đều gọn gàng'
];

let lastMochiContentStyleIdx = -1;
let lastMochiFallbackIdx = -1;
const sessionGeneratedContentLines = [];

function extractRecentMochiContentLines(posts, limit = 12) {
  const cap = Math.max(1, Number(limit) || 12);
  const arr = Array.isArray(posts) ? posts : [];
  const sorted = [...arr].sort((a, b) =>
    String((b && b.createdAt) || '').localeCompare(String((a && a.createdAt) || ''))
  );
  const out = [];
  const seen = new Set();
  for (const p of sorted) {
    if (!p) continue;
    let line2 = '';
    if (typeof p.finalCaption === 'string' && p.finalCaption.trim()) {
      const parts = p.finalCaption.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) line2 = parts[1];
    }
    if (!line2 && typeof p.aiContent === 'string') {
      line2 = p.aiContent.trim();
    }
    if (!line2) continue;
    const key = line2.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(line2);
    if (out.length >= cap) break;
  }
  return out;
}

function buildRecentCooldownHints(recentLines) {
  const lines = (Array.isArray(recentLines) ? recentLines : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const last2 = lines.slice(0, 2);
  const last3 = lines.slice(0, 3);

  const avoidPhrases = [];
  const avoidOpeners = [];
  const notes = [];

  if (last3.some((l) => /các\s+mom/i.test(l))) {
    avoidPhrases.push('"các mom" / "các mom ơi"');
  }
  if (last2.some((l) => /\bxinh\b/i.test(l))) {
    avoidPhrases.push('"xinh" (xinh lắm / xinh xắn / xinh yêu)');
  }
  if (last3.some((l) => /yêu\s+lắm|cưng\s+lắm/i.test(l))) {
    avoidPhrases.push('"yêu lắm" / "cưng lắm"');
  }
  if (last3.some((l) => /\btết\b/i.test(l))) {
    notes.push('Chỉ nhắc "Tết" nếu sản phẩm thật sự mang họa tiết/kiểu dáng Tết rõ rệt, tránh gắn "Tết" vào mẫu thường.');
  }

  const garmentOpenerRe = /^(set|áo|váy|quần|body|bodysuit|bộ)\b/i;
  if (last2.length >= 2 && last2.every((l) => garmentOpenerRe.test(l))) {
    avoidOpeners.push('Set / Áo / Váy / Quần / Body / Bộ');
  }

  return { avoidPhrases, avoidOpeners, notes };
}

function pickNextMochiContentStyle() {
  const total = MOCHI_CONTENT_STYLES.length;
  const candidateIndices = [];
  for (let i = 0; i < total; i++) {
    if (i !== lastMochiContentStyleIdx) candidateIndices.push(i);
  }
  const chosenIdx = candidateIndices[Math.floor(Math.random() * candidateIndices.length)];
  lastMochiContentStyleIdx = chosenIdx;
  return MOCHI_CONTENT_STYLES[chosenIdx];
}

function pickNextMochiFallbackLine() {
  lastMochiFallbackIdx = (lastMochiFallbackIdx + 1) % MOCHI_CONTENT_FALLBACKS.length;
  return MOCHI_CONTENT_FALLBACKS[lastMochiFallbackIdx];
}

function formatVietnamDateDDMMYYYY(nowMs = Date.now()) {
  const vn = new Date(nowMs + 7 * 60 * 60 * 1000);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vn.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function buildMochiContentPrompt({ title = '', sizeText = '', criteria = '', recentLines = [], style = null, nowMs = Date.now() } = {}) {
  const activeStyle = style || pickNextMochiContentStyle();
  const todayVnStr = formatVietnamDateDDMMYYYY(nowMs);
  const cleanRecent = (Array.isArray(recentLines) ? recentLines : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .slice(0, 12);
  const cooldown = buildRecentCooldownHints(cleanRecent);

  const lines = [
    'Bạn là chủ shop quần áo trẻ em đăng bài trong group khách quen "Mochi" (shop mẹ và bé).',
    `Hôm nay là ngày ${todayVnStr} (giờ Việt Nam).`,
    'Quy tắc thời điểm bắt buộc: TUYỆT ĐỐI KHÔNG nhắc đến các dịp lễ đã qua so với ngày hôm nay (ví dụ: sau ngày 25/12 tuyệt đối không viết "Noel", "Giáng sinh", "Christmas", "Xmas"; sau 31/10 không viết "Halloween"; sau mùa Trung thu không viết "Trung thu"...) — kể cả khi tiêu đề gốc 1688 hay mô tả sản phẩm có chứa các từ đó. Nếu đồ có tông đỏ/lễ hội sau ngày 25/12, hãy chuyển tự nhiên sang ngữ cảnh đi chơi cuối năm, đón năm mới, Tết hoặc mặc mùa lạnh.',
    'Hãy viết ĐÚNG 1 DÒNG content tiếng Việt ngắn gọn (khoảng 6 đến 18 từ), văn phong tự nhiên, đời thường như chủ shop đang nhắn tin/trò chuyện thật với khách quen.',
    'Tránh văn quảng cáo rập khuôn và tránh lặp lại công thức "[Tên món] + mặc đi chơi + xinh/yêu lắm + các mom".',
    `Góc viết ưu tiên cho bài này (${activeStyle.label}): ${activeStyle.instruction}`
  ];

  if (cleanRecent.length > 0) {
    lines.push('Danh sách tối đa 12 câu Dòng 2 gần nhất của shop (hãy chủ động đổi cách mở đầu và cách diễn đạt để không lặp nhịp):');
    cleanRecent.forEach((l, idx) => {
      lines.push(`${idx + 1}. ${l}`);
    });
  }

  if (cooldown.avoidPhrases.length > 0 || cooldown.avoidOpeners.length > 0 || cooldown.notes.length > 0) {
    lines.push('Tạm nghỉ ở bài này để tránh lặp liên tiếp (nhịp nghỉ mềm):');
    if (cooldown.avoidPhrases.length > 0) {
      lines.push(`- Tạm không dùng các cụm vừa xuất hiện ở bài gần đây: ${cooldown.avoidPhrases.join(', ')}.`);
    }
    if (cooldown.avoidOpeners.length > 0) {
      lines.push(`- 2 bài gần nhất đều mở đầu bằng danh từ loại đồ (${cooldown.avoidOpeners.join(', ')}), bài này KHÔNG mở đầu bằng các từ đó mà hãy vào câu tự nhiên theo góc viết ở trên.`);
    }
    for (const note of cooldown.notes) {
      lines.push(`- ${note}`);
    }
  }

  lines.push(
    'Ràng buộc đầu ra bắt buộc:',
    '- Chỉ trả về JSON đúng định dạng: {"line": "...", "isFullSet": true hoặc false}',
    '- Trường "isFullSet": đặt true nếu sản phẩm bán NGUYÊN BỘ/CẢ SET nhiều món đi kèm (áo + quần/váy...), đặt false nếu chỉ bán LẺ 1 món (chỉ áo, chỉ quần, chỉ váy, chỉ bodysuit hoặc phụ kiện lẻ).',
    '- Duy nhất 1 dòng content ngắn gọn (6-18 từ), KHÔNG dấu ngoặc kép bao quanh nội dung.',
    '- KHÔNG kèm mã bài (như M231226.01), KHÔNG kèm dòng Size, KHÔNG kèm giá tiền, KHÔNG dùng hashtag (#...).',
    '- Tối đa 0-2 emoji nhẹ nhàng tự nhiên (hoặc không cần emoji).',
    title ? `- Tên / ghi chú sản phẩm: ${title}` : '- Tên sản phẩm: (xem ảnh sản phẩm đính kèm nếu có)',
    sizeText ? `- Size: ${sizeText}` : '',
    criteria ? `- Tiêu chí / phong cách nhóm: ${criteria}` : ''
  );

  return lines.filter(Boolean).join('\n');
}

async function generateMochiAiContent(input = {}) {
  const config = await loadMochiConfig();
  const { apiKey, source: keySource } = resolveEffectiveGeminiApiKey(config);
  if (!apiKey) {
    throw new Error('Chưa cấu hình Gemini API Key (cả trong Mochi-Auto lẫn fallback Threads Auto-Comment).');
  }

  const title = String(input.title || '').trim();
  const sizeText = String(input.sizeText || '').trim();
  const criteria = String(input.criteria || config.criteria || '').trim();
  const cost = calculateMochiCost(input.price1688Ndt, input.quantity, {
    exchangeRateCny: input.exchangeRateCny !== undefined ? input.exchangeRateCny : config.exchangeRateCny,
    fixedMarkupVnd: input.fixedMarkupVnd !== undefined ? input.fixedMarkupVnd : config.fixedMarkupVnd
  });

  let imagePart = null;
  const candidateImage = String(input.imagePath || '').trim();
  if (candidateImage && fsSync.existsSync(candidateImage)) {
    try {
      const stat = await fs.stat(candidateImage);
      if (stat.isFile() && stat.size > 0 && stat.size <= 8 * 1024 * 1024) {
        const buf = await fs.readFile(candidateImage);
        imagePart = {
          mimeType: getMimeByExt(candidateImage),
          data: buf.toString('base64')
        };
      }
    } catch (_) {}
  }

  let recentLines = Array.isArray(input.recentLines) ? input.recentLines : null;
  if (!recentLines) {
    const storedPosts = await readMochiPosts().catch(() => []);
    const storedLines = extractRecentMochiContentLines(storedPosts, 12);
    recentLines = [...sessionGeneratedContentLines, ...storedLines].slice(0, 12);
  }
  const chosenStyle = pickNextMochiContentStyle();
  const promptText = buildMochiContentPrompt({
    title,
    sizeText,
    criteria,
    recentLines,
    style: chosenStyle
  });

  const now = Date.now();
  const models = Array.from(DEFAULT_GEMINI_MODELS_FALLBACK);
  const attempts = [];
  let chosenLine = '';
  let geminiIsFullSet = null;
  let usedModel = '';

  for (const modelName of models) {
    if (disabledGeminiModels.has(modelName)) continue;
    const cooldown = geminiCooldownUntil.get(modelName) || 0;
    if (cooldown > now) continue;

    const t0 = Date.now();
    markAiModelRunning(modelName, input._contextLabel || '');
    try {
      const resObj = await callGeminiSingleLine(modelName, apiKey, promptText, imagePart);
      markAiModelSuccess(modelName, resObj.usageMetadata, Date.now() - t0);
      chosenLine = resObj.line;
      if (chosenLine) {
        sessionGeneratedContentLines.unshift(chosenLine);
        if (sessionGeneratedContentLines.length > 20) sessionGeneratedContentLines.length = 20;
      }
      geminiIsFullSet = resObj.isFullSet;
      usedModel = modelName;
      attempts.push({ model: modelName, ok: true });
      break;
    } catch (err) {
      markAiModelError(modelName, err);
      const status = err.status || 0;
      const reason = err.name === 'AbortError' ? 'TIMEOUT' : err.message || 'ERROR';
      attempts.push({ model: modelName, ok: false, reason });
      if (status === 404) {
        disabledGeminiModels.add(modelName);
      } else if (status === 429) {
        geminiCooldownUntil.set(modelName, Date.now() + 5 * 60 * 1000);
      }
    }
  }

  // Nếu mọi model đều đang cooldown, thử lại 1 lượt bỏ qua cooldown (trừ 404)
  if (!chosenLine) {
    for (const modelName of models) {
      if (disabledGeminiModels.has(modelName)) continue;
      if (attempts.some((a) => a.model === modelName)) continue;
      const t0 = Date.now();
      markAiModelRunning(modelName, input._contextLabel || '');
      try {
        const resObj = await callGeminiSingleLine(modelName, apiKey, promptText, imagePart);
        markAiModelSuccess(modelName, resObj.usageMetadata, Date.now() - t0);
        chosenLine = resObj.line;
        geminiIsFullSet = resObj.isFullSet;
        usedModel = modelName;
        attempts.push({ model: modelName, ok: true });
        break;
      } catch (err) {
        markAiModelError(modelName, err);
        attempts.push({ model: modelName, ok: false, reason: err.message || 'ERROR' });
      }
    }
  }

  if (!chosenLine) {
    const summary = attempts.map((a) => `${a.model}:${a.reason || 'ERR'}`).join(', ');
    throw new Error(`Tất cả model Gemini đều thất bại (${summary || 'no attempts'}).`);
  }

  // Lop 1 (tu khoa ten sp) uu tien, ket hop Lop 2 (nhan dinh Gemini tu ten/anh)
  const keywordFullSet = detectIsFullSetFromText(title);
  const resolvedIsFullSet = keywordFullSet ? true : (typeof geminiIsFullSet === 'boolean' ? geminiIsFullSet : false);

  const postCode = String(input.postCode || '').trim() || (await generateNextMochiPostCode());
  const finalCaption = buildMochiCaption({
    postCode,
    aiContent: chosenLine,
    sizeText,
    costVnd: cost.costVnd,
    isFullSet: resolvedIsFullSet
  });

  return {
    ok: true,
    postCode,
    aiContent: chosenLine,
    isFullSet: resolvedIsFullSet,
    finalCaption,
    modelUsed: usedModel,
    keySource,
    usedImage: Boolean(imagePart),
    attempts
  };
}

async function setFilesWithCdpFallback(page, fileInputLocator, filePaths) {
  try {
    await fileInputLocator.setInputFiles(filePaths);
    return;
  } catch (err) {
    const msg = String(err && err.message ? err.message : '');
    if (!/50Mb|not co-located|transfer/i.test(msg)) {
      throw err;
    }
    const handle = await fileInputLocator.elementHandle();
    if (!handle) throw err;
    const cdp = await page.context().newCDPSession(page);
    try {
      const { node } = await cdp.send('DOM.describeNode', {
        objectId: handle._objectId
      });
      await cdp.send('DOM.setFileInputFiles', {
        backendNodeId: node.backendNodeId,
        files: filePaths
      });
    } finally {
      await cdp.detach().catch(() => {});
      await handle.dispose().catch(() => {});
    }
  }
}

async function uploadImagesToFacebookDialog(page, fallbackDialog, filePaths) {
  const files = (Array.isArray(filePaths) ? filePaths : []).filter(Boolean);
  if (!files.length) {
    throw new Error('Không có ảnh hợp lệ để nạp vào bài viết Facebook.');
  }

  // Uu tien dung hop thoai tao bai viet co textbox ben trong
  const composerDialogs = page.locator('div[role="dialog"]:has([role="textbox"][contenteditable="true"])');
  const dialog = (await composerDialogs.count().catch(() => 0)) > 0
    ? composerDialogs.last()
    : (fallbackDialog || page.locator('div[role="dialog"]').last());

  const findMultipleInput = async () => {
    // Uu tien 1: input[type="file"][multiple][accept*="image"] ben trong div[role="dialog"]
    const p1 = dialog.locator('input[type="file"][multiple][accept*="image"]');
    if ((await p1.count().catch(() => 0)) > 0) return p1.first();

    // Uu tien 2: input[type="file"][multiple] ben trong div[role="dialog"]
    const p2 = dialog.locator('input[type="file"][multiple]');
    if ((await p2.count().catch(() => 0)) > 0) return p2.first();

    return null;
  };

  const findPageMultipleInput = async () => {
    const g1 = page.locator('input[type="file"][multiple][accept*="image"]');
    if ((await g1.count().catch(() => 0)) > 0) return g1.last();

    const g2 = page.locator('input[type="file"][multiple]');
    if ((await g2.count().catch(() => 0)) > 0) return g2.last();

    return null;
  };

  const uploadViaInputSafe = async (inputLoc, batchFiles) => {
    const isMultiple = await inputLoc.evaluate((el) => Boolean(el && el.multiple)).catch(() => false);
    if (isMultiple || batchFiles.length <= 1) {
      await setFilesWithCdpFallback(page, inputLoc, batchFiles);
      return;
    }
    // Fallback an toan cho single-file input: nap tung anh mot de khong bao gio vang loi Non-multiple file input
    for (let i = 0; i < batchFiles.length; i++) {
      if (i > 0) {
        // Neu sau anh dau tien Facebook sinh ra multiple input trong dialog thi nap not 1 luot
        const newlyMountedMulti = await findMultipleInput();
        if (newlyMountedMulti) {
          await setFilesWithCdpFallback(page, newlyMountedMulti, batchFiles.slice(i));
          return;
        }
      }
      await setFilesWithCdpFallback(page, inputLoc, [batchFiles[i]]);
      await page.waitForTimeout(900);
    }
  };

  let targetInput = await findMultipleInput();
  let uploadedViaChooser = false;

  // Neu trong dialog chua mount san multiple input -> thu bam nut Anh/video trong dialog
  if (!targetInput) {
    const photoBtn = dialog
      .locator(
        '[aria-label*="Ảnh/video"], [aria-label*="Photo/video"], [aria-label*="Ảnh"], [aria-label*="Photo"], [role="button"]:has-text("Ảnh/video"), [role="button"]:has-text("Photo/video")'
      )
      .first();

    if (await photoBtn.isVisible().catch(() => false)) {
      const chooserPromise = page.waitForEvent('filechooser', { timeout: 2500 }).catch(() => null);
      await photoBtn.click({ timeout: 8000 }).catch(() => {});
      const chooser = await chooserPromise;
      if (chooser) {
        if (chooser.isMultiple() || files.length <= 1) {
          await chooser.setFiles(files);
          uploadedViaChooser = true;
        } else {
          await chooser.setFiles(files[0]);
          await page.waitForTimeout(1000);
          const remaining = files.slice(1);
          const afterInput = (await findMultipleInput()) || (await findPageMultipleInput()) || dialog.locator('input[type="file"]').first();
          if ((await afterInput.count().catch(() => 0)) > 0) {
            await uploadViaInputSafe(afterInput, remaining);
          }
          uploadedViaChooser = true;
        }
      } else {
        await page.waitForTimeout(1000);
      }
    }
  }

  if (!uploadedViaChooser) {
    if (!targetInput) targetInput = await findMultipleInput();
    if (!targetInput) targetInput = await findPageMultipleInput();

    // Uu tien 3 (fallback an toan): dung single input trong dialog (hoac trang) va nap tung anh mot
    if (!targetInput) {
      const dSingle = dialog.locator('input[type="file"][accept*="image"], input[type="file"]').last();
      if ((await dSingle.count().catch(() => 0)) > 0) {
        targetInput = dSingle;
      } else {
        const pSingle = page.locator('input[type="file"][accept*="image"]').last();
        if ((await pSingle.count().catch(() => 0)) > 0) {
          targetInput = pSingle;
        }
      }
    }

    if (!targetInput) {
      throw new Error('Không tìm thấy ô nạp ảnh (input[type="file"]) trong hộp thoại đăng bài Facebook.');
    }

    await uploadViaInputSafe(targetInput, files);
  }

  // Cho thumbnail anh hien thi on dinh trong dialog truoc khi dien caption / bam Dang
  const maxWaitMs = Math.min(10000, 2500 + files.length * 900);
  const waitStart = Date.now();
  while (Date.now() - waitStart < maxWaitMs) {
    const thumbCount = await dialog
      .locator('img[src^="blob:"], img[src*="scontent"], [aria-label*="Chỉnh sửa"], [aria-label*="Edit"], [aria-label*="Gỡ"], [aria-label*="Remove"]')
      .count()
      .catch(() => 0);
    if (thumbCount >= Math.min(files.length, 2) || (thumbCount > 0 && Date.now() - waitStart >= 2200)) {
      break;
    }
    await page.waitForTimeout(450);
  }
  await page.waitForTimeout(1200);
}

async function findFacebookComposerDialogAndTextbox(page, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    // Uu tien 1: [role="dialog"]:visible thuc su chua [contenteditable="true"]
    const visibleComposerDialogs = page
      .locator('[role="dialog"]:visible')
      .filter({ has: page.locator('[contenteditable="true"]') });

    if ((await visibleComposerDialogs.count().catch(() => 0)) > 0) {
      const dlg = visibleComposerDialogs.last();
      const tbCandidates = [
        dlg.locator('[role="textbox"][contenteditable="true"]:visible').first(),
        dlg.locator('[contenteditable="true"][aria-label]:visible').first(),
        dlg.locator('[contenteditable="true"]:visible').first()
      ];
      for (const tb of tbCandidates) {
        if (await tb.isVisible().catch(() => false)) {
          return { dialog: dlg, textbox: tb };
        }
      }
    }

    // Uu tien 2: tim thang o caption visible ben trong bat ky [role="dialog"] nao
    const p2Candidates = [
      page.locator('[role="dialog"] [role="textbox"][contenteditable="true"]:visible').first(),
      page.locator('[role="dialog"] div[contenteditable="true"]:visible').first()
    ];
    for (const tb of p2Candidates) {
      if (await tb.isVisible().catch(() => false)) {
        const matchedDlgs = page.locator('[role="dialog"]:visible').filter({ has: tb });
        const dlg =
          (await matchedDlgs.count().catch(() => 0)) > 0
            ? matchedDlgs.last()
            : page.locator('[role="dialog"]:visible').last();
        return { dialog: dlg, textbox: tb };
      }
    }

    // Uu tien 3 (fallback cuoi): tim div[role="textbox"][contenteditable="true"]:visible tren trang
    const p3 = page.locator('div[role="textbox"][contenteditable="true"]:visible').first();
    if (await p3.isVisible().catch(() => false)) {
      const visDlgs = page.locator('[role="dialog"]:visible');
      const dlg = (await visDlgs.count().catch(() => 0)) > 0 ? visDlgs.last() : page.locator('body');
      return { dialog: dlg, textbox: p3 };
    }

    await page.waitForTimeout(300);
  }

  throw new Error('Không tìm thấy hộp thoại tạo bài viết đang hiển thị có ô nhập caption (contenteditable) trên Facebook Group.');
}

async function postMochiToFacebookGroup(postId) {
  if (postingRunning || scheduleBatchRunning) {
    throw new Error('Đang có phiên đăng hoặc lên lịch bài trên Group Facebook Mochi. Vui lòng đợi hoàn tất.');
  }
  if (loginContexts.fb || loginOpening.fb) {
    throw new Error('Cửa sổ "Đăng nhập Facebook Mochi" đang mở. Hãy đóng cửa sổ đó trước khi bấm đăng bài.');
  }

  const config = await loadMochiConfig();
  const fbGroupUrl = String(config.fbGroupUrl || '').trim();
  if (!fbGroupUrl || !/^https?:\/\//i.test(fbGroupUrl)) {
    throw new Error('Chưa nhập Link Group Facebook Mochi hợp lệ trong Mục 1 (Cấu hình).');
  }

  const post = await getMochiPostById(postId);
  if (!post) {
    throw new Error(`Không tìm thấy bài đăng Mochi với ID: ${postId}`);
  }

  const validImages = (post.images || []).filter((imgPath) => imgPath && fsSync.existsSync(imgPath));
  if (validImages.length === 0) {
    throw new Error('Bài đăng chưa có ảnh hợp lệ trên ổ đĩa. Vui lòng thêm 4–6 ảnh trước khi đăng.');
  }

  const caption = String(post.finalCaption || '').trim();
  if (!caption) {
    throw new Error('Nội dung bài đăng (caption) đang trống.');
  }

  postingRunning = true;
  workerState.running = true;
  workerState.postId = post.id;
  workerState.startedAt = Date.now();
  workerState.message = `Đang mở Group Facebook Mochi để đăng bài ${post.id}...`;
  workerState.lastError = null;

  await updateMochiPostStatus(post.id, { status: 'PENDING', errorMessage: '' });

  let ctx = null;
  let page = null;
  try {
    ctx = await launchChromeContext(MOCHI_PROFILE_FB_DIR, {
      viewport: { width: 1280, height: 900 }
    });
    page = ctx.pages()[0] || (await ctx.newPage());

    if (config.autoMinimizeBrowser) {
      await minimizeBrowserWindow(ctx, page, { disableMinimize: false });
    }

    workerState.message = 'Đang truy cập Link Group Facebook Mochi...';
    await page.goto(fbGroupUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    const curUrl = page.url();
    const loginFormVisible = await page
      .locator('input[name="email"], input[name="pass"], form[action*="login"]')
      .first()
      .isVisible()
      .catch(() => false);
    if (/\/login|checkpoint/i.test(curUrl) || loginFormVisible) {
      throw new Error('Tài khoản Facebook Mochi chưa đăng nhập (hoặc bị yêu cầu xác minh). Hãy bấm "Đăng nhập Facebook Mochi" trước.');
    }

    workerState.message = 'Đang mở khung tạo bài viết trong Group...';
    const composerCandidates = [
      page.locator('[role="button"]').filter({ hasText: /Bạn viết gì đi|Write something|Tạo bài viết công khai|Create a public post|Tạo bài viết/i }).first(),
      page.getByText(/Bạn viết gì đi|Write something/i).first()
    ];

    let openedComposer = false;
    for (const loc of composerCandidates) {
      if (await loc.isVisible().catch(() => false)) {
        await loc.click({ timeout: 10000 });
        openedComposer = true;
        break;
      }
    }
    if (!openedComposer) {
      throw new Error('Không tìm thấy khung "Bạn viết gì đi..." trong Group Facebook. Hãy kiểm tra lại quyền đăng bài hoặc Link Group.');
    }

    const { dialog: initialDialog } = await findFacebookComposerDialogAndTextbox(page, 15000);
    await page.waitForTimeout(800);

    workerState.message = `Đang nạp ${validImages.length} ảnh vào bài viết...`;
    await uploadImagesToFacebookDialog(page, initialDialog, validImages);

    workerState.message = 'Đang điền nội dung bài đăng...';
    const { dialog: activeDialog, textbox } = await findFacebookComposerDialogAndTextbox(page, 15000);
    await textbox.scrollIntoViewIfNeeded().catch(() => {});
    await textbox.click({ timeout: 10000 });
    await page.waitForTimeout(300);
    await page.keyboard.insertText(caption);
    await page.waitForTimeout(1200);

    workerState.message = 'Đang bấm nút Đăng bài...';
    const postBtn = activeDialog
      .locator('[role="button"][aria-label="Đăng"], [role="button"][aria-label="Post"], [role="button"]')
      .filter({ hasText: /^(Đăng|Post)$/i })
      .last();
    await postBtn.waitFor({ state: 'visible', timeout: 15000 });

    // Đợi ảnh tải xong (nút Đăng hết disabled)
    const waitDeadline = Date.now() + 45000;
    while (Date.now() < waitDeadline) {
      const disabledAttr = await postBtn.getAttribute('aria-disabled').catch(() => null);
      if (disabledAttr !== 'true') break;
      await page.waitForTimeout(800);
    }

    const stillDisabled = await postBtn.getAttribute('aria-disabled').catch(() => null);
    if (stillDisabled === 'true') {
      throw new Error('Nút Đăng vẫn bị khóa (aria-disabled="true") sau 45 giây chờ tải ảnh.');
    }

    await postBtn.click({ timeout: 10000 });

    // Xác nhận hộp thoại đăng bài đóng lại
    await activeDialog.waitFor({ state: 'hidden', timeout: 60000 });
    await page.waitForTimeout(2000);

    const postedAt = new Date().toISOString();
    const updated = await updateMochiPostStatus(post.id, {
      status: 'DONE',
      postedAt,
      errorMessage: ''
    });
    await recordMochiScheduleHistory(updated || { ...post, status: 'DONE', postedAt }, 'DONE').catch(() => {});

    workerState.lastResult = {
      ok: true,
      postId: post.id,
      postedAt,
      imagesCount: validImages.length
    };
    workerState.message = `Đăng thành công bài ${post.id} lên Group Facebook Mochi.`;
    return { ok: true, post: updated };
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    if (page && !page.isClosed()) {
      try {
        await fs.mkdir(LOGS_DIR, { recursive: true });
        await page.screenshot({
          path: path.join(LOGS_DIR, `mochi-error-${Date.now()}.png`),
          fullPage: false
        });
      } catch (_) {}
    }
    await updateMochiPostStatus(post.id, {
      status: 'FAILED',
      errorMessage: errMsg
    }).catch(() => {});
    workerState.lastError = errMsg;
    workerState.message = `Lỗi đăng bài: ${errMsg}`;
    throw err;
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
    postingRunning = false;
    workerState.running = false;
    workerState.postId = null;
    workerState.startedAt = null;
  }
}


async function validateMochiPostBeforeRun(postId) {
  if (postingRunning || scheduleBatchRunning) {
    throw new Error('Đang có phiên đăng hoặc lên lịch bài trên Group Facebook Mochi. Vui lòng đợi hoàn tất.');
  }
  if (loginContexts.fb || loginOpening.fb) {
    throw new Error('Cửa sổ "Đăng nhập Facebook Mochi" đang mở. Hãy đóng cửa sổ đó trước khi bấm đăng bài.');
  }
  const config = await loadMochiConfig();
  const fbGroupUrl = String(config.fbGroupUrl || '').trim();
  if (!fbGroupUrl || !/^https?:\/\//i.test(fbGroupUrl)) {
    throw new Error('Chưa nhập Link Group Facebook Mochi hợp lệ trong Mục 1 (Cấu hình).');
  }
  const post = await getMochiPostById(postId);
  if (!post) {
    throw new Error(`Không tìm thấy bài đăng Mochi với ID: ${postId}`);
  }
  const validImages = (post.images || []).filter((imgPath) => imgPath && fsSync.existsSync(imgPath));
  if (validImages.length === 0) {
    throw new Error('Bài đăng chưa có ảnh hợp lệ trên ổ đĩa. Vui lòng thêm 4–6 ảnh trước khi đăng.');
  }
  const caption = String(post.finalCaption || '').trim();
  if (!caption) {
    throw new Error('Nội dung bài đăng (caption) đang trống.');
  }
  return { config, post, validImages };
}

async function startMochiPostInBackground(postId) {
  await validateMochiPostBeforeRun(postId);
  postMochiToFacebookGroup(postId).catch((err) => {
    console.error('[mochi:post] Loi dang bai:', err && err.message ? err.message : err);
  });
  return {
    ok: true,
    started: true,
    postId,
    message: 'Đã bắt đầu đăng bài lên Group Facebook Mochi. Theo dõi tiến trình tại Mục 3.'
  };
}


// ==================== GIAI DOAN 2: QUET SHOP 1688 + LOC AI GEMINI + TAO DRAFT ====================

function randomBetween(minMs, maxMs) {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

async function humanPause(minMs = 2200, maxMs = 4500) {
  await new Promise((r) => setTimeout(r, randomBetween(minMs, maxMs)));
}

function normalize1688ImageUrl(rawUrl, stripWebp = true) {
  let u = String(rawUrl || '').trim();
  if (!u) return '';
  if (u.startsWith('//')) u = 'https:' + u;
  else if (!/^https?:\/\//i.test(u)) {
    if (u.startsWith('img/')) u = 'https://cbu01.alicdn.com/' + u;
    else return '';
  }
  // Bo hau to thumbnail 220x220 / 310x310 / _.webp de lay anh goc net nhat
  u = u.replace(/\.(?:\d{2,4}x\d{2,4}|summ|search)\.(jpg|jpeg|png|webp)$/i, '.$1');
  if (stripWebp) {
    u = u.replace(/\.jpg_\.webp$/i, '.jpg').replace(/\.png_\.webp$/i, '.png').replace(/\.jpeg_\.webp$/i, '.jpeg');
  }
  return u;
}

function build1688OfferlistUrl(rawShopUrl) {
  const trimmed = String(rawShopUrl || '').trim();
  if (!/^https?:\/\//i.test(trimmed)) return '';
  const u = new URL(trimmed);
  if (/\/page\/offerlist\.htm/i.test(u.pathname)) {
    if (!u.searchParams.get('sortType')) {
      u.searchParams.set('sortType', 'tradenumdown');
    }
    return u.href;
  }
  if (/detail\.1688\.com/i.test(u.hostname)) {
    return u.href;
  }
  return new URL('/page/offerlist.htm?sortType=tradenumdown', u.origin).href;
}

async function detect1688Block(page) {
  const res = await page
    .evaluate(() => {
      const isVis = (el) => {
        if (!el || !el.isConnected) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 10 && r.height > 10;
      };
      const url = window.location.href || '';
      const title = document.title || '';
      const bodyText = (document.body ? document.body.innerText : '').slice(0, 1500);
      const sliderSelectors = [
        '#nc_1_n1z',
        '.nc_iconfont',
        '.baxia-dialog',
        'iframe[src*="punish"]',
        'iframe[src*="baxia"]',
        'iframe[src*="captcha"]',
        '.J_MIDDLEWARE_FRAME_WIDGET'
      ];
      const matchedSelectors = [];
      for (const sel of sliderSelectors) {
        const nodes = Array.from(document.querySelectorAll(sel));
        if (nodes.some(isVis)) {
          matchedSelectors.push(sel);
        }
      }
      const hasSlider = matchedSelectors.length > 0;
      const isPunishUrl = /punish|sec\.1688|verify|captcha|baxia/i.test(url);
      const isLoginUrl = /login\.1688\.com|login\.taobao\.com|passport\.1688/i.test(url);
      const hasCaptchaText = /滑块|拖动滑块|人机验证|安全验证|访问验证/.test(bodyText);
      let reason = '';
      if (isLoginUrl) reason = '1688 yêu cầu đăng nhập lại';
      else if (hasSlider || isPunishUrl || hasCaptchaText) reason = '1688 hiện slider captcha / xác minh bảo mật';
      return {
        blocked: hasSlider || isPunishUrl || isLoginUrl || hasCaptchaText,
        isLogin: isLoginUrl,
        isCaptcha: hasSlider || isPunishUrl || hasCaptchaText,
        hasSlider,
        matchedSelector: matchedSelectors.join(', '),
        hasCaptchaText,
        isPunishUrl,
        isLoginUrl,
        reason,
        url,
        title
      };
    })
    .catch(() => ({ blocked: false, isLogin: false, isCaptcha: false, hasSlider: false, matchedSelector: '', hasCaptchaText: false, isPunishUrl: false, isLoginUrl: false, reason: '', url: '', title: '' }));

  if (res && res.blocked) {
    console.warn(
      `[mochi:1688:block] trigger: hasSlider=${res.hasSlider} matchedSelector="${res.matchedSelector || ''}" hasCaptchaText=${res.hasCaptchaText} isPunishUrl=${res.isPunishUrl} isLoginUrl=${res.isLoginUrl} url=${res.url}`
    );
  }
  return res;
}

async function callGeminiJsonRaw(modelName, apiKey, promptText, imagePart, temperature = 0.25) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 28000);

  const parts = [{ text: promptText }];
  if (Array.isArray(imagePart)) {
    for (const item of imagePart) {
      if (!item || typeof item !== 'object') continue;
      if (item.text) {
        parts.push({ text: String(item.text) });
      } else if (item.inlineData && item.inlineData.data) {
        parts.push({ inlineData: item.inlineData });
      } else if (item.mimeType && item.data) {
        parts.push({ inlineData: { mimeType: item.mimeType, data: item.data } });
      }
    }
  } else if (imagePart) {
    parts.push({ inlineData: imagePart });
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature
        }
      })
    });
    if (!res.ok) {
      const err = new Error(`HTTP_${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    const rawText = String(data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    if (!rawText) throw new Error('EMPTY_RESPONSE');
    const cleaned = rawText.replace(/^```(?:json)?|\```$/g, '').trim();
    return {
      parsed: JSON.parse(cleaned),
      usageMetadata: data && data.usageMetadata ? data.usageMetadata : null
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callGeminiJsonWithFallback(apiKey, promptText, imagePart = null, temperature = 0.25, contextLabel = '') {
  const now = Date.now();
  const models = Array.from(DEFAULT_GEMINI_MODELS_FALLBACK);
  const attempts = [];

  for (const modelName of models) {
    if (disabledGeminiModels.has(modelName)) continue;
    const cooldown = geminiCooldownUntil.get(modelName) || 0;
    if (cooldown > now) continue;
    const t0 = Date.now();
    markAiModelRunning(modelName, contextLabel);
    try {
      const resObj = await callGeminiJsonRaw(modelName, apiKey, promptText, imagePart, temperature);
      markAiModelSuccess(modelName, resObj.usageMetadata, Date.now() - t0);
      return { data: resObj.parsed, modelUsed: modelName, attempts };
    } catch (err) {
      markAiModelError(modelName, err);
      const status = err.status || 0;
      const reason = err.name === 'AbortError' ? 'TIMEOUT' : err.message || 'ERROR';
      attempts.push({ model: modelName, reason });
      if (status === 404) disabledGeminiModels.add(modelName);
      else if (status === 429) geminiCooldownUntil.set(modelName, Date.now() + 5 * 60 * 1000);
    }
  }

  for (const modelName of models) {
    if (disabledGeminiModels.has(modelName)) continue;
    if (attempts.some((a) => a.model === modelName)) continue;
    const t0 = Date.now();
    markAiModelRunning(modelName, contextLabel);
    try {
      const resObj = await callGeminiJsonRaw(modelName, apiKey, promptText, imagePart, temperature);
      markAiModelSuccess(modelName, resObj.usageMetadata, Date.now() - t0);
      return { data: resObj.parsed, modelUsed: modelName, attempts };
    } catch (err) {
      markAiModelError(modelName, err);
      attempts.push({ model: modelName, reason: err.message || 'ERROR' });
    }
  }

  const summary = attempts.map((a) => `${a.model}:${a.reason}`).join(', ');
  throw new Error(`Tất cả model Gemini đều thất bại (${summary || 'no attempts'}).`);
}

function parseOfferListFromModulePayload(payload) {
  const content = payload && payload.data && payload.data.content ? payload.data.content : payload && payload.data ? payload.data : null;
  if (!content || typeof content !== 'object') return [];

  let foundArray = null;
  const walk = (node, depth = 0) => {
    if (!node || depth > 5 || foundArray) return;
    if (Array.isArray(node) && node.length > 0 && node[0] && typeof node[0] === 'object') {
      const keys = Object.keys(node[0]);
      if (keys.some((k) => /^(id|offerId|itemId)$/i.test(k)) && keys.some((k) => /subject|title|offerPrice|handPrice|offerImages/i.test(k))) {
        foundArray = node;
        return;
      }
    }
    if (typeof node === 'object') {
      for (const v of Object.values(node)) walk(v, depth + 1);
    }
  };
  walk(content);
  if (!foundArray) return [];

  const out = [];
  for (const item of foundArray) {
    const offerId = String(item.id || item.offerId || item.itemId || '').trim();
    if (!offerId || !/^\d+$/.test(offerId)) continue;
    const subject = String(item.subject || item.title || '').trim();
    const offerPrice = parseFloat(item.offerPrice || item.originalPrice || item.consignPrice || 0);
    const handPrice = parseFloat(item.handPrice || 0);
    // Uu tien gia si chuan offerPrice (tranh gia nguoi moi handPrice/新人价 lam hut COST)
    const priceNdt = Number.isFinite(offerPrice) && offerPrice > 0
      ? offerPrice
      : (Number.isFinite(handPrice) && handPrice > 0 ? handPrice : 0);

    const coverImages = [];
    let thumbUrl = '';
    if (Array.isArray(item.offerImages)) {
      for (const imgObj of item.offerImages) {
        const rawThumb = imgObj && (imgObj.size310x310ImageURI || imgObj.size230x230ImageURI || imgObj.imageURI);
        if (!thumbUrl && rawThumb) {
          let t = String(rawThumb).trim();
          if (t.startsWith('//')) t = 'https:' + t;
          else if (t.startsWith('img/')) t = 'https://cbu01.alicdn.com/' + t;
          if (/^https?:\/\//i.test(t)) thumbUrl = t;
        }
        const uri = imgObj && (imgObj.imageURI || imgObj.size310x310ImageURI || imgObj.size230x230ImageURI);
        const normUrl = normalize1688ImageUrl(uri, true);
        if (normUrl && !coverImages.includes(normUrl)) coverImages.push(normUrl);
      }
    }

    out.push({
      offerId,
      title: subject,
      priceNdt,
      handPrice: Number.isFinite(handPrice) ? handPrice : 0,
      salesText: String(item.vagueSaleQuantity || item.bookedCount || '').trim(),
      bookedCount: Number(item.bookedCount || 0) || 0,
      thirtySales: Number(item.thirtySaleQuantity || 0) || 0,
      thumbUrl,
      coverImages,
      detailUrl: `https://detail.1688.com/offer/${offerId}.html`
    });
  }
  return out;
}

const MOCHI_MAX_PAGES_PER_SHOP = 10;

async function collectPaginatedUniqueOffers({
  fetchPageOffers,
  isExcludedFn = null,
  limitPerShop = 15,
  maxPagesPerShop = MOCHI_MAX_PAGES_PER_SHOP,
  shouldStopFn = null
} = {}) {
  const safeLimit = Math.min(500, Math.max(1, Math.floor(Number(limitPerShop) || 15)));
  const safeMaxPages = Math.min(20, Math.max(1, Math.floor(Number(maxPagesPerShop) || MOCHI_MAX_PAGES_PER_SHOP)));
  const newOffers = [];
  const seenOfferIds = new Set();
  let totalScannedCount = 0;
  let skippedDupCount = 0;
  let pagesVisited = 0;
  let stopReason = 'COMPLETED';

  for (let pageNum = 1; pageNum <= safeMaxPages; pageNum++) {
    if (typeof shouldStopFn === 'function' && shouldStopFn()) {
      stopReason = 'STOPPED_BY_USER';
      break;
    }

    const pageRes = await fetchPageOffers(pageNum);
    pagesVisited = pageNum;
    const pageOffers = Array.isArray(pageRes && pageRes.offers) ? pageRes.offers : [];
    const hasNextPage = Boolean(pageRes && pageRes.hasNextPage);

    let addedRawThisPage = 0;
    for (const o of pageOffers) {
      const oid = String(o && o.offerId ? o.offerId : '').trim();
      if (!oid || seenOfferIds.has(oid)) continue;
      seenOfferIds.add(oid);
      addedRawThisPage += 1;
      totalScannedCount += 1;

      const excluded = typeof isExcludedFn === 'function' ? Boolean(isExcludedFn(o)) : false;
      if (excluded) {
        skippedDupCount += 1;
        continue;
      }

      newOffers.push(o);
      if (newOffers.length >= safeLimit) {
        stopReason = 'QUOTA_REACHED';
        break;
      }
    }

    if (newOffers.length >= safeLimit) {
      stopReason = 'QUOTA_REACHED';
      break;
    }
    if (addedRawThisPage === 0) {
      stopReason = 'NO_NEW_ITEMS_ON_PAGE';
      break;
    }
    if (!hasNextPage) {
      stopReason = 'NO_NEXT_PAGE';
      break;
    }
    if (pageNum >= safeMaxPages) {
      stopReason = 'MAX_PAGES_REACHED';
      break;
    }
  }

  return {
    newOffers,
    totalScannedCount,
    skippedDupCount,
    pagesVisited,
    stopReason
  };
}

async function extractDomOffersFromShopPage(page) {
  const domOffers = await page
    .evaluate(() => {
      const clean = (s, max = 200) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
      const links = Array.from(document.querySelectorAll('a[href*="detail.1688.com/offer/"], a[href*="/offer/"]'));
      const seen = new Set();
      const out = [];
      for (const a of links) {
        const href = a.href || a.getAttribute('href') || '';
        const m = href.match(/offer\/(\d+)\.html/);
        if (!m || seen.has(m[1])) continue;
        seen.add(m[1]);
        let card = a;
        for (let up = 0; up < 5 && card.parentElement; up++) {
          const txt = clean(card.innerText, 260);
          if (card.querySelector('img') && /[¥￥]\s*\d/.test(txt) && txt.length > 8 && txt.length < 320) break;
          card = card.parentElement;
        }
        const txt = clean(card.innerText, 260);
        const priceMatch = txt.match(/[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/);
        const salesMatch = txt.match(/已售\s*([0-9.]+万?\+?)/);
        const img = card.querySelector('img');
        const rawImg = img ? (img.getAttribute('src') || img.getAttribute('data-src') || '') : '';
        out.push({
          offerId: m[1],
          title: txt.replace(/[¥￥].*$/, '').trim(),
          priceNdt: priceMatch ? parseFloat(priceMatch[1].replace(/\s+/g, '')) : 0,
          salesText: salesMatch ? salesMatch[1] : '',
          bookedCount: 0,
          thirtySales: 0,
          thumbUrl: rawImg,
          coverImages: rawImg ? [rawImg] : [],
          detailUrl: `https://detail.1688.com/offer/${m[1]}.html`
        });
      }
      return out;
    })
    .catch(() => []);

  for (const item of domOffers) {
    let t = String(item.thumbUrl || '').trim();
    if (t.startsWith('//')) t = 'https:' + t;
    item.thumbUrl = /^https?:\/\//i.test(t) ? t : '';
    item.coverImages = (item.coverImages || []).map((u) => normalize1688ImageUrl(u, true)).filter(Boolean);
  }
  return domOffers;
}

async function findAndClick1688NextPage(page, currentPageNum) {
  await page
    .evaluate(() => {
      window.scrollTo(0, Math.floor(document.body.scrollHeight * 0.85));
    })
    .catch(() => {});
  await humanPause(700, 1200);

  const nextSelectors = [
    'a.fui-next:not(.fui-next-disabled)',
    'button.next-next:not([disabled]):not(.next-disabled)',
    'button[aria-label*="下一页"]:not([disabled])',
    '[class*="pagination"] [class*="next"]:not([class*="disabled"]):not([disabled])',
    '[class*="pager"] [class*="next"]:not([class*="disabled"]):not([disabled])',
    'a:has-text("下一页")',
    'button:has-text("下一页")',
    'a:has-text("Next")',
    'button:has-text("Next")'
  ];

  for (const sel of nextSelectors) {
    try {
      const loc = page.locator(sel).first();
      if ((await loc.count()) === 0) continue;
      if (!(await loc.isVisible().catch(() => false))) continue;
      const isDisabled = await loc
        .evaluate((el) => {
          const cls = String(el.className || '').toLowerCase();
          const ariaDis = String(el.getAttribute('aria-disabled') || '').toLowerCase();
          return Boolean(el.disabled) || ariaDis === 'true' || cls.includes('disabled') || cls.includes('disable');
        })
        .catch(() => true);
      if (isDisabled) continue;
      await loc.scrollIntoViewIfNeeded().catch(() => {});
      await loc.click({ timeout: 5000 });
      return true;
    } catch (_) {}
  }

  // Fallback: tim nut so trang (currentPageNum + 1) trong thanh phan trang
  const nextNumStr = String(currentPageNum + 1);
  try {
    const clickedNum = await page.evaluate((targetPage) => {
      const containers = document.querySelectorAll('[class*="pagination"], [class*="pager"], .fui-paging');
      for (const box of containers) {
        const btns = box.querySelectorAll('a, button');
        for (const el of btns) {
          if (String(el.textContent || '').trim() === targetPage) {
            const cls = String(el.className || '').toLowerCase();
            if (el.disabled || cls.includes('disabled') || cls.includes('current') || cls.includes('active')) continue;
            el.scrollIntoView({ block: 'center' });
            el.click();
            return true;
          }
        }
      }
      return false;
    }, nextNumStr);
    if (clickedNum) return true;
  } catch (_) {}

  return false;
}

async function scanSingle1688ShopList(page, shopUrl, limitPerShop, options = {}) {
  const offerlistUrl = build1688OfferlistUrl(shopUrl);
  if (!offerlistUrl) throw new Error(`Link shop 1688 không hợp lệ: ${shopUrl}`);

  const exclusionSet = options && options.exclusionSet ? options.exclusionSet : null;
  const maxPagesPerShop = Math.min(20, Math.max(1, Math.floor(Number(options && options.maxPagesPerShop) || MOCHI_MAX_PAGES_PER_SHOP)));
  const returnMeta = Boolean(options && options.returnMeta);

  let pageOfferBuffer = new Map();
  let detectedShopName = '';
  const onResponse = async (res) => {
    const u = res.url();
    if (!/moduleasyncservice/i.test(u) || res.status() !== 200) return;
    try {
      const txt = await res.text();
      const trimmed = txt.trim();
      const jsonStr = trimmed.startsWith('{')
        ? trimmed
        : trimmed.replace(/^\s*[^(]*\(/, '').replace(/\)\s*;?\s*$/, '');
      const parsed = JSON.parse(jsonStr);
      const list = parseOfferListFromModulePayload(parsed);
      for (const item of list) {
        if (!pageOfferBuffer.has(item.offerId)) {
          pageOfferBuffer.set(item.offerId, item);
        }
      }
    } catch (_) {}
  };

  page.on('response', onResponse);
  let result;
  try {
    result = await collectPaginatedUniqueOffers({
      limitPerShop,
      maxPagesPerShop,
      shouldStopFn: () => scanStopRequested,
      isExcludedFn: exclusionSet && exclusionSet.enabled !== false
      ? (o) => {
          const chk = isOfferExcluded(o, exclusionSet);
          if (chk.excluded) {
            const oid = (o && (o.offerId || o.detailUrl)) || 'unknown';
            const datePart = chk.matchedDate ? ` ngày ${chk.matchedDate}` : '';
            console.log(`[mochi:scan] Bỏ qua mẫu ${oid} vì trùng bản ghi${datePart}, nằm trong ngưỡng ${exclusionSet.days} ngày (${chk.reason}).`);
          }
          return chk.excluded;
        }
      : null,
      fetchPageOffers: async (pageNum) => {
        pageOfferBuffer = new Map();
        if (pageNum === 1) {
          await page.goto(offerlistUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
          await humanPause(3000, 4600);
          const rawTitle = await page.title().catch(() => '');
          const cleanedName = String(rawTitle || '')
            .replace(/[-–—|_\s]*(?:阿里巴巴|1688(?:\.com)?|首页|产品列表|全部商品|供应产品).*$/i, '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 60);
          if (cleanedName && !/^https?:\/\//i.test(cleanedName) && !/captcha|verify|验证|登录/i.test(cleanedName)) {
            detectedShopName = cleanedName;
          }
        } else {
          const clicked = await findAndClick1688NextPage(page, pageNum - 1);
          if (!clicked) {
            return { offers: [], hasNextPage: false };
          }
          await humanPause(2600, 4200);
        }

        const block1 = await detect1688Block(page);
        if (block1.blocked) {
          const err = new Error(block1.reason || '1688 yêu cầu xác minh captcha/đăng nhập.');
          err.code = 'MOCHI_1688_CAPTCHA';
          err.blockInfo = block1;
          throw err;
        }

        // Cuon nhe tu nhien de trigger lazy-load
        await page.mouse.wheel(0, randomBetween(450, 750)).catch(() => {});
        await humanPause(1200, 2000);

        const block2 = await detect1688Block(page);
        if (block2.blocked) {
          const err = new Error(block2.reason || '1688 yêu cầu xác minh captcha/đăng nhập.');
          err.code = 'MOCHI_1688_CAPTCHA';
          err.blockInfo = block2;
          throw err;
        }

        if (pageOfferBuffer.size === 0) {
          const domOffers = await extractDomOffersFromShopPage(page);
          for (const item of domOffers) {
            if (!pageOfferBuffer.has(item.offerId)) pageOfferBuffer.set(item.offerId, item);
          }
        }

        const offers = Array.from(pageOfferBuffer.values());
        if (typeof options.onPageProgress === 'function') {
          options.onPageProgress({ pageNum, pageOfferCount: offers.length });
        }
        return { offers, hasNextPage: offers.length > 0 };
      }
    });
  } finally {
    page.off('response', onResponse);
  }

  if (returnMeta) {
    return { ...result, shopName: detectedShopName };
  }
  return result.newOffers;
}

const MOCHI_AI_MIN_PASS_SCORE = 70;

function filterScoredOffersByCriteria(offers = [], aiData = null, topCount = 2, minScore = MOCHI_AI_MIN_PASS_SCORE) {
  const list = Array.isArray(offers) ? offers : [];
  if (!list.length) {
    return { picks: [], rejectedCount: 0, rejectedDetails: [] };
  }
  const safeTop = Math.min(Math.max(1, Number(topCount) || 2), Math.min(20, list.length));
  const safeMinScore = Number.isFinite(Number(minScore)) ? Number(minScore) : MOCHI_AI_MIN_PASS_SCORE;

  if (!aiData || typeof aiData !== 'object') {
    return { picks: [], rejectedCount: list.length, rejectedDetails: [] };
  }

  const rawPicks = Array.isArray(aiData.picks)
    ? aiData.picks
    : Array.isArray(aiData.items)
    ? aiData.items
    : [];
  const byId = new Map(list.map((o) => [String(o.offerId), o]));
  const passedCandidates = [];
  const rejectedDetails = [];
  const seenIds = new Set();

  for (const p of rawPicks) {
    if (!p || typeof p !== 'object') continue;
    const id = String(p.id || '').trim();
    if (!id || seenIds.has(id) || !byId.has(id)) continue;
    seenIds.add(id);

    const hasScore = p.score !== undefined && p.score !== null && p.score !== '';
    const scoreNum = hasScore ? Number(p.score) : NaN;
    const passFlag = p.passCriteria === true;
    const reason = String(p.reason || '').trim();

    // Cong chan cung: BAT BUOC passCriteria === true VA score hop le >= 70 (khong fallback 75, khong nhat bai rot)
    if (!passFlag || !Number.isFinite(scoreNum) || scoreNum < safeMinScore) {
      const offerObj = byId.get(id);
      rejectedDetails.push({
        id,
        title: offerObj ? String(offerObj.title || '').trim() : '',
        passCriteria: passFlag,
        score: Number.isFinite(scoreNum) ? scoreNum : null,
        reason
      });
      continue;
    }

    passedCandidates.push({
      offer: byId.get(id),
      passCriteria: true,
      score: scoreNum,
      isFullSet: typeof p.isFullSet === 'boolean' ? p.isFullSet : null,
      reason
    });
  }

  passedCandidates.sort((a, b) => b.score - a.score);
  const picks = passedCandidates.slice(0, safeTop);
  const rejectedCount = Math.max(0, list.length - picks.length);

  return { picks, rejectedCount, rejectedDetails };
}

const MOCHI_AI_SCORE_BATCH_SIZE = 5;

async function downloadOfferThumbnailForScore(ctx, offer) {
  const candidates = [];
  if (offer && offer.thumbUrl) candidates.push(String(offer.thumbUrl).trim());
  if (offer && Array.isArray(offer.coverImages) && offer.coverImages[0]) {
    candidates.push(String(offer.coverImages[0]).trim());
  }
  const uniqUrls = Array.from(new Set(candidates.filter((u) => /^https?:\/\//i.test(u))));
  const MAX_THUMB_BYTES = 1500 * 1024;

  for (const u of uniqUrls) {
    try {
      if (ctx && ctx.request && typeof ctx.request.get === 'function') {
        const resp = await ctx.request.get(u, {
          timeout: 12000,
          headers: { Referer: 'https://detail.1688.com/' }
        });
        if (!resp.ok()) continue;
        const ct = String(resp.headers()['content-type'] || '').toLowerCase();
        if (ct && !ct.includes('image') && !ct.includes('octet-stream')) continue;
        const buf = await resp.body();
        if (buf && buf.length >= 1500 && buf.length <= MAX_THUMB_BYTES) {
          return { mimeType: ct.split(';')[0] || 'image/jpeg', data: buf.toString('base64') };
        }
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        try {
          const resp = await fetch(u, {
            signal: controller.signal,
            headers: { Referer: 'https://detail.1688.com/' }
          });
          if (!resp.ok) continue;
          const ct = String(resp.headers.get('content-type') || '').toLowerCase();
          if (ct && !ct.includes('image') && !ct.includes('octet-stream')) continue;
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf && buf.length >= 1500 && buf.length <= MAX_THUMB_BYTES) {
            return { mimeType: ct.split(';')[0] || 'image/jpeg', data: buf.toString('base64') };
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (_) {}
  }
  return null;
}

function formatRejectedOfferLogLines(shopNumber, rejectedDetails = [], maxLines = 20) {
  const list = Array.isArray(rejectedDetails) ? rejectedDetails : [];
  const cap = Math.max(1, Number(maxLines) || 20);
  const lines = [];
  for (const item of list.slice(0, cap)) {
    const id = String((item && item.id) || '').trim() || '?';
    const passVal = item && item.passCriteria === true ? 'true' : 'false';
    const scoreVal = item && item.score !== null && item.score !== undefined ? String(item.score) : 'null';
    const shortTitle = String((item && item.title) || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const shortReason = String((item && item.reason) || 'Không đạt tiêu chí / không được AI chọn').replace(/\s+/g, ' ').trim().slice(0, 120);
    lines.push(
      `[mochi:ai-reject] Shop ${shopNumber} | id=${id} | pass=${passVal} | score=${scoreVal} | title="${shortTitle}" | reason="${shortReason}"`
    );
  }
  if (list.length > cap) {
    lines.push(`[mochi:ai-reject] Shop ${shopNumber} | ... và ${list.length - cap} mẫu bị loại khác`);
  }
  return lines;
}

async function score1688OffersWithGemini(offers, criteria, apiKey, topCount = 2, contextLabel = '', options = {}) {
  if (!Array.isArray(offers) || !offers.length) {
    return { picks: [], modelUsed: '', rejectedCount: 0, rejectedDetails: [], batchesRun: 0, error: '' };
  }
  const safeTop = Math.min(Math.max(1, Number(topCount) || 2), Math.min(20, offers.length));
  const enableEarlyStop = options.earlyStop !== false && Number(topCount) > 0;
  const shopTag = options.shopIndex ? `Shop ${options.shopIndex}: ` : '';
  const batchSize = Math.min(8, Math.max(1, Math.floor(Number(options.batchSize) || MOCHI_AI_SCORE_BATCH_SIZE)));

  const userCriteria =
    String(criteria || '').trim() ||
    'Sản phẩm đẹp, dễ bán, bán chạy, giá sỉ hợp lý cho khách order trong Group Mochi';

  const batches = [];
  for (let i = 0; i < offers.length; i += batchSize) {
    batches.push(offers.slice(i, i + batchSize));
  }

  const allPassedById = new Map();
  const allRejectedDetails = [];
  const batchErrors = [];
  let lastModelUsed = '';
  let batchesRun = 0;
  let earlyStopped = false;

  for (let bIdx = 0; bIdx < batches.length; bIdx++) {
    if (scanStopRequested) break;
    const batch = batches[bIdx];
    batchesRun += 1;

    const compact = batch.map((o, i) => {
      const rawTitle = String(o.rawTitle || o.originalTitle || o.cnTitle || '').trim();
      return {
        idx: i + 1,
        id: o.offerId,
        title: o.title,
        ...(rawTitle && rawTitle !== o.title ? { rawTitle } : {}),
        priceNdt: o.priceNdt,
        sales: o.salesText || String(o.bookedCount || 0),
        sales30d: o.thirtySales || 0
      };
    });

    // Tai anh bia thumbnail cho tung mau trong batch (loi anh nao bo qua rieng anh do, giu nguyen text)
    const mediaParts = [];
    const thumbFn =
      typeof options.thumbDownloader === 'function'
        ? options.thumbDownloader
        : options.ctx
        ? (o) => downloadOfferThumbnailForScore(options.ctx, o)
        : null;
    if (thumbFn) {
      const downloaded = await Promise.all(
        batch.map((o) =>
          Promise.resolve()
            .then(() => thumbFn(o))
            .catch(() => null)
        )
      );
      for (let i = 0; i < batch.length; i++) {
        const img = downloaded[i];
        if (img && img.data) {
          mediaParts.push({
            text: `Ảnh #${i + 1} tương ứng sản phẩm #${i + 1} (id: ${batch[i].offerId}):`
          });
          mediaParts.push({
            inlineData: {
              mimeType: img.mimeType || 'image/jpeg',
              data: img.data
            }
          });
        }
      }
    }

    const hasImagesHint = mediaParts.length > 0
      ? 'Mỗi sản phẩm có kèm ảnh bìa được đánh số tương ứng ("Ảnh #1" khớp sản phẩm idx=1, "Ảnh #2" khớp idx=2...). Hãy QUAN SÁT TRỰC TIẾP ẢNH kết hợp tiêu đề gốc/hiển thị để đánh giá chính xác.'
      : 'Đối chiếu cả tiêu đề hiển thị "title" lẫn tiêu đề gốc "rawTitle" (nếu có) để đánh giá.';

    const promptText = [
      'Bạn là chuyên gia kiểm duyệt và chọn nguồn hàng 1688 cho shop "Mochi" tại Việt Nam.',
      'LUẬT BẮT BUỘC — TIÊU CHÍ SẢN PHẨM DO NGƯỜI DÙNG QUY ĐỊNH (đọc kỹ toàn bộ yêu cầu PHẢI CÓ và LOẠI TRỪ dưới đây):',
      '"""',
      userCriteria,
      '"""',
      '',
      `Hãy kiểm tra ĐẦY ĐỦ TỪNG sản phẩm trong danh sách ${compact.length} sản phẩm 1688 bên dưới. ${hasImagesHint}`,
      'Chỉ trả về DUY NHẤT JSON hợp lệ đúng định dạng (trả kết quả cho TẤT CẢ sản phẩm trong danh sách để ghi nhận rõ lý do đạt hoặc loại):',
      '{"picks":[{"id":"offerId","passCriteria":true,"score":88,"isFullSet":false,"reason":"Lý do ngắn gọn bằng tiếng Việt theo đúng tiêu chí"}]}',
      'Quy tắc bắt buộc:',
      '- id PHẢI khớp chính xác trường "id" trong danh sách đầu vào.',
      '- passCriteria: boolean bắt buộc (true hoặc false).',
      '- Nếu sản phẩm vi phạm BẤT KỲ mục LOẠI TRỪ nào hoặc KHÔNG đáp ứng yêu cầu PHẢI CÓ trong tiêu chí của người dùng -> BẮT BUỘC đặt "passCriteria": false và "score" < 50.',
      '- CHỈ đặt "passCriteria": true và "score" >= 70 cho sản phẩm thực sự đạt đầy đủ tiêu chí người dùng.',
      '- KHÔNG cố chọn sản phẩm không đạt để lấp số lượng. Nếu không có sản phẩm nào đạt, đặt passCriteria: false cho tất cả.',
      '- isFullSet: true nếu sản phẩm bán nguyên bộ/set nhiều món (vd 套装, 两件套, 三件套...), false nếu bán lẻ 1 món.',
      'Danh sách sản phẩm:',
      JSON.stringify(compact)
    ].join('\n');

    const batchLabel =
      batches.length > 1
        ? `${contextLabel || 'Chấm điểm AI'} (lô ${bIdx + 1}/${batches.length})`
        : contextLabel;

    try {
      const res =
        typeof options.geminiCaller === 'function'
          ? await options.geminiCaller(promptText, mediaParts, bIdx)
          : await callGeminiJsonWithFallback(apiKey, promptText, mediaParts.length ? mediaParts : null, 0.2, batchLabel);
      const data = res && res.data !== undefined ? res.data : res;
      if (res && res.modelUsed) lastModelUsed = res.modelUsed;
      const filtered = filterScoredOffersByCriteria(batch, data, batch.length, MOCHI_AI_MIN_PASS_SCORE);
      for (const pk of filtered.picks) {
        if (!allPassedById.has(pk.offer.offerId)) {
          allPassedById.set(pk.offer.offerId, pk);
        }
      }
      const seenRejectedIds = new Set(filtered.rejectedDetails.map((r) => r.id));
      for (const r of filtered.rejectedDetails) {
        allRejectedDetails.push(r);
      }
      // Ghi nhan cac mau trong batch khong co trong picks lan rejectedDetails (AI bo qua khong tra ve)
      for (const o of batch) {
        if (!allPassedById.has(o.offerId) && !seenRejectedIds.has(o.offerId)) {
          allRejectedDetails.push({
            id: o.offerId,
            title: String(o.title || '').trim(),
            passCriteria: false,
            score: null,
            reason: 'AI không chọn / không trả về trong danh sách đạt'
          });
        }
      }

      // Co che dung som (Early Stop): da gom du so mau dat chuan >= safeTop thi ngung cham cac lo con lai
      if (enableEarlyStop && allPassedById.size >= safeTop && bIdx + 1 < batches.length) {
        earlyStopped = true;
        const earlyMsg = `${shopTag}đã đủ ${allPassedById.size}/${safeTop} mẫu đạt chuẩn tại lô ${bIdx + 1}/${batches.length} — dừng sớm để tiết kiệm token Gemini`;
        console.log(`[mochi:ai-score] ${earlyMsg}`);
        if (typeof options.onEarlyStop === 'function') {
          options.onEarlyStop({
            passedCount: allPassedById.size,
            targetCount: safeTop,
            batchIndex: bIdx + 1,
            totalBatches: batches.length,
            message: earlyMsg
          });
        }
        break;
      }
    } catch (err) {
      const shortErr = String((err && err.message) || err || 'AI_SCORE_ERROR').slice(0, 160);
      batchErrors.push(`Lô ${bIdx + 1}: ${shortErr}`);
      console.warn(`[mochi:ai-score] Loi goi Gemini / parse JSON lo ${bIdx + 1}/${batches.length} -> bo qua (khong fallback 75 diem):`, shortErr);
      for (const o of batch) {
        allRejectedDetails.push({
          id: o.offerId,
          title: String(o.title || '').trim(),
          passCriteria: false,
          score: null,
          reason: `Lỗi AI: ${shortErr}`
        });
      }
    }
  }

  const picks = Array.from(allPassedById.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, safeTop);
  const rejectedCount = Math.max(0, offers.length - picks.length);

  return {
    picks,
    modelUsed: lastModelUsed,
    rejectedCount,
    rejectedDetails: allRejectedDetails,
    batchesRun,
    totalBatches: batches.length,
    earlyStopped,
    error: batchErrors.join('; ')
  };
}

function formatNormalizedSizes(rawSizeList) {
  const numericSizes = new Set();
  const letterSizes = [];
  const letterSeen = new Set();
  const LETTER_ORDER = ['NB', 'NEWBORN', 'XXS', 'XS', 'S', 'M', 'L', 'XL', '2XL', 'XXL', '3XL', 'XXXL', '4XL', 'FREESIZE', 'F'];

  for (const item of rawSizeList || []) {
    let s = String(item || '').replace(/\s+/g, ' ').trim();
    if (!s) continue;
    // Loai bo chuoi ton kho / gia tien / thong tin khong phai size
    if (/tồn\s*kho|ton\s*kho|stock|库存|可售|sold|已售|起批/i.test(s)) continue;
    s = s
      .replace(/(?:CN)?[¥￥]\s*\d+(?:\s*\.\s*\d{1,2})?/gi, '')
      .replace(/[₫]\s*\d{1,3}(?:[,.]\d{3})+|\d{1,3}(?:[,.]\d{3})+\s*(?:VND|đ)/gi, '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s || s.length > 35) continue;

    // 1. Kiem tra size so chieu cao tre em hop le (chi giu trong khoang 50..170)
    const numMatch = s.match(
      /^(?:(?:size|sz|cỡ|co|码|号)\s*[:：\-]?\s*)?(\d{1,4})(?:\s*(?:cm|码|mã|ma|size|sz|号|cỡ|yards?|y|码数))?$/i
    );
    if (numMatch) {
      const n = Number(numMatch[1]);
      if (Number.isInteger(n) && n >= 50 && n <= 170) {
        numericSizes.add(n);
      }
      continue;
    }

    // Truong hop dai size dang "90-140" hoac "90/100"
    const rangeMatch = s.match(/^(?:(?:size|sz|cỡ)\s*)?(\d{2,3})\s*[-~–\/]\s*(\d{2,3})(?:\s*(?:cm|码|mã|size))?$/i);
    if (rangeMatch) {
      const a = Number(rangeMatch[1]);
      const b = Number(rangeMatch[2]);
      if (a >= 50 && a <= 170) numericSizes.add(a);
      if (b >= 50 && b <= 170) numericSizes.add(b);
      continue;
    }

    // 2. Kiem tra size chu chuan (NB, S, M, L, XL, 2XL, 3XL...)
    const normLetter = s.replace(/^(?:size|sz|cỡ)\s*[:：\-]?\s*/i, '').replace(/\s+/g, '').toUpperCase();
    if (LETTER_ORDER.includes(normLetter)) {
      const canonical = normLetter === 'XXL' ? '2XL' : normLetter === 'XXXL' ? '3XL' : normLetter;
      if (!letterSeen.has(canonical)) {
        letterSeen.add(canonical);
        letterSizes.push(canonical);
      }
    }
  }

  if (numericSizes.size > 0) {
    const nums = Array.from(numericSizes).sort((a, b) => a - b);
    if (nums.length >= 2) {
      return `${nums[0]} - ${nums[nums.length - 1]}`;
    }
    return String(nums[0]);
  }

  if (letterSizes.length > 0) {
    letterSizes.sort((a, b) => LETTER_ORDER.indexOf(a) - LETTER_ORDER.indexOf(b));
    return letterSizes.join(', ');
  }

  return '';
}

async function extractSizeFromChartImageWithGemini(apiKey, imgBuf, mimeType) {
  if (!apiKey || !Buffer.isBuffer(imgBuf) || !imgBuf.length) return '';
  const promptText = [
    'Xem ảnh sản phẩm/bảng size đính kèm.',
    'Nếu ảnh có bảng size quần áo trẻ em (ví dụ 80-130, 90-140, S/M/L...), hãy trích xuất ngắn gọn dải size.',
    'Nếu ảnh KHÔNG có bảng size rõ ràng, trả về {"sizeText": ""}.',
    'Chỉ trả về JSON: {"sizeText": "..."}'
  ].join('\n');
  try {
    const { data } = await callGeminiJsonWithFallback(
      apiKey,
      promptText,
      { mimeType: mimeType || 'image/jpeg', data: imgBuf.toString('base64') },
      0.1
    );
    return String(data && data.sizeText ? data.sizeText : '').trim().slice(0, 80);
  } catch (_) {
    return '';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDecoyOrAccessoryName(variantName = '') {
  const raw = String(variantName || '').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  return (
    /袜子?|中筒袜|长筒袜|连裤袜|发卡|发夹|发带|发箍|头绳|头饰|胸针|配饰|腰带|皮带|小包|挎包|斜挎包|挂件|挂饰|单帽|帽子|围巾|补差价|差价|运费|邮费|补拍|定金|押金|拍前联系|联系客服|专拍链接|赠品/i.test(
      raw
    ) ||
    /(?:^|[\s\-\/,+（(【\[])(?:tất|vớ|kẹp\s*tóc|băng\s*đô|cài\s*tóc|dây\s*lưng|thắt\s*lưng|túi\s*nhỏ|phụ\s*kiện|phí\s*ship|bù\s*ship|đặt\s*cọc|socks?|hair\s*(?:clip|pin|band|tie)|headband|belt|pouch|brooch|accessory|accessories|shipping\s*fee|deposit)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    )
  );
}

function classify1688SplitPiece(variantName = '') {
  const raw = String(variantName || '').replace(/\s+/g, ' ').trim();
  if (!raw) return { category: 'OTHER', label: '' };

  const hasVestKw =
    /马甲|背心|坎肩/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:áo\s*gile|gile|ghi[\s-]?lê|vest|gilet|waistcoat)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasOuterKw =
    /外套|夹克|大衣|风衣|棉服|羽绒服|羊羔毛|开衫/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:áo\s*khoác|khoác|jacket|coat|outerwear|cardigan|fleece\s*(?:jacket|coat))(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasInnerTopKw =
    /打底衫|打底衣|内搭|保暖内衣|打底上衣|高领打底|秋衣/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:áo\s*(?:mặc\s*)?trong|áo\s*giữ\s*nhiệt|áo\s*lót|inner(?:\s*(?:top|shirt|wear))?|base\s*(?:layer|shirt|top)|bottoming(?:\s*shirt)?|undershirt|thermal(?:\s*(?:top|shirt))?)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasSweaterKw =
    /毛衣|针织衫|毛织衫|打底毛衣/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:áo\s*len|sweater|knitwear|pullover)(?=$|[\s\-\/,+）)】\]])/iu.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])len(?=$|[\s\-\/,+）)】\]])/iu.test(raw);
  const hasTopKw =
    hasVestKw ||
    hasOuterKw ||
    hasInnerTopKw ||
    hasSweaterKw ||
    /上衣|卫衣|衬衫|衬衣|T恤|罩衫/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:áo|sweatshirt|hoodie|top|shirt|blouse|tee|t[\s-]?shirt)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasPantsKw =
    /喇叭裤|阔腿裤|牛仔裤|休闲裤|卫裤|打底裤|工装裤|运动裤|背带裤|哈伦裤|西装裤|短裤|长裤|五分裤|七分裤|九分裤|裤子|裤/i.test(
      raw
    ) ||
    /(?:^|[\s\-\/,+（(【\[])(?:quần|sweatpants|flared\s*pants|wide[\s-]?leg\s*pants|pants|trousers|jeans|leggings|shorts)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasSkirtKw =
    /半身裙|百褶裙|连衣裙|背带裙|蛋糕裙|纱裙|短裙|长裙|裙子|裙/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:chân\s*váy|váy|pleated\s*skirt|suspender\s*skirt|princess\s*dress|skirt|dress)(?=$|[\s\-\/,+）)】\]])/iu.test(
      raw
    );
  const hasRomperKw =
    /哈衣|爬服|连体衣|背带裤/i.test(raw) ||
    /(?:^|[\s\-\/,+（(【\[])(?:yếm|body\s*suit|bodysuit|romper|jumpsuit|overalls)(?=$|[\s\-\/,+）)】\]])/iu.test(raw);

  // 1. Nhan dien rieng nhom Ca bo san (FULLSET) de khong ghep nham vao nhom mon le
  const hasExplicitFullsetKw =
    /套装|两件套|二件套|三件套|四件套|五件套|[2-5]件套|全套|套组|整套|一套|上下装|full\s*set|cả\s*bộ|cả\s*set|nguyên\s*bộ|nguyên\s*set|set\s*bộ|bộ\s*đồ|set\s*[2-5]\s*món|bộ\s*[2-5]\s*món|two[\s-]?piece|2[\s-]?piece|3[\s-]?piece/i.test(
      raw
    ) ||
    /(?:^|[\s\-\/,+（(【\[])(?:set|suit|outfit)(?=$|[\s\-\/,+）)】\]])/iu.test(raw);
  const hasComboJoiner = /[+＋&]|配|加|kèm|(?:^|\s)và(?:$|\s)/iu.test(raw);
  if (
    hasExplicitFullsetKw ||
    (hasComboJoiner &&
      ((hasTopKw && (hasPantsKw || hasSkirtKw || hasRomperKw)) ||
        ((hasOuterKw || hasVestKw) && (hasSweaterKw || hasInnerTopKw))))
  ) {
    return { category: 'FULLSET', label: 'Fullset' };
  }

  // 2. Phu kien / bien the moi (tat, kep toc, tui nho, phi ship bu...)
  if (isDecoyOrAccessoryName(raw) && !hasTopKw && !hasPantsKw && !hasSkirtKw && !hasRomperKw) {
    return { category: 'DECOY', label: 'Phụ kiện' };
  }

  // 3. Uu tien Vay / Quan / Yem truoc Ao de tranh nham "针织半身裙", "Quần len", "毛衣裙" sang nhom Ao
  if (hasSkirtKw && !hasPantsKw) {
    return { category: 'SKIRT', label: 'Váy' };
  }
  if (hasRomperKw && !hasSkirtKw) {
    return { category: 'ROMPER', label: 'Yếm' };
  }
  if (hasPantsKw) {
    return { category: 'PANTS', label: 'Quần' };
  }
  if (hasSkirtKw) {
    return { category: 'SKIRT', label: 'Váy' };
  }
  if (hasVestKw) {
    return { category: 'VEST', label: 'Áo gile' };
  }
  if (hasOuterKw) {
    return { category: 'OUTERWEAR', label: 'Áo khoác' };
  }
  if (hasInnerTopKw) {
    return { category: 'INNER_TOP', label: 'Áo trong' };
  }
  if (hasSweaterKw) {
    return { category: 'SWEATER_INNER', label: 'Áo len' };
  }
  if (hasTopKw) {
    return { category: 'TOP', label: 'Áo' };
  }

  return { category: 'OTHER', label: '' };
}

function pickMainGroupInSplitCategory(groups = []) {
  if (!Array.isArray(groups) || !groups.length) return null;

  const clusterMap = new Map();
  for (const g of groups) {
    const key = g.repPrice.toFixed(2);
    if (!clusterMap.has(key)) {
      clusterMap.set(key, { price: g.repPrice, colorCount: 0, skuCount: 0, groups: [] });
    }
    const c = clusterMap.get(key);
    c.colorCount += 1;
    c.skuCount += g.skuCount;
    c.groups.push(g);
  }
  let clusters = Array.from(clusterMap.values());
  if (clusters.length >= 2) {
    const maxP = Math.max(...clusters.map((c) => c.price));
    const filtered = clusters.filter((c) => c.price > maxP * 0.75);
    if (filtered.length) clusters = filtered;
  }
  clusters.sort((a, b) => {
    if (b.colorCount !== a.colorCount) return b.colorCount - a.colorCount;
    if (b.skuCount !== a.skuCount) return b.skuCount - a.skuCount;
    return b.price - a.price;
  });

  const bestCluster = clusters[0];
  const repGroup = bestCluster.groups
    .slice()
    .sort((a, b) => b.skuCount - a.skuCount)[0];
  const itemsList = Array.isArray(repGroup.items) ? repGroup.items : [];
  const matchingItems = itemsList
    .filter((it) => Math.abs(it.price - bestCluster.price) <= 0.01)
    .sort((a, b) => (b.canBookCount || 0) - (a.canBookCount || 0));
  const representativeVariant =
    matchingItems[0] || repGroup.representativeVariant || itemsList[0] || null;

  return {
    price: Number(bestCluster.price.toFixed(2)),
    group: repGroup,
    skuCount: bestCluster.skuCount,
    representativeVariant
  };
}

function detect1688SplitSetFromGroups(colorGroups = [], costOptions = {}) {
  const categoryBuckets = new Map();
  const fullsetGroups = [];
  const decoyGroups = [];

  for (const g of colorGroups || []) {
    const cls = classify1688SplitPiece(g.color);
    if (cls.category === 'FULLSET') {
      fullsetGroups.push({ color: g.color, price: g.repPrice, skuCount: g.skuCount });
      continue;
    }
    if (cls.category === 'DECOY') {
      decoyGroups.push({ color: g.color, price: g.repPrice, skuCount: g.skuCount });
      continue;
    }
    if (cls.category === 'OTHER' || !(g.repPrice >= 8)) continue;
    if (!categoryBuckets.has(cls.category)) {
      categoryBuckets.set(cls.category, { category: cls.category, label: cls.label, groups: [] });
    }
    categoryBuckets.get(cls.category).groups.push(g);
  }

  // Ho tro moi to hop >= 2 nhom mon chinh khac nhau (Ao khoac + Ao len, Ao + Quan, Ao + Vay, Yem + Ao len...)
  const validBuckets = Array.from(categoryBuckets.values()).filter((b) => b.groups.length > 0);
  if (validBuckets.length < 2) {
    return { enabled: false, items: [], splitPricing: null, fullsetGroups, decoyGroups };
  }

  const items = [];
  for (const bucket of validBuckets) {
    const pick = pickMainGroupInSplitCategory(bucket.groups);
    if (!pick || !(pick.price >= 8)) continue;
    items.push({
      category: bucket.category,
      label: bucket.label,
      variantName: pick.group.color,
      baseNdt: pick.price,
      skuCount: pick.skuCount,
      variantIndex: pick.representativeVariant ? pick.representativeVariant.variantIndex : pick.group.variantIndex,
      variant: pick.representativeVariant || null
    });
  }

  if (items.length < 2) {
    return { enabled: false, items: [], splitPricing: null, fullsetGroups, decoyGroups };
  }

  const splitPricing = calculateMochiSplitPricing(items, {
    ship1688Ndt: 0,
    fullsetDiscountVnd: 10000,
    ...costOptions
  });
  const totalCny = Number(items.reduce((s, it) => s + Number(it.baseNdt || 0), 0).toFixed(2));
  return {
    enabled: Boolean(splitPricing && splitPricing.enabled),
    is_multi_piece_set: Boolean(splitPricing && splitPricing.enabled),
    piece_count: items.length,
    total_cny: totalCny,
    items,
    splitPricing,
    fullsetGroups,
    decoyGroups
  };
}

function analyze1688SkuVariants(rawVariants = [], fallbackPriceNdt = 0, headerBounds = {}, costOptions = {}) {
  const safeFallback =
    Number.isFinite(Number(fallbackPriceNdt)) && Number(fallbackPriceNdt) > 0
      ? Number(Number(fallbackPriceNdt).toFixed(2))
      : 0;

  const cleaned = (Array.isArray(rawVariants) ? rawVariants : [])
    .map((v, idx) => {
      const price = Number(v && v.price);
      if (!Number.isFinite(price) || price <= 0) return null;
      const color = String((v && (v.color || v.group || v.name)) || '').trim() || `Biến thể #${idx + 1}`;
      const size = String((v && v.size) || '').trim();
      const canBookRaw = v && v.canBookCount !== undefined && v.canBookCount !== null ? Number(v.canBookCount) : null;
      const canBookCount = Number.isFinite(canBookRaw) ? canBookRaw : null;
      const vIdxRaw = v && v.variantIndex !== undefined && v.variantIndex !== null ? Number(v.variantIndex) : null;
      return {
        color,
        variantName: color,
        variantIndex: Number.isInteger(vIdxRaw) && vIdxRaw >= 0 ? vIdxRaw : null,
        size,
        price: Number(price.toFixed(2)),
        canBookCount,
        variantImageUrl: String((v && (v.variantImageUrl || v.imageUrl)) || '').trim(),
        specId: String((v && v.specId) || '').trim(),
        rawKey: String((v && v.rawKey) || '').trim()
      };
    })
    .filter(Boolean);

  const hMin = Number(headerBounds && headerBounds.headerPriceMinNdt) || 0;
  const hMax = Number(headerBounds && headerBounds.headerPriceMaxNdt) || 0;

  if (!cleaned.length) {
    let fallbackMain = safeFallback;
    let fallbackPriceNote = '';
    if (hMax > 0 && hMin > 0 && hMax / hMin >= 1.4 && (fallbackMain <= 0 || fallbackMain <= hMin * 1.05)) {
      fallbackMain = Number(hMax.toFixed(2));
      fallbackPriceNote = `Bảo vệ chống hụt giá vốn: dải giá header ${hMin.toFixed(2)} - ${hMax.toFixed(2)} NDT, tự lấy ${fallbackMain.toFixed(2)} NDT`;
    }
    return {
      mainPrice: fallbackMain,
      hasBait: false,
      skippedBaitVariants: '',
      priceNote: fallbackPriceNote,
      preferredVariant: null,
      mainColors: [],
      baitColors: [],
      baitGroups: [],
      mainGroups: [],
      allGroups: [],
      distinctPriceCount: 0,
      splitSet: { enabled: false, items: [], splitPricing: null, fullsetGroups: [] },
      splitPricing: null
    };
  }

  // Uu tien bien the con hang (canBookCount > 0 hoac khong ro ton kho); neu tat ca het hang thi giu lai de khong mat gia
  const inStock = cleaned.filter((v) => v.canBookCount === null || v.canBookCount > 0);
  const working = inStock.length ? inStock : cleaned;

  // Gom nhom theo thuoc tinh Mau sac / Mau ma (color)
  const groupMap = new Map();
  for (const v of working) {
    if (!groupMap.has(v.color)) {
      groupMap.set(v.color, []);
    }
    groupMap.get(v.color).push(v);
  }

  const colorGroups = [];
  for (const [color, items] of groupMap.entries()) {
    const priceFreq = new Map();
    let minP = Infinity;
    let maxP = 0;
    for (const it of items) {
      const pk = it.price.toFixed(2);
      priceFreq.set(pk, (priceFreq.get(pk) || 0) + 1);
      if (it.price < minP) minP = it.price;
      if (it.price > maxP) maxP = it.price;
    }
    let repPrice = maxP;
    let bestFreq = -1;
    for (const [pk, cnt] of priceFreq.entries()) {
      const pNum = Number(pk);
      if (cnt > bestFreq || (cnt === bestFreq && pNum > repPrice)) {
        bestFreq = cnt;
        repPrice = pNum;
      }
    }
    const repImg = items.find((it) => it.variantImageUrl)?.variantImageUrl || '';
    const repIdxItem = items.find((it) => Number.isInteger(it.variantIndex));
    const repVariant =
      items
        .filter((it) => Math.abs(it.price - repPrice) <= 0.01)
        .sort((a, b) => (b.canBookCount || 0) - (a.canBookCount || 0))[0] ||
      items[0] ||
      null;
    colorGroups.push({
      color,
      repPrice: Number(repPrice.toFixed(2)),
      minPrice: Number(minP.toFixed(2)),
      maxPrice: Number(maxP.toFixed(2)),
      skuCount: items.length,
      variantImageUrl: repImg,
      variantIndex: repIdxItem ? repIdxItem.variantIndex : null,
      representativeVariant: repVariant,
      items
    });
  }

  const distinctPriceCount = new Set(colorGroups.map((g) => g.repPrice.toFixed(2))).size;
  const allGroupsSummary = colorGroups.map((g) => ({
    color: g.color,
    repPrice: g.repPrice,
    skuCount: g.skuCount,
    variantImageUrl: g.variantImageUrl,
    variantIndex: g.variantIndex,
    representativeVariant: g.representativeVariant
  }));

  // Kiem tra che do san pham ban tach mon (Ao + Quan / Ao + Vay) truoc bo loc bien the moi
  const splitDetection = detect1688SplitSetFromGroups(colorGroups, costOptions);
  if (splitDetection.enabled && splitDetection.splitPricing) {
    const preferredSplitItem = splitDetection.items
      .slice()
      .sort((a, b) => b.baseNdt - a.baseNdt)[0];
    const preferredVariant = (preferredSplitItem && preferredSplitItem.variant) || null;
    const mainPrice = Number(
      ((preferredSplitItem && preferredSplitItem.baseNdt) || splitDetection.items[0].baseNdt).toFixed(2)
    );
    const decoyList = Array.isArray(splitDetection.decoyGroups) ? splitDetection.decoyGroups : [];
    const skippedDecoys = decoyList.length
      ? 'Đã bỏ qua phụ kiện/biến thể mồi: ' +
        decoyList.map((g) => `${g.color} (${Number(g.price).toFixed(2)} NDT)`).join(', ')
      : '';
    const priceNote =
      'Bán tách món: ' +
      splitDetection.items.map((it) => `${it.label} ${it.baseNdt.toFixed(2)} NDT`).join(' + ') +
      ` → ${splitDetection.splitPricing.itemsLine} | ${splitDetection.splitPricing.fullsetLine}`;

    return {
      mainPrice,
      listingType: 'SEPARATED_ITEMS',
      hasBait: decoyList.length > 0,
      skippedBaitVariants: skippedDecoys,
      priceNote,
      preferredVariant,
      mainColors: splitDetection.items.map((it) => it.variantName),
      baitColors: decoyList.map((g) => g.color),
      baitGroups: decoyList,
      mainGroups: splitDetection.items.map((it) => ({
        color: it.variantName,
        price: it.baseNdt,
        skuCount: it.skuCount || 1
      })),
      allGroups: allGroupsSummary,
      distinctPriceCount,
      splitSet: splitDetection,
      splitPricing: splitDetection.splitPricing
    };
  }

  const clusterMap = new Map();
  for (const g of colorGroups) {
    const key = g.repPrice.toFixed(2);
    if (!clusterMap.has(key)) {
      clusterMap.set(key, { price: g.repPrice, colorCount: 0, skuCount: 0, groups: [] });
    }
    const c = clusterMap.get(key);
    c.colorCount += 1;
    c.skuCount += g.skuCount;
    c.groups.push(g);
  }
  const clusters = Array.from(clusterMap.values());

  clusters.sort((a, b) => {
    if (b.colorCount !== a.colorCount) return b.colorCount - a.colorCount;
    if (b.skuCount !== a.skuCount) return b.skuCount - a.skuCount;
    return b.price - a.price;
  });

  const modeCluster = clusters[0];
  const highestClusterPrice = Math.max(...clusters.map((c) => c.price));
  const baitSet = new Set();

  // Luon loc bo truoc cac phu kien / bien the moi ro rang theo ten (tat, kep toc, phi ship bu...)
  const explicitDecoys = colorGroups.filter((g) => classify1688SplitPiece(g.color).category === 'DECOY');
  if (explicitDecoys.length > 0 && explicitDecoys.length < colorGroups.length) {
    for (const g of explicitDecoys) baitSet.add(g.color);
  }

  if (clusters.length >= 2) {
    // Quy tac 1: Co nhom gia chiem da so mau sac -> loai bo cac nhom thieu so gia re bat thuong (< 85% gia da so)
    const hasStrictMajority =
      modeCluster.colorCount > (clusters[1] ? clusters[1].colorCount : 0) && modeCluster.colorCount >= 2;
    if (hasStrictMajority) {
      for (const g of colorGroups) {
        if (g.repPrice < modeCluster.price * 0.85) {
          baitSet.add(g.color);
        }
      }
    }

    // Quy tac 2: Ke ca khi so luong mau bang nhau, loai bo mau gia thap bat thuong (< 75% muc gia cao hon)
    const remainingAfterR1 = colorGroups.filter((g) => !baitSet.has(g.color));
    const refHighPrice = remainingAfterR1.length
      ? Math.max(...remainingAfterR1.map((g) => g.repPrice))
      : highestClusterPrice;
    for (const g of remainingAfterR1) {
      if (g.repPrice <= refHighPrice * 0.75) {
        baitSet.add(g.color);
      }
    }
  }

  let mainGroups = colorGroups.filter((g) => !baitSet.has(g.color));
  let baitGroups = colorGroups.filter((g) => baitSet.has(g.color));
  if (!mainGroups.length) {
    mainGroups = colorGroups;
    baitGroups = [];
  }

  const mainVariants = [];
  for (const g of mainGroups) {
    for (const it of g.items) mainVariants.push(it);
  }

  const mainPriceFreq = new Map();
  let minMainPrice = Infinity;
  let maxMainPrice = 0;
  for (const v of mainVariants) {
    const pk = v.price.toFixed(2);
    mainPriceFreq.set(pk, (mainPriceFreq.get(pk) || 0) + 1);
    if (v.price < minMainPrice) minMainPrice = v.price;
    if (v.price > maxMainPrice) maxMainPrice = v.price;
  }

  let modeMainPrice = maxMainPrice;
  let modeMainCnt = -1;
  let isTied = false;
  for (const [pk, cnt] of mainPriceFreq.entries()) {
    const pNum = Number(pk);
    if (cnt > modeMainCnt) {
      modeMainCnt = cnt;
      modeMainPrice = pNum;
      isTied = false;
    } else if (cnt === modeMainCnt) {
      isTied = true;
      if (pNum > modeMainPrice) modeMainPrice = pNum;
    }
  }

  let mainPrice = modeMainPrice;
  if (isTied && maxMainPrice <= minMainPrice * 1.15) {
    mainPrice = maxMainPrice;
  }
  mainPrice = Number(mainPrice.toFixed(2));

  const skippedBaitVariants = baitGroups.length
    ? 'Đã bỏ qua biến thể mồi: ' + baitGroups.map((g) => `${g.color} (${g.repPrice.toFixed(2)} NDT)`).join(', ')
    : '';

  let priceNote =
    maxMainPrice - minMainPrice >= 0.01
      ? `Các biến thể chính có dải giá ${minMainPrice.toFixed(2)} - ${maxMainPrice.toFixed(2)} NDT (đang lấy ${mainPrice.toFixed(2)} NDT)`
      : '';

  // Lop bao ve cuoi (anti-underprice fallback): neu header co dai gia rong (>= 1.4x) ma ket qua van dinh minPrice -> nang len headerMax
  if (hMax > 0 && hMin > 0 && hMax / hMin >= 1.4 && mainPrice <= hMin * 1.05) {
    mainPrice = Number(hMax.toFixed(2));
    priceNote = `Bảo vệ chống hụt giá vốn: dải giá header ${hMin.toFixed(2)} - ${hMax.toFixed(2)} NDT, tự nâng lên ${mainPrice.toFixed(2)} NDT`;
  }

  const matchingMain = mainVariants
    .filter((v) => Math.abs(v.price - mainPrice) <= 0.01)
    .sort((a, b) => (b.canBookCount || 0) - (a.canBookCount || 0));
  const preferredVariant = matchingMain[0] || mainVariants[0] || null;

  return {
    mainPrice,
    hasBait: baitGroups.length > 0,
    skippedBaitVariants,
    priceNote,
    preferredVariant,
    mainColors: mainGroups.map((g) => g.color),
    baitColors: baitGroups.map((g) => g.color),
    baitGroups: baitGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
    mainGroups: mainGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
    allGroups: allGroupsSummary,
    distinctPriceCount,
    splitSet: { enabled: false, items: [], splitPricing: null, fullsetGroups: splitDetection.fullsetGroups || [] },
    splitPricing: null
  };
}

function normalizeVariantLabelForMatch(raw = '') {
  return String(raw || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function findMatchingVariantGroup(allGroups = [], targetName = '') {
  const target = normalizeVariantLabelForMatch(targetName);
  if (!target || !Array.isArray(allGroups) || !allGroups.length) return null;
  const exact = allGroups.find((g) => normalizeVariantLabelForMatch(g.color) === target);
  if (exact) return exact;
  return (
    allGroups.find((g) => {
      const gn = normalizeVariantLabelForMatch(g.color);
      return gn && (gn.includes(target) || target.includes(gn));
    }) || null
  );
}

function normalizeViPieceLabel(rawLabel = '') {
  const s = String(rawLabel || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (/full\s*set|cả\s*bộ|cả\s*set|nguyên\s*set|bộ\s*đồ/.test(low)) return 'Fullset';
  if (/áo\s*gile|ao\s*gile|gile|ghi[\s-]?lê|vest|gilet|waistcoat|马甲|背心/.test(low)) return 'Áo gile';
  if (/áo\s*khoác|ao\s*khoac|khoác|jacket|coat|outerwear|cardigan|外套|开衫/.test(low)) return 'Áo khoác';
  if (/áo\s*(?:mặc\s*)?trong|ao\s*(?:mac\s*)?trong|áo\s*giữ\s*nhiệt|ao\s*giu\s*nhiet|áo\s*lót|ao\s*lot|inner[\s_-]?(?:top|shirt|wear)?|base[\s_-]?(?:layer|shirt|top)|bottoming|undershirt|thermal|打底衫|打底衣|内搭/.test(low)) return 'Áo trong';
  if (/áo\s*len|ao\s*len|sweater|knitwear|pullover/.test(low)) return 'Áo len';
  if (/áo\s*nỉ|ao\s*ni|sweatshirt|hoodie/.test(low)) return 'Áo nỉ';
  if (/áo\s*sơ\s*mi|ao\s*so\s*mi|shirt|blouse/.test(low)) return 'Áo sơ mi';
  if (/áo\s*thun|ao\s*thun|t[\s-]?shirt|tee/.test(low)) return 'Áo thun';
  if (/chân\s*váy|chan\s*vay|skirt/.test(low)) return 'Chân váy';
  if (/váy|vay|dress/.test(low)) return 'Váy';
  if (/quần|quan|pants|trousers|jeans|shorts|leggings/.test(low)) return 'Quần';
  if (/yếm|yem|body\s*suit|bodysuit|romper|jumpsuit/.test(low)) return 'Yếm';
  if (/^(?:áo|ao)(?:\s|$)|top/.test(low)) return 'Áo';
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function normalizeSplitLabelFromAi(rawLabel = '') {
  const lbl = normalizeViPieceLabel(rawLabel);
  if (!lbl) return null;
  if (lbl === 'Váy' || lbl === 'Chân váy') return { category: 'SKIRT', label: lbl };
  if (lbl === 'Quần') return { category: 'PANTS', label: lbl };
  if (lbl === 'Yếm') return { category: 'ROMPER', label: lbl };
  if (lbl === 'Áo gile') return { category: 'VEST', label: lbl };
  if (lbl === 'Áo khoác') return { category: 'OUTERWEAR', label: lbl };
  if (lbl === 'Áo trong') return { category: 'INNER_TOP', label: lbl };
  if (lbl === 'Áo len') return { category: 'SWEATER_INNER', label: lbl };
  if (lbl === 'Fullset') return { category: 'FULLSET', label: lbl };
  return { category: 'TOP', label: lbl };
}

function resolveAiPieceLabel(rawLabel = '', rawCategory = '', skuName = '') {
  const cat = String(rawCategory || '').trim().toLowerCase();
  const normLbl = normalizeViPieceLabel(rawLabel);
  const heur = classify1688SplitPiece(skuName);
  const heurLbl = heur && heur.category !== 'OTHER' && heur.category !== 'DECOY' && heur.category !== 'FULLSET' ? heur.label : '';

  if (cat === 'inner_top' || cat === 'inner') {
    if (!normLbl || normLbl === 'Áo' || normLbl === 'Sản phẩm') return 'Áo trong';
    return normLbl;
  }
  if (cat === 'outer_top' || cat === 'outer') {
    if (!normLbl || normLbl === 'Áo' || normLbl === 'Sản phẩm') {
      return heurLbl === 'Áo gile' ? 'Áo gile' : 'Áo khoác';
    }
    return normLbl;
  }
  if ((!normLbl || normLbl === 'Áo') && heurLbl && heurLbl !== 'Áo') {
    // Tranh gop nham Ao gile / Ao khoac / Ao trong / Ao len vao cung nhan "Ao"
    if (heurLbl === 'Áo gile' || heurLbl === 'Áo khoác' || heurLbl === 'Áo trong' || heurLbl === 'Áo len') {
      return heurLbl;
    }
  }
  return normLbl || heurLbl || 'Sản phẩm';
}

function findMatchingGroupForAiItem(allGroups = [], item = {}, matchedColors = new Set()) {
  const rawName = String(item.sku_name || item.variantName || item.name || '').trim();
  if (rawName) {
    const byName = findMatchingVariantGroup(allGroups, rawName);
    if (byName && !matchedColors.has(byName.color)) return byName;
  }
  const priceNum = Number(item.price_cny !== undefined ? item.price_cny : item.price);
  if (Number.isFinite(priceNum) && priceNum > 0) {
    const candidates = allGroups.filter(
      (g) => !matchedColors.has(g.color) && Math.abs(Number(g.repPrice) - priceNum) <= 0.01
    );
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const targetLbl = normalizeViPieceLabel(item.vi_label || item.label);
      const matchedByType = candidates.find((g) => classify1688SplitPiece(g.color).label === targetLbl);
      return matchedByType || candidates[0];
    }
  }
  return null;
}

function pickModePriceFromGroups(groups = []) {
  const priceFreq = new Map();
  let maxP = 0;
  let minP = Infinity;
  for (const g of groups) {
    const p = Number(g.repPrice);
    if (!Number.isFinite(p) || p <= 0) continue;
    const pk = p.toFixed(2);
    priceFreq.set(pk, (priceFreq.get(pk) || 0) + (g.skuCount || 1));
    if (p > maxP) maxP = p;
    if (p < minP) minP = p;
  }
  let bestPrice = maxP;
  let bestCnt = -1;
  for (const [pk, cnt] of priceFreq.entries()) {
    const pNum = Number(pk);
    if (cnt > bestCnt || (cnt === bestCnt && pNum > bestPrice)) {
      bestCnt = cnt;
      bestPrice = pNum;
    }
  }
  return {
    mainPrice: Number((bestPrice || 0).toFixed(2)),
    minP: Number.isFinite(minP) ? Number(minP.toFixed(2)) : 0,
    maxP: Number(maxP.toFixed(2))
  };
}

function applyGeminiVariantClassification(baseAnalysis, aiResult, modelUsed = '', costOptions = {}) {
  if (!baseAnalysis || typeof baseAnalysis !== 'object') return baseAnalysis;
  const allGroups = Array.isArray(baseAnalysis.allGroups) ? baseAnalysis.allGroups : [];
  if (!aiResult || typeof aiResult !== 'object' || allGroups.length < 2) {
    return { ...baseAnalysis, visionApplied: false, visionMode: 'FALLBACK' };
  }

  const reason = String(aiResult.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160);
  const modelTag = modelUsed ? `Gemini (${modelUsed})` : 'Gemini AI';

  // === SCHEMA MOI (ho tro ca classified_skus lan items linh hoat N mon) ===
  const rawAiList =
    Array.isArray(aiResult.classified_skus) && aiResult.classified_skus.length > 0
      ? aiResult.classified_skus
      : Array.isArray(aiResult.items) && aiResult.items.length > 0
      ? aiResult.items
      : null;

  if (rawAiList) {
    const listingTypeRaw = String(
      aiResult.listing_type || (aiResult.is_multi_piece_set === true ? 'SEPARATED_ITEMS' : '')
    )
      .trim()
      .toUpperCase();
    const decoyMap = new Map();
    const fullsetMap = new Map();
    const mainItemsByLabel = new Map();
    const matchedColors = new Set();

    for (const item of rawAiList) {
      if (!item || typeof item !== 'object') continue;
      const role = String(item.role || '').trim().toUpperCase();
      const cat = String(item.category || '').trim().toLowerCase();
      const isDecoyFlag = item.is_decoy === true || role === 'DECOY_OR_ACCESSORY' || cat === 'accessory';
      const isFullsetFlag = role === 'MAIN_SET_FULL' || cat === 'set';
      const grp = findMatchingGroupForAiItem(allGroups, item, matchedColors);
      if (!grp || matchedColors.has(grp.color)) continue;
      matchedColors.add(grp.color);

      if (isDecoyFlag) {
        decoyMap.set(grp.color, grp);
      } else if (isFullsetFlag) {
        fullsetMap.set(grp.color, grp);
      } else if (role === 'MAIN_ITEM' || !role) {
        const viLabel = resolveAiPieceLabel(item.vi_label || item.label, cat, grp.color);
        const labelKey = viLabel.toLowerCase();
        if (!mainItemsByLabel.has(labelKey)) {
          mainItemsByLabel.set(labelKey, { label: viLabel, category: cat, groups: [] });
        }
        mainItemsByLabel.get(labelKey).groups.push(grp);
      }
    }

    const decoyGroups = Array.from(decoyMap.values());
    const fullsetGroups = Array.from(fullsetMap.values());
    const skippedBaitVariants = decoyGroups.length
      ? `Đã bỏ qua phụ kiện/biến thể mồi (${modelTag}): ` +
        decoyGroups.map((g) => `${g.color} (${Number(g.repPrice).toFixed(2)} NDT)`).join(', ')
      : '';

    // 1. SEPARATED_ITEMS: >= 2 nhom MAIN_ITEM (2, 3, 4... mon khac nhau), ke ca khi co them SKU nguyen set
    const validLabelBuckets = Array.from(mainItemsByLabel.values()).filter((b) =>
      b.groups.some((g) => Number(g.repPrice) >= 8)
    );
    if (
      validLabelBuckets.length >= 2 &&
      (listingTypeRaw === 'SEPARATED_ITEMS' || listingTypeRaw === 'HAS_FULLSET_SKU' || !listingTypeRaw)
    ) {
      const splitItems = [];
      for (const bucket of validLabelBuckets) {
        const eligible = bucket.groups.filter((g) => Number(g.repPrice) >= 8);
        const pick = pickMainGroupInSplitCategory(eligible);
        if (!pick || !(pick.price >= 8)) continue;
        splitItems.push({
          label: bucket.label,
          category: bucket.category || '',
          variantName: pick.group.color,
          baseNdt: pick.price,
          skuCount: pick.skuCount || 1,
          variantIndex: Number.isInteger(pick.group.variantIndex) ? pick.group.variantIndex : null,
          variant: pick.representativeVariant || pick.group.representativeVariant || null
        });
      }

      if (splitItems.length >= 2) {
        const splitPricing = calculateMochiSplitPricing(splitItems, {
          ship1688Ndt: 0,
          fullsetDiscountVnd: 10000,
          ...costOptions
        });
        if (splitPricing && splitPricing.enabled) {
          const orderedItems = splitPricing.items.map((spIt) => {
            const orig = splitItems.find((si) => si.variantName === spIt.variantName && si.label === spIt.label) || spIt;
            return { ...orig, label: spIt.label, baseNdt: spIt.baseNdt };
          });
          const preferredSplitItem = orderedItems.slice().sort((a, b) => b.baseNdt - a.baseNdt)[0];
          const preferredVariant =
            (preferredSplitItem && preferredSplitItem.variant) || baseAnalysis.preferredVariant || null;
          const mainPrice = Number(preferredSplitItem.baseNdt.toFixed(2));
          const totalCny = Number(orderedItems.reduce((s, it) => s + Number(it.baseNdt || 0), 0).toFixed(2));
          const fullsetSkuNote = fullsetGroups.length
            ? ` [1688 có SKU nguyên set: ${fullsetGroups.map((g) => `${g.color} ${Number(g.repPrice).toFixed(2)} NDT`).join(', ')}]`
            : '';
          const priceNote =
            `Bán tách món (${modelTag}): ` +
            orderedItems.map((it) => `${it.label} ${it.baseNdt.toFixed(2)} NDT`).join(' + ') +
            ` → ${splitPricing.itemsLine} | ${splitPricing.fullsetLine}` +
            fullsetSkuNote +
            (reason ? ` (${reason})` : '');

          return {
            ...baseAnalysis,
            listingType: 'SEPARATED_ITEMS',
            is_multi_piece_set: true,
            piece_count: orderedItems.length,
            total_cny: totalCny,
            mainPrice,
            hasBait: decoyGroups.length > 0,
            skippedBaitVariants,
            priceNote,
            preferredVariant,
            mainColors: orderedItems.map((it) => it.variantName),
            baitColors: decoyGroups.map((g) => g.color),
            baitGroups: decoyGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
            mainGroups: orderedItems.map((it) => ({
              color: it.variantName,
              price: it.baseNdt,
              skuCount: it.skuCount || 1
            })),
            splitSet: {
              enabled: true,
              is_multi_piece_set: true,
              piece_count: orderedItems.length,
              total_cny: totalCny,
              items: orderedItems,
              splitPricing,
              fullsetGroups: fullsetGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
              decoyGroups: decoyGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount }))
            },
            splitPricing,
            visionApplied: true,
            visionMode: 'SEPARATED_ITEMS',
            visionReason: reason
          };
        }
      }
    }

    // 2. HAS_FULLSET_SKU (chi ban nguyen set, khong tach mon le)
    if (listingTypeRaw === 'HAS_FULLSET_SKU' && fullsetGroups.length >= 1) {
      const { mainPrice, minP, maxP } = pickModePriceFromGroups(fullsetGroups);
      const repGrp = fullsetGroups.find((g) => Math.abs(g.repPrice - mainPrice) <= 0.01) || fullsetGroups[0];
      const preferredVariant = (repGrp && repGrp.representativeVariant) || baseAnalysis.preferredVariant || null;
      const priceNote =
        maxP - minP >= 0.01
          ? `SKU nguyên set (${modelTag}) dải giá ${minP.toFixed(2)} - ${maxP.toFixed(2)} NDT (đang lấy ${mainPrice.toFixed(2)} NDT)`
          : reason
          ? `${modelTag}: ${reason}`
          : '';
      return {
        ...baseAnalysis,
        listingType: 'HAS_FULLSET_SKU',
        mainPrice,
        hasBait: decoyGroups.length > 0,
        skippedBaitVariants,
        priceNote,
        preferredVariant,
        mainColors: fullsetGroups.map((g) => g.color),
        baitColors: decoyGroups.map((g) => g.color),
        baitGroups: decoyGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        mainGroups: fullsetGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        splitSet: { enabled: false, items: [], splitPricing: null, fullsetGroups },
        splitPricing: null,
        visionApplied: true,
        visionMode: 'HAS_FULLSET_SKU',
        visionReason: reason
      };
    }

    // 3. SINGLE_ITEM -> loai sach DECOY_OR_ACCESSORY, giu gia chinh
    const remainingMain = allGroups.filter((g) => !decoyMap.has(g.color));
    if (remainingMain.length >= 1) {
      const { mainPrice, minP, maxP } = pickModePriceFromGroups(remainingMain);
      const repGrp = remainingMain.find((g) => Math.abs(g.repPrice - mainPrice) <= 0.01) || remainingMain[0];
      const preferredVariant = (repGrp && repGrp.representativeVariant) || baseAnalysis.preferredVariant || null;
      const priceNote =
        maxP - minP >= 0.01
          ? `Biến thể chính (${modelTag}) dải giá ${minP.toFixed(2)} - ${maxP.toFixed(2)} NDT (đang lấy ${mainPrice.toFixed(2)} NDT)`
          : reason
          ? `${modelTag}: ${reason}`
          : '';
      return {
        ...baseAnalysis,
        listingType: 'SINGLE_ITEM',
        mainPrice,
        hasBait: decoyGroups.length > 0,
        skippedBaitVariants,
        priceNote,
        preferredVariant,
        mainColors: remainingMain.map((g) => g.color),
        baitColors: decoyGroups.map((g) => g.color),
        baitGroups: decoyGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        mainGroups: remainingMain.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        splitSet: { enabled: false, items: [], splitPricing: null, fullsetGroups },
        splitPricing: null,
        visionApplied: true,
        visionMode: decoyGroups.length > 0 ? 'BAIT' : 'SINGLE_ITEM',
        visionReason: reason
      };
    }
  }

  // === TUONG THICH NGUOC SCHEMA CU ({ mode: "MIX_SET" | "BAIT" | "NORMAL", splitItems, baitVariantNames }) ===
  const mode = String(aiResult.mode || '').trim().toUpperCase();

  if (mode === 'MIX_SET' && Array.isArray(aiResult.splitItems) && aiResult.splitItems.length >= 2) {
    const items = [];
    const usedColors = new Set();

    for (const si of aiResult.splitItems) {
      if (!si || typeof si !== 'object') continue;
      const viLabel = normalizeViPieceLabel(si.label);
      if (!viLabel || viLabel === 'Fullset') continue;
      const grp = findMatchingVariantGroup(allGroups, si.variantName);
      if (!grp || !(Number(grp.repPrice) >= 10) || usedColors.has(grp.color)) continue;

      items.push({
        label: viLabel,
        variantName: grp.color,
        baseNdt: Number(Number(grp.repPrice).toFixed(2)),
        skuCount: grp.skuCount || 1,
        variantIndex: Number.isInteger(grp.variantIndex) ? grp.variantIndex : null,
        variant: grp.representativeVariant || null
      });
      usedColors.add(grp.color);
    }

    if (items.length >= 2) {
      const splitPricing = calculateMochiSplitPricing(items, {
        ship1688Ndt: 0,
        fullsetDiscountVnd: 10000,
        ...costOptions
      });
      if (splitPricing && splitPricing.enabled) {
        const preferredSplitItem = items.slice().sort((a, b) => b.baseNdt - a.baseNdt)[0];
        const preferredVariant = (preferredSplitItem && preferredSplitItem.variant) || baseAnalysis.preferredVariant || null;
        const mainPrice = Number(preferredSplitItem.baseNdt.toFixed(2));
        const priceNote =
          `Bán tách món (${modelTag}): ` +
          items.map((it) => `${it.label} ${it.baseNdt.toFixed(2)} NDT`).join(' + ') +
          ` → ${splitPricing.itemsLine} | ${splitPricing.fullsetLine}` +
          (reason ? ` (${reason})` : '');

        return {
          ...baseAnalysis,
          listingType: 'SEPARATED_ITEMS',
          mainPrice,
          hasBait: false,
          skippedBaitVariants: '',
          priceNote,
          preferredVariant,
          mainColors: items.map((it) => it.variantName),
          baitColors: [],
          baitGroups: [],
          mainGroups: items.map((it) => ({
            color: it.variantName,
            price: it.baseNdt,
            skuCount: it.skuCount || 1
          })),
          splitSet: {
            enabled: true,
            items,
            splitPricing,
            fullsetGroups: (baseAnalysis.splitSet && baseAnalysis.splitSet.fullsetGroups) || []
          },
          splitPricing,
          visionApplied: true,
          visionMode: 'MIX_SET',
          visionReason: reason
        };
      }
    }
  }

  if (mode === 'BAIT' && Array.isArray(aiResult.baitVariantNames) && aiResult.baitVariantNames.length >= 1) {
    const baitColorSet = new Set();
    for (const rawName of aiResult.baitVariantNames) {
      const grp = findMatchingVariantGroup(allGroups, rawName);
      if (grp) baitColorSet.add(grp.color);
    }

    const baitGroups = allGroups.filter((g) => baitColorSet.has(g.color));
    const mainGroups = allGroups.filter((g) => !baitColorSet.has(g.color));

    if (baitGroups.length >= 1 && mainGroups.length >= 1) {
      const { mainPrice, minP, maxP } = pickModePriceFromGroups(mainGroups);
      const repMainGroup = mainGroups.find((g) => Math.abs(g.repPrice - mainPrice) <= 0.01) || mainGroups[0];
      const preferredVariant = (repMainGroup && repMainGroup.representativeVariant) || baseAnalysis.preferredVariant || null;
      const skippedBaitVariants =
        `Đã bỏ qua biến thể mồi (${modelTag}): ` +
        baitGroups.map((g) => `${g.color} (${Number(g.repPrice).toFixed(2)} NDT)`).join(', ');
      const priceNote =
        maxP - minP >= 0.01
          ? `Biến thể chính (${modelTag}) dải giá ${minP.toFixed(2)} - ${maxP.toFixed(2)} NDT (đang lấy ${mainPrice.toFixed(2)} NDT)`
          : reason
          ? `${modelTag}: ${reason}`
          : '';

      return {
        ...baseAnalysis,
        listingType: 'SINGLE_ITEM',
        mainPrice,
        hasBait: true,
        skippedBaitVariants,
        priceNote,
        preferredVariant,
        mainColors: mainGroups.map((g) => g.color),
        baitColors: baitGroups.map((g) => g.color),
        baitGroups: baitGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        mainGroups: mainGroups.map((g) => ({ color: g.color, price: g.repPrice, skuCount: g.skuCount })),
        splitSet: { enabled: false, items: [], splitPricing: null, fullsetGroups: [] },
        splitPricing: null,
        visionApplied: true,
        visionMode: 'BAIT',
        visionReason: reason
      };
    }
  }

  console.warn('[mochi:ai-sku] Ket qua JSON Gemini khong du thong tin hop le, fallback ve Lop A:', JSON.stringify(aiResult).slice(0, 220));
  return {
    ...baseAnalysis,
    visionApplied: false,
    visionMode: mode === 'NORMAL' ? 'NORMAL' : 'FALLBACK',
    visionReason: reason || 'JSON phân loại không đủ dữ liệu hợp lệ — dùng fallback Lớp A'
  };
}

function selectRepresentativeVariantGroupsForVision(allGroups = [], maxCount = 6) {
  if (!Array.isArray(allGroups) || !allGroups.length) return [];
  const chosen = [];
  const seenColor = new Set();
  const seenPrice = new Set();

  const sortedByPrice = allGroups.slice().sort((a, b) => Number(b.repPrice) - Number(a.repPrice));
  for (const g of sortedByPrice) {
    const pk = Number(g.repPrice).toFixed(2);
    if (!seenPrice.has(pk) && !seenColor.has(g.color)) {
      seenPrice.add(pk);
      seenColor.add(g.color);
      chosen.push(g);
      if (chosen.length >= maxCount) return chosen;
    }
  }
  for (const g of sortedByPrice) {
    if (chosen.length >= maxCount) break;
    if (!seenColor.has(g.color)) {
      seenColor.add(g.color);
      chosen.push(g);
    }
  }
  return chosen;
}

async function classifyVariantsWithGeminiVision(ctx, detail, apiKey, options = {}) {
  const baseAnalysis = detail && detail.variantAnalysis ? detail.variantAnalysis : null;
  if (!baseAnalysis) return baseAnalysis;

  const allGroups = Array.isArray(baseAnalysis.allGroups) ? baseAnalysis.allGroups : [];

  // Kich hoat cho moi mau Top 1-3 co >= 2 bien the cap 1 (ke ca khi 2 mon tach roi cung gia, VD Ao 39.9 + Quan 39.9)
  if (allGroups.length < 2 || (!apiKey && typeof options.geminiCaller !== 'function')) {
    return baseAnalysis;
  }

  const sampledGroups = selectRepresentativeVariantGroupsForVision(allGroups, 8);
  const mediaParts = [];

  if (ctx && typeof options.geminiCaller !== 'function') {
    const MAX_VISION_BYTES = 1500 * 1024;
    const mainImgCand = Array.isArray(detail.imageCandidates) && detail.imageCandidates[0] ? detail.imageCandidates[0] : null;
    if (mainImgCand) {
      const mainUrlLight = mainImgCand.fallback || mainImgCand.primary;
      const dlMain = await downloadImageBufferWithContext(ctx, mainUrlLight, mainImgCand.primary).catch(() => null);
      if (dlMain && dlMain.buf && dlMain.buf.length > 0 && dlMain.buf.length <= MAX_VISION_BYTES) {
        mediaParts.push({ text: 'Ảnh sản phẩm chính:' });
        mediaParts.push({
          inlineData: {
            mimeType: dlMain.contentType || 'image/jpeg',
            data: dlMain.buf.toString('base64')
          }
        });
      }
    }

    let thumbCount = 0;
    for (const g of sampledGroups) {
      if (thumbCount >= 6) break;
      if (!g.variantImageUrl) continue;
      const lightUrl = normalize1688ImageUrl(g.variantImageUrl, false);
      const origUrl = normalize1688ImageUrl(g.variantImageUrl, true);
      const dlThumb = await downloadImageBufferWithContext(ctx, lightUrl || origUrl, origUrl).catch(() => null);
      if (dlThumb && dlThumb.buf && dlThumb.buf.length > 0 && dlThumb.buf.length <= MAX_VISION_BYTES) {
        mediaParts.push({
          text: `Ảnh biến thể "${g.color}" (giá ${Number(g.repPrice).toFixed(2)} NDT):`
        });
        mediaParts.push({
          inlineData: {
            mimeType: dlThumb.contentType || 'image/jpeg',
            data: dlThumb.buf.toString('base64')
          }
        });
        thumbCount += 1;
      }
    }
  }

  const variantListText = allGroups
    .map(
      (g, idx) =>
        `${idx + 1}. sku_name: "${g.color}" | price_cny: ${Number(g.repPrice).toFixed(2)} | skuCount: ${g.skuCount || 1}`
    )
    .join('\n');

  const rawCnLine =
    Array.isArray(detail.rawChineseSkuNames) && detail.rawChineseSkuNames.length > 0
      ? `Tên phân loại gốc tiếng Trung tham khảo trên 1688: ${detail.rawChineseSkuNames.join(' | ')}`
      : '';

  const promptText = [
    'Bạn là chuyên gia phân tích phân loại (SKU) quần áo trẻ em trên 1688 cho shop thời trang Mochi.',
    `Tên sản phẩm: ${String(detail.title || detail.detailTitle || '').slice(0, 200)}`,
    rawCnLine,
    'Danh sách toàn bộ biến thể cấp 1 và giá NDT:',
    variantListText,
    '',
    'Hãy phân loại TỪNG biến thể vào đúng 1 trong 3 vai trò (role):',
    '- "MAIN_SET_FULL": SKU bán nguyên set / cả bộ sẵn (ví dụ 套装, 两件套, 三件套, 整套, 2-piece set, 3-piece set...).',
    '- "MAIN_ITEM": MỌI biến thể là trang phục thật xuất hiện trong ảnh mẫu hoặc là thành phần của bộ phối — bao gồm cả bộ 2 món, 3 món, 4+ món (áo khoác ngoài, áo gile/vest, áo mặc trong / áo giữ nhiệt / áo lót / 打底衫, áo len, áo nỉ, áo sơ mi, áo thun, quần, chân váy, váy liền, yếm...). QUY TẮC BẮT BUỘC: TUYỆT ĐỐI KHÔNG loại bỏ "áo mặc trong / áo giữ nhiệt / áo lót / 打底衫 / base layer" thành biến thể mồi dù giá thấp hơn áo khoác hay áo gile.',
    '- "DECOY_OR_ACCESSORY": Biến thể mồi hoặc phụ kiện không phải trang phục chính (tất/vớ, băng đô, kẹp tóc, túi nhỏ, thắt lưng, mũ lẻ tặng kèm, quà tặng, phí ship bù, đặt cọc, liên kết ảo, hoặc size ảo giá rẻ bất thường không phải trang phục).',
    '',
    'QUY TẮC NHÃN TIẾNG VIỆT (vi_label) VÀ CATEGORY:',
    '- BẮT BUỘC đặt nhãn phân biệt từng lớp trang phục để KHÔNG gộp nhầm 2 món khác nhau vào cùng nhãn "Áo" (VD bộ 3 món: Áo gile + Áo trong + Váy phải có 3 nhãn khác nhau: "Áo gile", "Áo trong", "Váy").',
    '- category chỉ chọn 1 trong: "outer_top" (áo khoác / áo gile), "inner_top" (áo mặc trong / áo giữ nhiệt / áo lót / 打底衫), "top" (áo len / áo nỉ / áo sơ mi / áo thun / áo), "bottom" (quần / váy / chân váy / yếm), "set" (fullset), "accessory" (phụ kiện / biến thể mồi).',
    '- Hỗ trợ mảng classified_skus với SỐ MÓN LINH HOẠT (2, 3, 4... món), KHÔNG giới hạn chỉ 2 món.',
    '',
    'Xác định "listing_type":',
    '- "SEPARATED_ITEMS": Shop tách bán rời từ 2 loại món quần áo chính trở lên (2 món, 3 món, 4+ món) trong cùng link (VD: Áo + Quần; Áo khoác + Áo len; Áo gile + Áo trong + Váy; Áo khoác + Áo giữ nhiệt + Quần...).',
    '- "HAS_FULLSET_SKU": Shop chỉ bán SKU nguyên bộ (MAIN_SET_FULL) (không tách bán lẻ các món rời).',
    '- "SINGLE_ITEM": Sản phẩm bán lẻ 1 loại món quần áo duy nhất (các biến thể chỉ khác màu sắc/mẫu, có thể kèm phụ kiện mồi DECOY_OR_ACCESSORY).',
    '',
    'Trả về DUY NHẤT JSON hợp lệ đúng cấu trúc:',
    '{',
    '  "listing_type": "SEPARATED_ITEMS | HAS_FULLSET_SKU | SINGLE_ITEM",',
    '  "is_multi_piece_set": true,',
    '  "classified_skus": [',
    '    {',
    '      "sku_name": "Giữ nguyên chính xác chuỗi sku_name từ danh sách trên",',
    '      "price_cny": 0.0,',
    '      "role": "MAIN_SET_FULL | MAIN_ITEM | DECOY_OR_ACCESSORY",',
    '      "category": "outer_top | inner_top | top | bottom | set | accessory",',
    '      "vi_label": "Áo khoác | Áo gile | Áo trong | Áo len | Áo nỉ | Áo sơ mi | Áo thun | Áo | Quần | Váy | Chân váy | Yếm | Fullset | Phụ kiện",',
    '      "is_decoy": false',
    '    }',
    '  ],',
    '  "reason": "Giải thích ngắn gọn bằng tiếng Việt"',
    '}'
  ]
    .filter(Boolean)
    .join('\n');

  const contextLabel = options.contextLabel || 'Gemini phân loại SKU & lọc biến thể mồi';
  try {
    const res =
      typeof options.geminiCaller === 'function'
        ? await options.geminiCaller(promptText, mediaParts)
        : await callGeminiJsonWithFallback(apiKey, promptText, mediaParts.length ? mediaParts : null, 0.1, contextLabel);
    const parsed = res && res.data ? res.data : res;
    const modelUsed = res && res.modelUsed ? res.modelUsed : '';
    return applyGeminiVariantClassification(baseAnalysis, parsed, modelUsed, options.costOptions || {});
  } catch (err) {
    const shortErr = String((err && err.message) || err || 'ERROR').slice(0, 140);
    console.warn('[mochi:ai-sku] Loi goi Gemini phan loai bien the, fallback ve Lop A:', shortErr);
    return {
      ...baseAnalysis,
      visionApplied: false,
      visionMode: 'FALLBACK_ERROR',
      visionReason: shortErr
    };
  }
}

async function scrape1688ProductDetail(page, offer, costOptions = {}) {
  await page.goto(offer.detailUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await humanPause(3200, 4800);

  const block1 = await detect1688Block(page);
  if (block1.blocked) {
    const err = new Error(block1.reason || '1688 yêu cầu xác minh captcha/đăng nhập khi mở trang chi tiết.');
    err.code = 'MOCHI_1688_CAPTCHA';
    err.blockInfo = block1;
    throw err;
  }

  await page.mouse.wheel(0, randomBetween(450, 750)).catch(() => {});
  await humanPause(1200, 2000);

  const block2 = await detect1688Block(page);
  if (block2.blocked) {
    const err = new Error(block2.reason || '1688 yêu cầu xác minh captcha/đăng nhập khi xem chi tiết.');
    err.code = 'MOCHI_1688_CAPTCHA';
    err.blockInfo = block2;
    throw err;
  }

  const detail = await page.evaluate(() => {
    const clean = (s, max = 260) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);

    // 1. Title
    const titleEl =
      document.querySelector('.module-od-title h1') ||
      document.querySelector('.title-content h1') ||
      document.querySelector('.od-title-component') ||
      document.querySelector('h1');
    const detailTitle = titleEl ? clean(titleEl.innerText, 180) : '';

    // 2. Doc dai gia header (ho tro ca ¥/CNY lan ₫/VND tren chrome_profile_1688)
    let wholesalePrice = 0;
    let headerCurrency = 'CNY';
    let headerPriceMinRaw = 0;
    let headerPriceMaxRaw = 0;

    const parseAllCurrencyPrices = (txt) => {
      const s = String(txt || '');
      const cny = [];
      const reCny = /(?:CN)?[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:CNY|RMB|元)/gi;
      let m;
      while ((m = reCny.exec(s)) !== null) {
        const v = parseFloat((m[1] || m[2] || '').replace(/\s+/g, ''));
        if (Number.isFinite(v) && v > 0) cny.push(v);
      }
      if (cny.length > 0) return { currency: 'CNY', values: cny };

      const vnd = [];
      const reVnd = /[₫]\s*(\d{1,3}(?:[,.]\d{3})+|\d{4,})|(\d{1,3}(?:[,.]\d{3})+)\s*(?:VND|đ)/gi;
      while ((m = reVnd.exec(s)) !== null) {
        const digits = (m[1] || m[2] || '').replace(/[,.\s]/g, '');
        const v = parseFloat(digits);
        if (Number.isFinite(v) && v >= 1000) vnd.push(v);
      }
      if (vnd.length > 0) return { currency: 'VND', values: vnd };
      return { currency: 'CNY', values: [] };
    };

    const mainPriceComps = Array.from(document.querySelectorAll('.module-od-main-price .price-component'));
    for (const comp of mainPriceComps) {
      const cls = String(comp.className || '');
      const txt = clean(comp.innerText, 160);
      if (/onhand-price/i.test(cls) || /新人价|首件预估/.test(txt)) continue;
      const parsed = parseAllCurrencyPrices(txt);
      if (parsed.values.length > 0) {
        headerCurrency = parsed.currency;
        headerPriceMinRaw = Math.min(...parsed.values);
        headerPriceMaxRaw = Math.max(...parsed.values);
        wholesalePrice = headerCurrency === 'CNY' ? headerPriceMaxRaw : 0;
        break;
      }
    }

    const skuBox = document.querySelector('.module-od-sku-selection');

    // 3. Doc TOAN BO danh sach SKU/bien the (mau sac, size, gia tung SKU, ton kho) tu skuModel/skuInfoMap
    const rawSizes = [];
    const skuVariants = [];
    try {
      const roots = [
        window.context && window.context.result && window.context.result.global && window.context.result.global.globalData,
        window.context && window.context.result && window.context.result.data,
        window.__INIT_DATA && window.__INIT_DATA.globalData,
        window.__INIT_DATA
      ].filter(Boolean);

      let foundSkuModel = null;
      const seenObjs = new Set();
      const findSkuModel = (node, depth = 0) => {
        if (!node || typeof node !== 'object' || depth > 5 || foundSkuModel || seenObjs.has(node)) return;
        seenObjs.add(node);
        if (
          (node.skuInfoMap && typeof node.skuInfoMap === 'object' && Object.keys(node.skuInfoMap).length > 0) ||
          (node.skuInfoMapOriginal && typeof node.skuInfoMapOriginal === 'object' && Object.keys(node.skuInfoMapOriginal).length > 0)
        ) {
          foundSkuModel = node;
          return;
        }
        if (node.skuModel && typeof node.skuModel === 'object') {
          findSkuModel(node.skuModel, depth + 1);
          if (foundSkuModel) return;
        }
        for (const k of Object.keys(node)) {
          if (foundSkuModel) break;
          if (/sku|global|temp|offer|detail|data|field/i.test(k)) {
            findSkuModel(node[k], depth + 1);
          }
        }
      };
      for (const r of roots) findSkuModel(r, 0);

      const props = foundSkuModel && Array.isArray(foundSkuModel.skuProps) ? foundSkuModel.skuProps : [];
      let sizePropIdx = -1;
      for (let i = 0; i < props.length; i++) {
        const p = props[i];
        const propName = String(p && p.prop ? p.prop : '');
        if (/尺码|尺寸|适合身高|身高|规格|size|height/i.test(propName)) {
          sizePropIdx = i;
          for (const v of p.value || []) {
            if (v && v.name) rawSizes.push(String(v.name).trim());
          }
        }
      }

      const skuMap =
        (foundSkuModel && foundSkuModel.skuInfoMap && Object.keys(foundSkuModel.skuInfoMap).length > 0
          ? foundSkuModel.skuInfoMap
          : null) ||
        (foundSkuModel && foundSkuModel.skuInfoMapOriginal && Object.keys(foundSkuModel.skuInfoMapOriginal).length > 0
          ? foundSkuModel.skuInfoMapOriginal
          : null);

      let defaultRangePrice = 0;
      try {
        const g0 = roots[0];
        const pr = g0 && g0.orderParamModel && g0.orderParamModel.orderParam && g0.orderParamModel.orderParam.skuParam;
        const rangePrices =
          (g0 && g0.skuModel && g0.skuModel.skuPriceScale) ||
          (g0 && g0.tempModel && g0.tempModel.priceRange) ||
          (pr && pr.skuRangePrices);
        if (typeof rangePrices === 'string') {
          const nums = rangePrices.match(/\d+(?:\.\d{1,2})?/g);
          if (nums && nums.length) defaultRangePrice = Math.max(...nums.map(Number).filter((x) => x > 0));
        } else if (Array.isArray(rangePrices) && rangePrices.length) {
          const nums = rangePrices.map((x) => Number(x && (x.price || x[1]))).filter((x) => Number.isFinite(x) && x > 0);
          if (nums.length) defaultRangePrice = Math.max(...nums);
        }
      } catch (_) {}

      if (skuMap) {
        for (const [rawKey, info] of Object.entries(skuMap)) {
          if (!info || typeof info !== 'object') continue;
          const pRaw = Number(info.price || info.discountPrice || info.jxhyPrice || defaultRangePrice || wholesalePrice || 0);
          if (!Number.isFinite(pRaw) || pRaw <= 0) continue;
          const parts = String(rawKey || '')
            .split(/&gt;|>/)
            .map((s) => s.trim())
            .filter(Boolean);
          let color = '';
          let size = '';
          if (parts.length >= 2) {
            if (sizePropIdx === 0) {
              size = parts[0];
              color = parts.slice(1).join(' / ');
            } else {
              color = parts[0];
              size = parts.slice(1).join(' / ');
            }
          } else {
            color = parts[0] || String(info.specId || rawKey);
          }
          const canBook =
            info.canBookCount !== undefined && info.canBookCount !== null ? Number(info.canBookCount) : null;
          skuVariants.push({
            color,
            size,
            price: Number(pRaw.toFixed(2)),
            canBookCount: Number.isFinite(canBook) ? canBook : null,
            specId: String(info.specId || info.skuId || ''),
            rawKey: String(rawKey || '')
          });
        }
      }
    } catch (_) {}

    if (rawSizes.length === 0 && skuBox) {
      // Uu tien 1: doc truc tiep tu cot nhan Size (.expand-view-item .item-label) - tach biet hoan toan khoi gia tien & ton kho
      const itemLabels = Array.from(skuBox.querySelectorAll('.expand-view-item .item-label'));
      for (const lbl of itemLabels) {
        const t = clean(lbl.innerText, 60);
        if (t) rawSizes.push(t);
      }

      // Uu tien 2: neu khong co .expand-view-item, tim dung khoi .feature-item co nhan thuoc tinh la Size / Chieu cao
      if (rawSizes.length === 0) {
        const featureItems = Array.from(skuBox.querySelectorAll('.feature-item'));
        for (const fi of featureItems) {
          const fl = fi.querySelector('.feature-item-label');
          const flText = clean(fl ? fl.innerText : '', 60);
          if (/尺码|尺寸|适合身高|参考身高|身高|规格|size|height|chiều\s*cao|kích\s*cỡ/i.test(flText)) {
            const btns = Array.from(fi.querySelectorAll('button, .item-label, [class*="sku-item"], [class*="prop-item"]'));
            for (const b of btns) {
              const t = clean(b.innerText, 60);
              if (t && t !== flText) rawSizes.push(t);
            }
          }
        }
      }
    }

    // 4. Gallery images (uu tien img.preview-img 1920x1920 da xac minh tren DOM that)
    const galleryUrls = [];
    const seenGallery = new Set();
    const pushImg = (src) => {
      const s = String(src || '').trim();
      if (!s || /\.svg(?:\?|$)/i.test(s) || /rate\.jpg|tps-\d+-\d+/i.test(s)) return;
      if (!/alicdn|1688|cbu01/i.test(s)) return;
      if (!seenGallery.has(s)) {
        seenGallery.add(s);
        galleryUrls.push(s);
      }
    };

    const previewImgs = Array.from(document.querySelectorAll('img.preview-img, .v-image-wrap img.ant-image-img'));
    for (const img of previewImgs) {
      const parentCls = img.parentElement ? String(img.parentElement.className || '') : '';
      if (/avatar|icon|everest|rate|score/i.test(parentCls)) continue;
      if ((img.naturalWidth || 0) > 0 && img.naturalWidth < 300) continue;
      pushImg(img.getAttribute('src') || img.getAttribute('data-src'));
    }

    // Fallback gallery tu window.context.result.data.gallery / __INIT_DATA.globalData.images
    try {
      const gData = window.context && window.context.result && window.context.result.data;
      if (gData && gData.gallery && Array.isArray(gData.gallery.fields && gData.gallery.fields.offerImgList)) {
        for (const u of gData.gallery.fields.offerImgList) pushImg(u);
      }
      if (window.__INIT_DATA && window.__INIT_DATA.globalData && Array.isArray(window.__INIT_DATA.globalData.images)) {
        for (const imgObj of window.__INIT_DATA.globalData.images) {
          pushImg(imgObj.fullPathImageURI || imgObj.imageURI || imgObj);
        }
      }
    } catch (_) {}

    // Kiem tra anh bang size du phong (neu co trong sizeChart)
    let sizeChartImgUrl = '';
    try {
      const sc = window.context && window.context.result && window.context.result.data && window.context.result.data.sizeChart;
      if (sc) {
        const scStr = JSON.stringify(sc);
        const m = scStr.match(/https?:\/\/[^"]+?(?:alicdn|cbu01)[^"]+\.(?:jpg|jpeg|png|webp)/i);
        if (m) sizeChartImgUrl = m[0];
      }
    } catch (_) {}

    return {
      detailTitle,
      wholesalePrice,
      headerCurrency,
      headerPriceMinRaw,
      headerPriceMaxRaw,
      rawSizes,
      skuVariants,
      galleryUrls,
      sizeChartImgUrl
    };
  });

  // Tinh ty gia quy doi VND -> NDT chinh xac khi trang chi tiet 1688 hien thi tien te ₫ (VND)
  let vndPerNdt = 4000;
  if (detail.headerCurrency === 'VND' && detail.headerPriceMinRaw > 1000 && offer && offer.priceNdt > 0) {
    const implied = detail.headerPriceMinRaw / Number(offer.priceNdt);
    if (Number.isFinite(implied) && implied >= 3000 && implied <= 4800) {
      vndPerNdt = implied;
    }
  }
  const headerPriceMinNdt =
    detail.headerPriceMinRaw > 0
      ? Number((detail.headerCurrency === 'VND' ? detail.headerPriceMinRaw / vndPerNdt : detail.headerPriceMinRaw).toFixed(2))
      : 0;
  const headerPriceMaxNdt =
    detail.headerPriceMaxRaw > 0
      ? Number((detail.headerCurrency === 'VND' ? detail.headerPriceMaxRaw / vndPerNdt : detail.headerPriceMaxRaw).toFixed(2))
      : 0;
  const fallbackWholesaleNdt =
    detail.wholesalePrice > 0
      ? detail.wholesalePrice
      : headerPriceMaxNdt > 0
      ? headerPriceMaxNdt
      : offer.priceNdt;

  // BAT BUOC click duyet tuan tu qua tat ca o Mau sac / Bien the cap 1 (toi da 15 o) neu co >= 2 bien the
  let collectedVariants = Array.isArray(detail.skuVariants) ? detail.skuVariants : [];
  const rawChineseSkuNames = Array.from(
    new Set(collectedVariants.map((v) => String((v && v.color) || '').trim()).filter(Boolean))
  ).slice(0, 20);
  const variantBtns = page.locator(
    '.module-od-sku-selection button.sku-filter-button, .module-od-sku-selection .transverse-filter button, .module-od-sku-selection [class*="prop-item"]'
  );
  const variantBtnCount = Math.min(15, await variantBtns.count().catch(() => 0));

  if (variantBtnCount >= 2 || collectedVariants.length === 0) {
    try {
      const domVariants = [];
      const readVisibleSkuRows = async (colorLabel, varIdx, varImgUrl = '') => {
        const rows = await page
          .evaluate(
            ({ clr, vIdx, rate, vImg }) => {
              const out = [];
              const box = document.querySelector('.module-od-sku-selection');
              if (!box) return out;
              const parseRowPrice = (txt) => {
                const s = String(txt || '');
                const mc = s.match(/(?:CN)?[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/i);
                if (mc) {
                  const v = parseFloat(mc[1].replace(/\s+/g, ''));
                  if (Number.isFinite(v) && v > 0) return Number(v.toFixed(2));
                }
                const mv = s.match(/[₫]\s*(\d{1,3}(?:[,.]\d{3})+|\d{4,})/);
                if (mv) {
                  const vnd = parseFloat(mv[1].replace(/[,.\s]/g, ''));
                  if (Number.isFinite(vnd) && vnd >= 1000) return Number((vnd / rate).toFixed(2));
                }
                return 0;
              };

              // Uu tien doc truc tiep cac dong div.expand-view-item (DOM FY2026: span.item-label + span.item-price-stock)
              const viewItems = Array.from(box.querySelectorAll('.expand-view-item'));
              if (viewItems.length > 0) {
                for (const row of viewItems) {
                  const lblEl = row.querySelector('.item-label');
                  const priceEl = row.querySelector('.item-price-stock');
                  const inp = row.querySelector('input.ant-input-number-input');
                  const disabled = inp
                    ? Boolean(inp.disabled || inp.readOnly || inp.closest('.ant-input-number-disabled'))
                    : false;
                  const pNum = parseRowPrice(priceEl ? priceEl.innerText : row.innerText);
                  if (!(pNum > 0)) continue;
                  const sizePart = String(lblEl ? lblEl.innerText : '').replace(/\s+/g, ' ').trim().slice(0, 60);
                  out.push({
                    color: clr || sizePart || 'Mặc định',
                    variantIndex: vIdx,
                    variantImageUrl: vImg || '',
                    size: clr ? sizePart : '',
                    price: pNum,
                    canBookCount: disabled ? 0 : 1
                  });
                }
                if (out.length > 0) return out;
              }

              // Fallback doc theo input.ant-input-number-input
              const inputs = Array.from(box.querySelectorAll('input.ant-input-number-input'));
              for (const inp of inputs) {
                const disabled = Boolean(inp.disabled || inp.readOnly || inp.closest('.ant-input-number-disabled'));
                let rowEl = inp.parentElement;
                let rowText = '';
                for (let d = 0; d < 6 && rowEl && rowEl !== box; d++) {
                  const t = String(rowEl.innerText || '').replace(/\s+/g, ' ').trim();
                  if (/[¥￥₫]\s*\d/.test(t) && t.length <= 240) {
                    rowText = t;
                    break;
                  }
                  rowEl = rowEl.parentElement;
                }
                if (!rowText) continue;
                const pNum = parseRowPrice(rowText);
                if (!(pNum > 0)) continue;
                const sizePart = rowText.split(/[¥￥₫]/)[0].trim().slice(0, 60);
                out.push({
                  color: clr || sizePart || 'Mặc định',
                  variantIndex: vIdx,
                  variantImageUrl: vImg || '',
                  size: clr ? sizePart : '',
                  price: pNum,
                  canBookCount: disabled ? 0 : 1
                });
              }
              return out;
            },
            { clr: colorLabel, vIdx: varIdx, rate: vndPerNdt, vImg: varImgUrl || '' }
          )
          .catch(() => []);
        for (const r of rows) domVariants.push(r);
      };

      if (variantBtnCount >= 2) {
        for (let bIdx = 0; bIdx < variantBtnCount; bIdx++) {
          const btn = variantBtns.nth(bIdx);
          if (!(await btn.isVisible({ timeout: 600 }).catch(() => false))) continue;
          const label = String((await btn.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
          if (!label || /order\s*now|立即|cart|加购|展开|收起|more/i.test(label)) continue;
          let varImgUrl = await btn
            .evaluate((el) => {
              const img = el.querySelector('img');
              if (img) {
                const src = img.currentSrc || img.getAttribute('src') || img.getAttribute('data-src') || '';
                if (src && !/^data:/i.test(src)) return src.trim();
              }
              const bgEl = el.querySelector('[style*="background-image"]') || el;
              const bg = window.getComputedStyle(bgEl).backgroundImage || '';
              const m = bg.match(/url\(["']?(https?:\/\/[^"')]+|\/\/[^"')]+)["']?\)/i);
              return m ? m[1].trim() : '';
            })
            .catch(() => '');
          await btn.click({ timeout: 2500 }).catch(() => {});
          await sleep(360);
          if (!varImgUrl) {
            varImgUrl = await page
              .evaluate(() => {
                const activeImg = document.querySelector('img.preview-img, .v-image-wrap img.ant-image-img');
                if (!activeImg) return '';
                const src = activeImg.currentSrc || activeImg.getAttribute('src') || '';
                return src && !/^data:/i.test(src) ? src.trim() : '';
              })
              .catch(() => '');
          }
          await readVisibleSkuRows(label, bIdx, varImgUrl);
        }
      } else {
        await readVisibleSkuRows('', null, '');
      }

      if (domVariants.length > 0) {
        collectedVariants = domVariants;
      }
    } catch (_) {}
  }

  const variantAnalysis = analyze1688SkuVariants(
    collectedVariants,
    fallbackWholesaleNdt,
    {
      headerPriceMinNdt,
      headerPriceMaxNdt
    },
    costOptions
  );
  variantAnalysis.headerPriceMinNdt = headerPriceMinNdt;
  variantAnalysis.headerPriceMaxNdt = headerPriceMaxNdt;
  variantAnalysis.vndPerNdt = Number(vndPerNdt.toFixed(2));

  // Click quay lai dung o bien the chinh (khong de active o cuoi cung neu o cuoi la bien the moi!)
  if (
    variantBtnCount >= 2 &&
    variantAnalysis.preferredVariant &&
    Number.isInteger(variantAnalysis.preferredVariant.variantIndex)
  ) {
    await variantBtns.nth(variantAnalysis.preferredVariant.variantIndex).click({ timeout: 2500 }).catch(() => {});
    await sleep(350);
  }
  const finalPriceNdt =
    variantAnalysis.mainPrice > 0
      ? variantAnalysis.mainPrice
      : detail.wholesalePrice > 0
      ? detail.wholesalePrice
      : offer.priceNdt;
  const sizeText = formatNormalizedSizes(detail.rawSizes);

  // Gop anh gallery + anh cover tu shop list (uu tien anh goc gallery)
  const imageCandidates = [];
  const seenBase = new Set();
  const addCandidate = (rawUrl) => {
    const cleanUrl = normalize1688ImageUrl(rawUrl, true);
    const fallbackUrl = normalize1688ImageUrl(rawUrl, false);
    if (!cleanUrl || seenBase.has(cleanUrl)) return;
    seenBase.add(cleanUrl);
    imageCandidates.push({ primary: cleanUrl, fallback: fallbackUrl !== cleanUrl ? fallbackUrl : '' });
  };
  for (const u of detail.galleryUrls || []) addCandidate(u);
  for (const u of offer.coverImages || []) addCandidate(u);

  return {
    title: offer.title || detail.detailTitle || `Sản phẩm 1688 #${offer.offerId}`,
    detailTitle: detail.detailTitle,
    priceNdt: finalPriceNdt,
    rawChineseSkuNames,
    variantAnalysis,
    sizeText,
    sizeChartImgUrl: detail.sizeChartImgUrl ? normalize1688ImageUrl(detail.sizeChartImgUrl, true) : '',
    imageCandidates
  };
}

async function check1688CheckoutPriceAndShip(ctx, page, fallbackBasePriceNdt = 0, variantAnalysis = null) {
  const targetMainPrice =
    variantAnalysis && Number.isFinite(Number(variantAnalysis.mainPrice)) && Number(variantAnalysis.mainPrice) > 0
      ? Number(Number(variantAnalysis.mainPrice).toFixed(2))
      : Number.isFinite(Number(fallbackBasePriceNdt)) && Number(fallbackBasePriceNdt) > 0
      ? Number(Number(fallbackBasePriceNdt).toFixed(2))
      : 0;
  const safeFallback = targetMainPrice;
  const mainColors = Array.isArray(variantAnalysis && variantAnalysis.mainColors) ? variantAnalysis.mainColors : [];
  const baitColors = Array.isArray(variantAnalysis && variantAnalysis.baitColors) ? variantAnalysis.baitColors : [];
  const preferredColor = String((variantAnalysis && variantAnalysis.preferredVariant && variantAnalysis.preferredVariant.color) || '').trim();
  const preferredVariantIndex =
    variantAnalysis && variantAnalysis.preferredVariant && Number.isInteger(variantAnalysis.preferredVariant.variantIndex)
      ? variantAnalysis.preferredVariant.variantIndex
      : null;
  const vndPerNdtRate =
    variantAnalysis && Number.isFinite(Number(variantAnalysis.vndPerNdt)) && Number(variantAnalysis.vndPerNdt) >= 3000
      ? Number(variantAnalysis.vndPerNdt)
      : 4000;
  const hasBait = Boolean(variantAnalysis && variantAnalysis.hasBait);

  let popup = null;
  let coPage = null;

  try {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
    await humanPause(400, 700);

    // 1. Bat buoc chon dung mau sac / SKU thuoc NHOM SAN PHAM CHINH (gia === targetMainPrice, bo qua bien the moi)
    const resetAllSkuInputsToZero = async () => {
      const inputs = page.locator('.module-od-sku-selection input.ant-input-number-input');
      const cnt = await inputs.count().catch(() => 0);
      for (let i = 0; i < cnt; i++) {
        const inp = inputs.nth(i);
        const cur = Number(await inp.inputValue().catch(() => '0'));
        if (Number.isFinite(cur) && cur > 0) {
          await inp.click({ timeout: 2000 }).catch(() => {});
          await inp.fill('0').catch(() => {});
          await inp.press('Enter').catch(() => {});
        }
      }
    };

    const findBestMainSkuInput = async (requirePriceMatch = true) => {
      const inputs = page.locator('.module-od-sku-selection input.ant-input-number-input');
      const cnt = await inputs.count().catch(() => 0);
      let firstNonBait = null;
      let firstUsable = null;

      for (let i = 0; i < cnt; i++) {
        const inp = inputs.nth(i);
        const meta = await inp
          .evaluate((el, rate) => {
            if (!el || el.disabled || el.readOnly) return null;
            if (el.closest('.ant-input-number-disabled')) return null;
            const st = window.getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden') return null;
            const r = el.getBoundingClientRect();
            if (r.width <= 0 || r.height <= 0) return null;

            const box = document.querySelector('.module-od-sku-selection');
            let rowEl = el.parentElement;
            let rowPrice = null;
            let rowText = '';
            for (let d = 0; d < 6 && rowEl && rowEl !== box; d++) {
              const t = String(rowEl.innerText || '').replace(/\s+/g, ' ').trim();
              if (/[¥￥₫]\s*\d/.test(t) && t.length <= 240) {
                rowText = t;
                const pmCny = t.match(/[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/);
                if (pmCny) {
                  const v = parseFloat(pmCny[1].replace(/\s+/g, ''));
                  if (Number.isFinite(v) && v > 0) rowPrice = v;
                } else {
                  const pmVnd = t.match(/[₫]\s*(\d{1,3}(?:[,.]\d{3})+|\d{4,})/);
                  if (pmVnd) {
                    const vnd = parseFloat(pmVnd[1].replace(/[,.\s]/g, ''));
                    if (Number.isFinite(vnd) && vnd >= 1000) rowPrice = Number((vnd / rate).toFixed(2));
                  }
                }
                break;
              }
              rowEl = rowEl.parentElement;
            }
            return { rowPrice, rowText };
          }, vndPerNdtRate)
          .catch(() => null);

        if (!meta) continue;
        if (!firstUsable) firstUsable = inp;

        if (targetMainPrice > 0 && meta.rowPrice !== null) {
          if (Math.abs(meta.rowPrice - targetMainPrice) <= 0.1) {
            return inp;
          }
          if (!hasBait || meta.rowPrice >= targetMainPrice * 0.85) {
            if (!firstNonBait) firstNonBait = inp;
          }
        } else if (!hasBait) {
          if (!firstNonBait) firstNonBait = inp;
        }
      }

      if (firstNonBait) return firstNonBait;
      return requirePriceMatch ? null : firstUsable;
    };

    const colorBtns = page.locator(
      '.module-od-sku-selection button.sku-filter-button, .module-od-sku-selection .transverse-filter button, .module-od-sku-selection [class*="prop-item"]'
    );
    const colorBtnCount = Math.min(24, await colorBtns.count().catch(() => 0));

    let qtyInput = null;
    // Uu tien 0: bam thang dung o bien the chinh theo variantIndex da xac minh o buoc duyet DOM
    if (preferredVariantIndex !== null && preferredVariantIndex < colorBtnCount) {
      const targetBtn = colorBtns.nth(preferredVariantIndex);
      if (await targetBtn.isVisible({ timeout: 800 }).catch(() => false)) {
        await targetBtn.click({ timeout: 3000 }).catch(() => {});
        await sleep(450);
        qtyInput = await findBestMainSkuInput(true);
      }
    }

    if (!qtyInput && colorBtnCount >= 2 && (preferredColor || mainColors.length > 0)) {
      const targetColorCandidates = [preferredColor, ...mainColors].filter(Boolean);
      const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
      const baitNormSet = new Set(baitColors.map(norm));

      for (const wantColor of targetColorCandidates) {
        const wantNorm = norm(wantColor);
        for (let b = 0; b < colorBtnCount; b++) {
          const btn = colorBtns.nth(b);
          if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) continue;
          const lbl = String((await btn.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
          const lblNorm = norm(lbl);
          if (!lblNorm || baitNormSet.has(lblNorm)) continue;
          if (lblNorm === wantNorm || lblNorm.includes(wantNorm) || wantNorm.includes(lblNorm)) {
            await btn.click({ timeout: 3000 }).catch(() => {});
            await sleep(450);
            qtyInput = await findBestMainSkuInput(true);
            if (qtyInput) break;
          }
        }
        if (qtyInput) break;
      }

      if (!qtyInput) {
        for (let b = 0; b < colorBtnCount; b++) {
          const btn = colorBtns.nth(b);
          if (!(await btn.isVisible({ timeout: 500 }).catch(() => false))) continue;
          const lbl = String((await btn.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
          if (!lbl || /order\s*now|立即|cart|加购|展开|收起|more/i.test(lbl)) continue;
          if (baitNormSet.has(norm(lbl))) continue;
          await btn.click({ timeout: 3000 }).catch(() => {});
          await sleep(420);
          qtyInput = await findBestMainSkuInput(true);
          if (qtyInput) break;
        }
      }
    }

    if (!qtyInput) {
      qtyInput = await findBestMainSkuInput(hasBait);
    }
    if (!qtyInput && !hasBait) {
      const firstProp = page
        .locator('.module-od-sku-selection [class*="sku-item"], .module-od-sku-selection .prop-item')
        .first();
      if (await firstProp.isVisible({ timeout: 1500 }).catch(() => false)) {
        await firstProp.click({ timeout: 3000 }).catch(() => {});
        await humanPause(450, 750);
        qtyInput = await findBestMainSkuInput(false);
      }
    }

    if (qtyInput) {
      await resetAllSkuInputsToZero();
      await qtyInput.scrollIntoViewIfNeeded().catch(() => {});
      await qtyInput.click({ timeout: 5000 }).catch(() => {});
      await qtyInput.fill('1').catch(() => {});
      await qtyInput.press('Enter').catch(() => {});
      await qtyInput.blur().catch(() => {});
      await humanPause(500, 900);
      let valNow = Number(await qtyInput.inputValue().catch(() => '0'));
      if (!Number.isFinite(valNow) || valNow < 1) {
        const rowPlus = qtyInput.locator('xpath=ancestor::*[contains(@class,"ant-input-number") or contains(@class,"sku")][1]//span[contains(@class,"anticon-plus")]').first();
        if (await rowPlus.isVisible({ timeout: 1200 }).catch(() => false)) {
          await rowPlus.click({ timeout: 4000 }).catch(() => {});
          await humanPause(500, 900);
          valNow = Number(await qtyInput.inputValue().catch(() => '0'));
        }
      }
      if (!Number.isFinite(valNow) || valNow < 1) {
        await qtyInput.click({ timeout: 3000 }).catch(() => {});
        await page.keyboard.press('Control+A').catch(() => {});
        await page.keyboard.type('1', { delay: 60 }).catch(() => {});
        await page.keyboard.press('Enter').catch(() => {});
        await humanPause(400, 700);
      }
    } else {
      return {
        checked: false,
        basePrice1688Ndt: safeFallback,
        ship1688Ndt: null,
        price1688Ndt: safeFallback,
        shippingCheckNote: hasBait
          ? 'Không khớp được đúng nút SKU sản phẩm chính trên DOM để sang thanh toán — đã giữ giá chính (bỏ qua mồi) chưa cộng ship nội địa'
          : 'Không chọn được SKU số lượng 1 để mở trang thanh toán 1688 — tạm dùng giá gốc chưa cộng ship nội địa'
      };
    }

    // 2. Bam "Order now" / "立即订购" / "Đặt ngay" sang trang xac nhan don (TUYET DOI KHONG bam Submit Order / 提交订单)
    const orderBtn = page
      .locator('button.v-button.primary, button, [role="button"]')
      .filter({ hasText: /^(Order\s*now|Buy\s*Now|立即订购|立即购买|立即下单|Đặt\s*ngay|Đặt\s*hàng\s*ngay|Mua\s*ngay)$/i })
      .first();

    const hasOrderBtn = await orderBtn.isVisible({ timeout: 6000 }).catch(() => false);
    if (!hasOrderBtn) {
      return {
        checked: false,
        basePrice1688Ndt: safeFallback,
        ship1688Ndt: null,
        price1688Ndt: safeFallback,
        shippingCheckNote:
          'Không thấy nút "Order now / 立即订购 / Đặt ngay" trên trang 1688 — tạm dùng giá gốc chưa cộng ship nội địa'
      };
    }
    const isOrderDisabled = await orderBtn.isDisabled().catch(() => false);
    if (isOrderDisabled) {
      await humanPause(500, 800);
    }

    const onNewPage = (p) => {
      if (!popup) popup = p;
    };
    ctx.on('page', onNewPage);
    try {
      await orderBtn.click({ timeout: 10000 });
      const navDeadline = Date.now() + 12000;
      while (Date.now() < navDeadline) {
        if (popup) break;
        if (/order\.1688\.com|smart_make_order|make_order/i.test(page.url())) break;
        await sleep(300);
      }
    } finally {
      ctx.off('page', onNewPage);
    }

    if (popup) {
      coPage = popup;
    } else if (/order\.1688\.com|smart_make_order|make_order/i.test(page.url())) {
      coPage = page;
    } else {
      const detailBlockAfter = await detect1688Block(page);
      if (detailBlockAfter.blocked) {
        const err = new Error(detailBlockAfter.reason || '1688 yêu cầu xác minh captcha/đăng nhập khi bấm đặt hàng.');
        err.code = 'MOCHI_1688_CAPTCHA';
        err.blockInfo = detailBlockAfter;
        throw err;
      }
      return {
        checked: false,
        basePrice1688Ndt: safeFallback,
        ship1688Ndt: null,
        price1688Ndt: safeFallback,
        shippingCheckNote:
          'Không mở được trang thanh toán 1688 (có thể sản phẩm yêu cầu MOQ > 1 hoặc cần chọn thêm phân loại) — tạm dùng giá gốc chưa cộng ship nội địa'
      };
    }

    await coPage.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});

    // 3. Cho trang smart_make_order.htm tinh xong gia + phi ship (toi da 15s), kiem tra captcha visible
    const waitDeadline = Date.now() + 15000;
    while (Date.now() < waitDeadline) {
      const blk = await detect1688Block(coPage);
      if (blk.blocked) {
        const err = new Error(blk.reason || '1688 hiện slider captcha / yêu cầu đăng nhập tại trang thanh toán.');
        err.code = 'MOCHI_1688_CAPTCHA';
        err.blockInfo = blk;
        throw err;
      }
      const ready = await coPage
        .evaluate(() => {
          const box = document.querySelector('.sub-summary-container');
          if (!box) return false;
          const txt = box.innerText || '';
          return /[¥￥]\s*\d/.test(txt);
        })
        .catch(() => false);
      if (ready) break;
      await sleep(500);
    }

    await humanPause(1000, 1600);

    const finalBlk = await detect1688Block(coPage);
    if (finalBlk.blocked) {
      const err = new Error(finalBlk.reason || '1688 hiện slider captcha / yêu cầu đăng nhập tại trang thanh toán.');
      err.code = 'MOCHI_1688_CAPTCHA';
      err.blockInfo = finalBlk;
      throw err;
    }

    // 4. Doc DOM trang smart_make_order.htm (dia chi kho Trung, Item subtotal ¥, Shipping fee ¥)
    const parsed = await coPage.evaluate(() => {
      const clean = (s, max = 300) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max);
      const isVis = (el) => {
        if (!el || !el.isConnected) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const parseRmb = (txt) => {
        const m = String(txt || '').match(/(?:CN)?[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/i);
        if (!m) return null;
        const v = parseFloat(m[1].replace(/\s+/g, ''));
        return Number.isFinite(v) && v >= 0 ? v : null;
      };

      const addrPlaceEl = document.querySelector('.address-place');
      const addrSubjectEl = document.querySelector('.address-subject');
      const addrWrapEl =
        document.querySelector('.address-content') ||
        document.querySelector('.address-wrapper') ||
        document.querySelector('.address-container');

      const addrPlace = addrPlaceEl && isVis(addrPlaceEl) ? clean(addrPlaceEl.innerText, 260) : '';
      const addrSubject = addrSubjectEl && isVis(addrSubjectEl) ? clean(addrSubjectEl.innerText, 160) : '';
      const addrFull = addrWrapEl && isVis(addrWrapEl) ? clean(addrWrapEl.innerText, 300) : '';
      const addrCombined = (addrPlace + ' ' + addrSubject).trim() || addrFull;

      let addressStatus = 'MISSING';
      if (
        !addrCombined ||
        (/add\s*(?:a\s*)?(?:new\s*)?(?:shipping\s*)?address|no\s*shipping\s*address|新增收货地址|添加收货地址|请填写收货地址/i.test(
          addrCombined
        ) &&
          addrPlace.length < 6)
      ) {
        addressStatus = 'MISSING';
      } else {
        const hasChinaMarker =
          /广西|凭祥|崇左|广东|浙江|江苏|福建|上海|北京|深圳|广州|杭州|义乌|仓库|省|自治区|市.*(?:区|县|镇)|guangxi|pingxiang|chongzuo|guangdong|zhejiang|jiangsu|fujian|shanghai|beijing|mainland\s*china|china|warehouse|hqc31916|kg34/i.test(
            addrCombined
          );
        const hasNonChinaMarker =
          /viet\s*nam|vietnam|越南|hà\s*nội|hanoi|ho\s*chi\s*minh|sài\s*gòn|đà\s*nẵng|\+84/i.test(addrCombined);
        if (hasNonChinaMarker && !hasChinaMarker) {
          addressStatus = 'NON_CHINA';
        } else if (hasChinaMarker) {
          addressStatus = 'CHINA_OK';
        } else if (addrPlace.length >= 6) {
          addressStatus = 'UNKNOWN_OK';
        }
      }

      let itemSubtotalNdt = null;
      let shippingFeeNdt = null;
      let piecesCount = 1;

      const listItems = Array.from(
        document.querySelectorAll('.sub-summary-container .list-item, .order-footer .list-item')
      ).filter(isVis);

      for (const item of listItems) {
        const titleEl = item.querySelector('.list-item-title');
        const subTitleEl = item.querySelector('.list-item-sub-title');
        const amtEl = item.querySelector('.amount-inner, .amount-container');
        const titleText = clean(titleEl ? titleEl.innerText : item.innerText, 160);
        const subTitleText = clean(subTitleEl ? subTitleEl.innerText : '', 100);
        const rowText = clean(item.innerText, 220);
        const amtText = clean(amtEl ? amtEl.innerText : rowText, 120);

        if (itemSubtotalNdt === null && /item\s*subtotal|merchandise|货品总价|商品总价|商品金额|tổng\s*phụ|tổng\s*tiền\s*hàng|tiền\s*hàng/i.test(titleText)) {
          const val = parseRmb(amtText) ?? parseRmb(rowText);
          if (val !== null && val > 0) itemSubtotalNdt = val;
          const pm = (subTitleText || rowText).match(/(\d+)\s*(?:pieces?|pcs|件|cái|chiếc|sản\s*phẩm|sp)/i);
          if (pm) {
            const pNum = parseInt(pm[1], 10);
            if (Number.isInteger(pNum) && pNum >= 1) piecesCount = pNum;
          }
          continue;
        }

        if (
          shippingFeeNdt === null &&
          /(?:shipping\s*fee|freight|estimated\s*shipping|运费|快递费?|phí\s*vận\s*chuyển|phí\s*giao\s*hàng|phí\s*ship)/i.test(titleText) &&
          !/return\s*shipping|退货|险|coverage|保|trả\s*hàng|hoàn\s*hàng/i.test(titleText)
        ) {
          const val = parseRmb(amtText) ?? parseRmb(rowText);
          if (val !== null && val >= 0) {
            shippingFeeNdt = val;
          } else if (/包邮|免运费|免邮|\bfree\b|miễn\s*phí/i.test(rowText)) {
            shippingFeeNdt = 0;
          }
        }
      }

      // Fallback regex tren .sub-summary-container / body text neu khong match cau truc .list-item
      const summaryText = clean(
        (document.querySelector('.sub-summary-container') || document.body || {}).innerText || '',
        2500
      );
      if (itemSubtotalNdt === null) {
        const mSub = summaryText.match(
          /(?:Item\s*subtotal|货品总价|商品总价)[^¥￥]{0,45}[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?)/i
        );
        if (mSub) {
          const v = parseFloat(mSub[1].replace(/\s+/g, ''));
          if (Number.isFinite(v) && v > 0) itemSubtotalNdt = v;
        }
      }
      if (shippingFeeNdt === null) {
        const sanitized = summaryText.replace(/return\s*shipping[^\n]{0,40}|退货运费险[^\n]{0,20}/gi, '');
        const mShip = sanitized.match(
          /(?:Shipping\s*fee|运费|快递费)[^¥￥]{0,25}(?:(包邮|免运费|免邮|Free)|[¥￥]\s*(\d+(?:\s*\.\s*\d{1,2})?))/i
        );
        if (mShip) {
          if (mShip[1]) {
            shippingFeeNdt = 0;
          } else if (mShip[2]) {
            const v = parseFloat(mShip[2].replace(/\s+/g, ''));
            if (Number.isFinite(v) && v >= 0) shippingFeeNdt = v;
          }
        }
      }

      return {
        url: window.location.href,
        addressStatus,
        addrPlace,
        itemSubtotalNdt,
        shippingFeeNdt,
        piecesCount
      };
    });

    if (parsed.addressStatus === 'MISSING') {
      return {
        checked: false,
        basePrice1688Ndt: safeFallback,
        ship1688Ndt: null,
        price1688Ndt: safeFallback,
        shippingCheckNote:
          'Cảnh báo: Tài khoản 1688 chưa có địa chỉ giao hàng trên trang thanh toán — tạm dùng giá gốc chưa cộng ship nội địa Trung'
      };
    }

    if (parsed.addressStatus === 'NON_CHINA') {
      return {
        checked: false,
        basePrice1688Ndt: safeFallback,
        ship1688Ndt: null,
        price1688Ndt: safeFallback,
        shippingCheckNote:
          'Cảnh báo: Địa chỉ giao hàng 1688 đang là Việt Nam/quốc tế (chưa chọn kho nội địa Trung) — tạm dùng giá gốc chưa cộng ship nội địa'
      };
    }

    const safePieces = Number.isInteger(parsed.piecesCount) && parsed.piecesCount >= 1 ? parsed.piecesCount : 1;
    const checkoutUnitBase =
      parsed.itemSubtotalNdt !== null && parsed.itemSubtotalNdt > 0
        ? Number((parsed.itemSubtotalNdt / safePieces).toFixed(2))
        : safeFallback;
    const basePrice1688Ndt =
      hasBait && targetMainPrice > 0 && checkoutUnitBase < targetMainPrice * 0.85
        ? targetMainPrice
        : checkoutUnitBase;

    if (parsed.shippingFeeNdt !== null && parsed.shippingFeeNdt >= 0) {
      const ship1688Ndt = Number(parsed.shippingFeeNdt.toFixed(2));
      const price1688Ndt = Number((basePrice1688Ndt + ship1688Ndt).toFixed(2));
      const shippingCheckNote =
        safePieces > 1
          ? `MOQ tối thiểu ${safePieces} sp trên 1688 (đơn giá gốc đã chia về 1 sp; phí ship nội địa theo đơn ${safePieces} sp)`
          : '';
      return {
        checked: true,
        basePrice1688Ndt,
        ship1688Ndt,
        price1688Ndt,
        shippingCheckNote,
        addressText: parsed.addrPlace || ''
      };
    }

    return {
      checked: false,
      basePrice1688Ndt,
      ship1688Ndt: null,
      price1688Ndt: basePrice1688Ndt,
      shippingCheckNote:
        'Không đọc được dòng phí vận chuyển (Shipping fee / 运费) trên trang thanh toán 1688 — tạm dùng giá gốc'
    };
  } catch (err) {
    if (err && err.code === 'MOCHI_1688_CAPTCHA') {
      throw err;
    }
    const shortErr = String((err && err.message) || err || 'Không rõ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    console.warn('[mochi:checkout-ship] Loi kiem tra phi ship 1688:', shortErr);
    return {
      checked: false,
      basePrice1688Ndt: safeFallback,
      ship1688Ndt: null,
      price1688Ndt: safeFallback,
      shippingCheckNote: `Lỗi khi mở trang thanh toán 1688 để kiểm tra phí ship — tạm dùng giá gốc chưa cộng ship nội địa (chi tiết: ${shortErr})`
    };
  } finally {
    // TUYET DOI KHONG bam nut gui don / thanh toan. Dong tab checkout sach se!
    if (popup) {
      await popup.close().catch(() => {});
    } else if (coPage === page && /order\.1688\.com/i.test(page.url())) {
      await page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    }
  }
}

async function downloadImageBufferWithContext(context, primaryUrl, fallbackUrl = '') {
  const urls = [primaryUrl, fallbackUrl].filter(Boolean);
  for (const u of urls) {
    try {
      const resp = await context.request.get(u, {
        timeout: 20000,
        headers: { Referer: 'https://detail.1688.com/' }
      });
      if (!resp.ok()) continue;
      const ct = String(resp.headers()['content-type'] || '').toLowerCase();
      if (ct && !ct.includes('image') && !ct.includes('octet-stream')) continue;
      const buf = await resp.body();
      if (buf && buf.length >= 12000) {
        return { buf, contentType: ct || 'image/jpeg', url: u };
      }
    } catch (_) {}
  }
  return null;
}

function selectShopsForScanRun(shopUrls = [], shopMeta = {}, maxShopsPerRun = 0) {
  const { urls: uniqueUrls, removedDuplicates } = dedupeShopUrls(shopUrls);
  const metaMap = shopMeta && typeof shopMeta === 'object' ? shopMeta : {};

  const decorated = uniqueUrls.map((url, idx) => {
    const key = normalizeShopUrlKey(url);
    const meta = metaMap[key] || metaMap[url] || null;
    const rawTs = meta && meta.lastScannedAt ? new Date(meta.lastScannedAt).getTime() : NaN;
    const lastScannedMs = Number.isFinite(rawTs) ? rawTs : null;
    return { url, key, idx, lastScannedMs };
  });

  // Xoay vong cong bang: shop chua tung quet (null) len dau -> tiep den shop quet lau nhat (lastScannedMs nho nhat)
  decorated.sort((a, b) => {
    if (a.lastScannedMs === null && b.lastScannedMs !== null) return -1;
    if (a.lastScannedMs !== null && b.lastScannedMs === null) return 1;
    if (a.lastScannedMs !== null && b.lastScannedMs !== null && a.lastScannedMs !== b.lastScannedMs) {
      return a.lastScannedMs - b.lastScannedMs;
    }
    return a.idx - b.idx;
  });

  const safeMaxShops = Number.isFinite(Number(maxShopsPerRun)) && Number(maxShopsPerRun) > 0
    ? Math.floor(Number(maxShopsPerRun))
    : 0;
  const orderedAll = decorated.map((d) => d.url);
  const selectedShops = safeMaxShops > 0 ? orderedAll.slice(0, safeMaxShops) : orderedAll;

  return {
    selectedShops,
    orderedAll,
    totalUniqueShops: uniqueUrls.length,
    removedDuplicates
  };
}

async function runGlobalBudgetShopLoop({
  shopUrls = [],
  shopMeta = {},
  maxShopsPerRun = 0,
  maxDraftsPerRun = 0,
  topPerShop = 2,
  processShopFn
} = {}) {
  const { selectedShops, totalUniqueShops, removedDuplicates } = selectShopsForScanRun(
    shopUrls,
    shopMeta,
    maxShopsPerRun
  );
  const safeMaxDrafts = Number.isFinite(Number(maxDraftsPerRun)) && Number(maxDraftsPerRun) > 0
    ? Math.floor(Number(maxDraftsPerRun))
    : 0;
  const safeTop = Math.min(20, Math.max(1, Math.floor(Number(topPerShop) || 2)));

  let totalCreatedDrafts = 0;
  const processedShops = [];
  let globalStoppedByDrafts = false;

  for (let i = 0; i < selectedShops.length; i++) {
    if (safeMaxDrafts > 0 && totalCreatedDrafts >= safeMaxDrafts) {
      globalStoppedByDrafts = true;
      break;
    }
    const remainingBudget = safeMaxDrafts > 0 ? Math.max(0, safeMaxDrafts - totalCreatedDrafts) : safeTop;
    const effectiveTopForShop = Math.min(safeTop, remainingBudget);
    const shopUrl = selectedShops[i];
    const shopRes = await processShopFn({
      shopUrl,
      shopIndex: i,
      totalSelectedShops: selectedShops.length,
      effectiveTopForShop,
      remainingDraftBudget: safeMaxDrafts > 0 ? remainingBudget : null
    });
    processedShops.push(shopUrl);
    const createdHere = Number(shopRes && shopRes.createdDrafts) || 0;
    totalCreatedDrafts += createdHere;
    if (safeMaxDrafts > 0 && totalCreatedDrafts >= safeMaxDrafts) {
      globalStoppedByDrafts = true;
      break;
    }
    if (shopRes && shopRes.stopAll) break;
  }

  return {
    selectedShops,
    processedShops,
    totalUniqueShops,
    removedDuplicates,
    totalCreatedDrafts,
    globalStoppedByDrafts
  };
}

async function validateMochiScan1688BeforeRun(options = {}) {
  if (scanRunning) {
    throw new Error('Đang chạy quét shop 1688. Vui lòng đợi quét xong hoặc bấm Dừng quét.');
  }
  if (loginContexts['1688'] || loginOpening['1688']) {
    throw new Error('Cửa sổ "Đăng nhập 1688" đang mở. Hãy đóng cửa sổ đó lại trước khi bấm Quét Shop 1688.');
  }
  const config = await loadMochiConfig();
  if (!Array.isArray(config.shopUrls) || config.shopUrls.length === 0) {
    throw new Error('Chưa có Link Shop 1688 nào trong Mục 1 (Cấu hình). Hãy nhập ít nhất 1 link shop và bấm Lưu.');
  }
  const { apiKey } = resolveEffectiveGeminiApiKey(config);
  if (!apiKey) {
    throw new Error('Chưa cấu hình Gemini API Key (cả trong Mochi-Auto lẫn fallback Threads Auto-Comment).');
  }
  const exchangeRateCny = Number(config.exchangeRateCny);
  const fixedMarkupVnd = Number(config.fixedMarkupVnd);
  if (!Number.isFinite(exchangeRateCny) || exchangeRateCny <= 0) {
    throw new Error('Cấu hình Tỉ giá NDT (đ) không hợp lệ — vui lòng nhập số dương (> 0) và bấm Lưu cấu hình ở Giai đoạn 2.');
  }
  if (!Number.isFinite(fixedMarkupVnd) || fixedMarkupVnd < 0) {
    throw new Error('Cấu hình Cộng cứng (đ) không hợp lệ — vui lòng nhập số >= 0 và bấm Lưu cấu hình ở Giai đoạn 2.');
  }
  const rawLimit = options.limitPerShop !== undefined ? options.limitPerShop : config.scanLimitPerShop;
  const limitPerShop = Math.min(500, Math.max(3, Math.floor(Number(rawLimit) || 15)));
  const rawTop = options.topPerShop !== undefined ? options.topPerShop : config.scanTopPerShop;
  const topPerShop = Math.min(20, Math.max(1, Math.floor(Number(rawTop) || 2)));
  const rawMaxShops = options.maxShopsPerRun !== undefined ? options.maxShopsPerRun : config.maxShopsPerRun;
  const maxShopsPerRun = Number.isFinite(Number(rawMaxShops)) && Number(rawMaxShops) >= 0 ? Math.min(200, Math.floor(Number(rawMaxShops))) : 0;
  const rawMaxDrafts = options.maxDraftsPerRun !== undefined ? options.maxDraftsPerRun : config.maxDraftsPerRun;
  const maxDraftsPerRun = Number.isFinite(Number(rawMaxDrafts)) && Number(rawMaxDrafts) >= 0 ? Math.min(500, Math.floor(Number(rawMaxDrafts))) : 0;
  const rawSkipDup = options.skipDuplicateDays !== undefined ? options.skipDuplicateDays : config.skipDuplicateDays;
  const skipDuplicateDays =
    rawSkipDup !== undefined && rawSkipDup !== null && rawSkipDup !== '' && Number.isFinite(Number(rawSkipDup)) && Number(rawSkipDup) >= 0
      ? Math.min(365, Math.floor(Number(rawSkipDup)))
      : 20;
  return {
    config,
    apiKey,
    limitPerShop,
    topPerShop,
    maxShopsPerRun,
    maxDraftsPerRun,
    skipDuplicateDays,
    costOptions: { exchangeRateCny, fixedMarkupVnd: Math.round(fixedMarkupVnd) }
  };
}

async function runMochiScan1688(options = {}) {
  const { config, apiKey, limitPerShop, topPerShop, maxShopsPerRun, maxDraftsPerRun, skipDuplicateDays, costOptions } =
    await validateMochiScan1688BeforeRun(options);

  const { selectedShops, totalUniqueShops, removedDuplicates } = selectShopsForScanRun(
    config.shopUrls,
    config.shopMeta || {},
    maxShopsPerRun
  );
  if (removedDuplicates > 0) {
    console.log(`[mochi:scan] Da tu dong khu ${removedDuplicates} link shop trung lap truoc khi quet.`);
  }
  if (maxShopsPerRun > 0 && selectedShops.length < totalUniqueShops) {
    console.log(`[mochi:scan] Xoay vong chon ${selectedShops.length}/${totalUniqueShops} shop uu tien (chua quet / lau chua quet nhat).`);
  }

  scanRunning = true;
  scanStopRequested = false;
  scanState.running = true;
  scanState.startedAt = new Date().toISOString();
  scanState.finishedAt = null;
  scanState.phase = 'OPENING';
  scanState.captchaBlocked = false;
  scanState.captchaUrl = '';
  scanState.currentShopIndex = 0;
  scanState.totalShops = selectedShops.length;
  scanState.currentShopUrl = '';
  scanState.scannedCount = 0;
  scanState.skippedRecent20dCount = 0;
  scanState.selectedCount = 0;
  scanState.createdDraftsCount = 0;
  scanState.createdPostIds = [];
  resetMochiAiTracking();
  scanState.lastError = null;
  scanState.lastSummary = null;
  scanState.message = 'Đang mở Chrome profile 1688...';

  let ctx = null;
  let hadClean1688Page = false;
  let restore1688Attempted = false;
  let openedDetailCount = 0;
  try {
    const existingPosts = await readMochiPosts();
    const sessionRecentLines = extractRecentMochiContentLines(existingPosts, 12);
    const seenHistory = await readMochiSeenHistory(skipDuplicateDays);
    const exclusionSet = buildMochiExclusionSet(existingPosts, seenHistory, skipDuplicateDays);
    console.log(
      skipDuplicateDays > 0
        ? `[mochi:scan] Chống trùng đang BẬT: bỏ qua mẫu trùng trong ${skipDuplicateDays} ngày gần nhất (active=${exclusionSet.activePostsBlocked}, history=${exclusionSet.historyBlocked}).`
        : '[mochi:scan] Chống trùng đang TẮT (skipDuplicateDays = 0).'
    );

    ctx = await launchChromeContext(MOCHI_PROFILE_1688_DIR, { viewport: null });
    const page = ctx.pages()[0] || (await ctx.newPage());
    if (config.autoMinimizeBrowser) {
      await minimizeBrowserWindow(ctx, page, { loginOnly: false }).catch(() => {});
    }

    for (let sIdx = 0; sIdx < selectedShops.length; sIdx++) {
      if (scanStopRequested) break;
      if (maxDraftsPerRun > 0 && scanState.createdDraftsCount >= maxDraftsPerRun) {
        const globalMsg = `Đã đạt ngân sách phiên: ${scanState.createdDraftsCount}/${maxDraftsPerRun} bài DRAFT — dừng sớm để tiết kiệm token Gemini.`;
        console.log(`[mochi:scan] ${globalMsg}`);
        scanState.message = globalMsg;
        break;
      }

      const shopUrl = selectedShops[sIdx];
      scanState.currentShopIndex = sIdx + 1;
      scanState.currentShopUrl = shopUrl;
      scanState.phase = 'SCANNING_SHOP';
      scanState.message = `Đang quét shop ${sIdx + 1}/${selectedShops.length}: ${shopUrl}`;

      const scanShopOnce = () =>
        scanSingle1688ShopList(page, shopUrl, limitPerShop, {
          exclusionSet,
          maxPagesPerShop: MOCHI_MAX_PAGES_PER_SHOP,
          returnMeta: true,
          onPageProgress: ({ pageNum, pageOfferCount }) => {
            scanState.message = `Đang quét shop ${sIdx + 1}/${selectedShops.length} (trang ${pageNum}/${MOCHI_MAX_PAGES_PER_SHOP}, thấy ${pageOfferCount} mẫu)...`;
          }
        });

      let shopScanRes;
      try {
        shopScanRes = await scanShopOnce();
      } catch (scanErr) {
        const isPureLoginRedirect = Boolean(
          scanErr &&
          scanErr.code === 'MOCHI_1688_CAPTCHA' &&
          scanErr.blockInfo &&
          scanErr.blockInfo.isLogin &&
          !scanErr.blockInfo.isCaptcha
        );
        if (isPureLoginRedirect && !restore1688Attempted) {
          restore1688Attempted = true;
          scanState.message = 'Phát hiện 1688 yêu cầu đăng nhập — đang thử khôi phục phiên từ bản backup...';
          const restored = await tryRestore1688StorageState(ctx, page, shopUrl);
          if (restored) {
            scanState.message = `Đã tự khôi phục phiên 1688 từ bản backup — tiếp tục quét shop ${sIdx + 1}/${selectedShops.length}...`;
            shopScanRes = await scanShopOnce();
          } else {
            throw scanErr;
          }
        } else {
          throw scanErr;
        }
      }
      hadClean1688Page = true;
      const uniqueOffers = shopScanRes.newOffers || [];
      const skippedDupHere = shopScanRes.skippedDupCount || 0;
      const totalScannedHere = shopScanRes.totalScannedCount || 0;
      const shopNameHere = shopScanRes.shopName || '';
      scanState.scannedCount += totalScannedHere;

      if (totalScannedHere === 0) {
        await updateMochiShopMeta(shopUrl, {
          lastScannedAt: toVietnamIsoString(new Date()),
          ...(shopNameHere ? { shopName: shopNameHere } : {}),
          lastPassedCount: 0,
          lastScannedCount: 0
        }).catch(() => {});
        scanState.message = `Shop ${sIdx + 1}/${selectedShops.length} không trả về sản phẩm nào, chuyển shop tiếp...`;
        continue;
      }

      if (scanStopRequested) break;

      if (skippedDupHere > 0) {
        scanState.skippedRecent20dCount += skippedDupHere;
        console.log(
          `[mochi:scan] Shop ${sIdx + 1}: quét ${shopScanRes.pagesVisited} trang (${totalScannedHere} mẫu, dừng: ${shopScanRes.stopReason}) — bỏ qua ${skippedDupHere} mẫu trùng ${skipDuplicateDays} ngày, còn ${uniqueOffers.length} mẫu mới.`
        );
      }
      if (uniqueOffers.length === 0) {
        await updateMochiShopMeta(shopUrl, {
          lastScannedAt: toVietnamIsoString(new Date()),
          ...(shopNameHere ? { shopName: shopNameHere } : {}),
          lastPassedCount: 0,
          lastScannedCount: totalScannedHere
        }).catch(() => {});
        scanState.message = `Shop ${sIdx + 1}/${selectedShops.length}: đã quét ${shopScanRes.pagesVisited} trang và bỏ qua toàn bộ ${totalScannedHere} mẫu trùng ${skipDuplicateDays} ngày, chuyển shop tiếp...`;
        continue;
      }

      const poolForAi = uniqueOffers;
      const remainingDraftBudget = maxDraftsPerRun > 0 ? Math.max(0, maxDraftsPerRun - scanState.createdDraftsCount) : topPerShop;
      const effectiveTopForShop = Math.min(topPerShop, remainingDraftBudget);

      scanState.phase = 'AI_SCORING';
      const skipDupHint = skippedDupHere > 0 ? ` (đã bỏ qua ${skippedDupHere} mẫu trùng sau ${shopScanRes.pagesVisited} trang)` : '';
      scanState.message = `Đang chấm điểm ${poolForAi.length} sản phẩm mới kèm ảnh bằng Gemini${skipDupHint} (Shop ${sIdx + 1}/${selectedShops.length})...`;
      const scoreLabel = `Đang chấm điểm ${poolForAi.length} sản phẩm kèm ảnh bằng Gemini (Shop ${sIdx + 1}/${selectedShops.length})`;
      const { picks, modelUsed, rejectedCount, rejectedDetails, error: scoreErr } = await score1688OffersWithGemini(
        poolForAi,
        config.criteria,
        apiKey,
        effectiveTopForShop,
        scoreLabel,
        {
          ctx,
          batchSize: MOCHI_AI_SCORE_BATCH_SIZE,
          shopIndex: sIdx + 1,
          onEarlyStop: ({ message }) => {
            scanState.message = message;
          }
        }
      );
      if (rejectedCount > 0) {
        console.log(
          `[mochi:scan] Shop ${sIdx + 1}: đạt tiêu chí ${picks.length}/${poolForAi.length} mẫu (đã loại ${rejectedCount} mẫu không đạt tiêu chí${scoreErr ? `, lỗi AI: ${scoreErr}` : ''}).`
        );
        const rejLines = formatRejectedOfferLogLines(sIdx + 1, rejectedDetails, 20);
        for (const rl of rejLines) {
          console.log(rl);
        }
      }
      if (!picks.length) {
        await updateMochiShopMeta(shopUrl, {
          lastScannedAt: toVietnamIsoString(new Date()),
          ...(shopNameHere ? { shopName: shopNameHere } : {}),
          lastPassedCount: 0,
          lastScannedCount: totalScannedHere
        }).catch(() => {});
        scanState.message = scoreErr
          ? `Shop ${sIdx + 1}/${selectedShops.length}: lỗi chấm điểm AI (${scoreErr}) — bỏ qua ${poolForAi.length} mẫu (không tạo DRAFT fallback), chuyển shop tiếp...`
          : `Shop ${sIdx + 1}/${selectedShops.length}: 0/${poolForAi.length} mẫu đạt tiêu chí (đã loại ${rejectedCount} mẫu không đạt), chuyển shop tiếp...`;
        continue;
      }
      scanState.selectedCount += picks.length;
      if (rejectedCount > 0) {
        scanState.message = `Shop ${sIdx + 1}/${selectedShops.length}: chọn ${picks.length}/${poolForAi.length} mẫu đạt tiêu chí (đã loại ${rejectedCount} mẫu không đạt)...`;
      }

      for (let pIdx = 0; pIdx < picks.length; pIdx++) {
        if (scanStopRequested) break;
        if (maxDraftsPerRun > 0 && scanState.createdDraftsCount >= maxDraftsPerRun) {
          break;
        }
        const { offer, score, isFullSet: scoreIsFullSet, reason } = picks[pIdx];
        scanState.phase = 'FETCHING_DETAIL';
        scanState.message = `Đang bóc chi tiết & tải ảnh mẫu ${pIdx + 1}/${picks.length} (ID ${offer.offerId}, AI ${score}/100)...`;

        if (openedDetailCount > 0 && openedDetailCount % 5 === 0) {
          console.log(`[mochi:scan] Nghỉ hạ nhiệt 10–15s sau ${openedDetailCount} trang detail.1688.com...`);
          scanState.message = `Đang nghỉ hạ nhiệt 10–15s sau ${openedDetailCount} mẫu chi tiết để tránh captcha 1688...`;
          await humanPause(10000, 15000);
        }
        await humanPause(4000, 7000);
        openedDetailCount += 1;
        const detail = await scrape1688ProductDetail(page, offer, costOptions);

        // Lop B: Gemini phan loai SKU (MAIN_SET_FULL / MAIN_ITEM / DECOY_OR_ACCESSORY) cho Top 1-3 co >= 2 bien the
        if (
          detail &&
          detail.variantAnalysis &&
          Array.isArray(detail.variantAnalysis.allGroups) &&
          detail.variantAnalysis.allGroups.length >= 2 &&
          apiKey
        ) {
          scanState.message = `Đang dùng Gemini Vision phân loại biến thể mẫu ${pIdx + 1}/${picks.length} (ID ${offer.offerId})...`;
          const refinedAnalysis = await classifyVariantsWithGeminiVision(ctx, detail, apiKey, {
            contextLabel: `Gemini Vision phân loại biến thể mẫu ${offer.offerId}`,
            costOptions
          });
          if (refinedAnalysis) {
            const prevIdx =
              detail.variantAnalysis.preferredVariant && Number.isInteger(detail.variantAnalysis.preferredVariant.variantIndex)
                ? detail.variantAnalysis.preferredVariant.variantIndex
                : null;
            detail.variantAnalysis = refinedAnalysis;
            if (refinedAnalysis.mainPrice > 0) {
              detail.priceNdt = refinedAnalysis.mainPrice;
            }
            const nextIdx =
              refinedAnalysis.preferredVariant && Number.isInteger(refinedAnalysis.preferredVariant.variantIndex)
                ? refinedAnalysis.preferredVariant.variantIndex
                : null;
            if (nextIdx !== null && nextIdx !== prevIdx) {
              const vBtns = page.locator(
                '.module-od-sku-selection button.sku-filter-button, .module-od-sku-selection .transverse-filter button, .module-od-sku-selection [class*="prop-item"]'
              );
              await vBtns.nth(nextIdx).click({ timeout: 2500 }).catch(() => {});
              await sleep(350);
            }
          }
        }

        // Kiem tra gia goc + phi ship noi dia Trung cho 1 sp tren trang thanh toan 1688 (chi cho Top 1-3 AI chon)
        scanState.phase = 'CHECKING_SHIPPING';
        scanState.message = `Đang kiểm tra giá + ship nội địa Trung (1 sp) mẫu ${pIdx + 1}/${picks.length} (ID ${offer.offerId})...`;
        const checkoutPricing = await check1688CheckoutPriceAndShip(ctx, page, detail.priceNdt, detail.variantAnalysis);
        const effectivePriceNdt =
          checkoutPricing && checkoutPricing.price1688Ndt > 0 ? checkoutPricing.price1688Ndt : detail.priceNdt;

        // Tai 4-6 anh goc dep nhat ve E:\My Drive\WorkSpace\Mochi qua chong trung SHA-256
        const savedImages = [];
        const savedHashes = new Set();
        const maxImages = 6;
        for (let i = 0; i < detail.imageCandidates.length && savedImages.length < maxImages; i++) {
          const cand = detail.imageCandidates[i];
          const dl = await downloadImageBufferWithContext(ctx, cand.primary, cand.fallback);
          if (!dl) continue;
          const saved = await saveMochiMediaBuffer(
            `1688-${offer.offerId}-${i + 1}.jpg`,
            dl.buf,
            dl.contentType,
            config.mediaDir
          );
          if (!savedHashes.has(saved.sha256)) {
            savedHashes.add(saved.sha256);
            savedImages.push(saved.mediaPath);
          }
        }

        // Neu chua boc duoc text size, thu AI nhin anh bang size du phong (neu co)
        let finalSizeText = detail.sizeText;
        let sizeNote = '';
        if (!finalSizeText && detail.sizeChartImgUrl) {
          const scDl = await downloadImageBufferWithContext(ctx, detail.sizeChartImgUrl);
          if (scDl) {
            finalSizeText = await extractSizeFromChartImageWithGemini(apiKey, scDl.buf, scDl.contentType);
          }
        }
        if (!finalSizeText) {
          sizeNote = 'Chưa bóc được size tự động — vui lòng xem ảnh bảng size trên link 1688';
        }

        // Chot chan trung cuoi truoc khi tao DRAFT: kiem tra lai tieu de chi tiet & bo anh SHA-256 (bat 2 link khac ID ban cung 1 mau)
        const finalDupCheck = isOfferExcluded(
          { offerId: offer.offerId, detailUrl: offer.detailUrl, title: detail.detailTitle || detail.title },
          exclusionSet
        );
        const dupByImages = hasDuplicateImagesInExclusion(Array.from(savedHashes), exclusionSet);
        if (finalDupCheck.excluded || dupByImages) {
          scanState.skippedRecent20dCount += 1;
          console.log(
            `[mochi:scan] Bo qua mau ${offer.offerId} o chot chan cuoi (ly do: ${dupByImages ? 'trung anh SHA-256' : finalDupCheck.reason}).`
          );
          addPostToExclusionSet(exclusionSet, {
            offerId: offer.offerId,
            detailUrl: offer.detailUrl,
            title: detail.title,
            imageHashes: Array.from(savedHashes)
          });
          continue;
        }

        scanState.phase = 'CREATING_DRAFT';
        scanState.message = `Đang viết content AI & tạo bài nháp DRAFT cho mẫu ${offer.offerId}...`;

        const splitSetMeta =
          detail.variantAnalysis && detail.variantAnalysis.splitSet && detail.variantAnalysis.splitSet.enabled
            ? detail.variantAnalysis.splitSet
            : null;
        const ship1688ForSplit =
          checkoutPricing &&
          checkoutPricing.ship1688Ndt !== null &&
          Number.isFinite(Number(checkoutPricing.ship1688Ndt)) &&
          Number(checkoutPricing.ship1688Ndt) >= 0
            ? Number(Number(checkoutPricing.ship1688Ndt).toFixed(2))
            : 0;
        const finalSplitPricing = splitSetMeta
          ? calculateMochiSplitPricing(splitSetMeta.items, {
              ship1688Ndt: ship1688ForSplit,
              fullsetDiscountVnd: 10000,
              ...costOptions
            })
          : null;
        const savedPrice1688Ndt =
          finalSplitPricing && finalSplitPricing.enabled
            ? Number(finalSplitPricing.items.reduce((s, it) => s + it.totalNdt, 0).toFixed(2))
            : effectivePriceNdt;
        const savedBasePrice1688Ndt =
          finalSplitPricing && finalSplitPricing.enabled
            ? Number(finalSplitPricing.items.reduce((s, it) => s + it.baseNdt, 0).toFixed(2))
            : (checkoutPricing ? checkoutPricing.basePrice1688Ndt : null);
        const savedShip1688Ndt = checkoutPricing ? checkoutPricing.ship1688Ndt : null;
        const savedQuantity =
          finalSplitPricing && finalSplitPricing.enabled ? finalSplitPricing.items.length : 1;
        const savedPriceNote =
          finalSplitPricing && finalSplitPricing.enabled
            ? formatMochiSplitPriceNote(finalSplitPricing)
            : (detail.variantAnalysis ? detail.variantAnalysis.priceNote : '');

        const cost = calculateMochiCost(savedPrice1688Ndt, savedQuantity, costOptions);
        const postCode = await generateNextMochiPostCode();
        const keywordFullSet =
          detectIsFullSetFromText(detail.title) || detectIsFullSetFromText(detail.detailTitle);
        let aiContent = '';
        let aiIsFullSet = null;
        try {
          const aiRes = await generateMochiAiContent({
            postCode,
            title: detail.title,
            price1688Ndt: savedPrice1688Ndt,
            quantity: savedQuantity,
            sizeText: finalSizeText,
            criteria: config.criteria,
            exchangeRateCny: costOptions.exchangeRateCny,
            fixedMarkupVnd: costOptions.fixedMarkupVnd,
            imagePath: savedImages[0] || '',
            recentLines: sessionRecentLines,
            _contextLabel: `Đang viết content AI cho mẫu ${offer.offerId}`
          });
          aiContent = aiRes.aiContent;
          if (typeof aiRes.isFullSet === 'boolean') aiIsFullSet = aiRes.isFullSet;
        } catch (aiErr) {
          console.warn('[mochi:scan] Loi viet content AI cho offer', offer.offerId, aiErr.message);
          aiContent = pickNextMochiFallbackLine();
        }
        if (aiContent) {
          sessionRecentLines.unshift(aiContent);
          if (sessionRecentLines.length > 12) sessionRecentLines.length = 12;
        }

        const aiListingType = detail.variantAnalysis && detail.variantAnalysis.listingType ? detail.variantAnalysis.listingType : '';
        const isFullSet =
          finalSplitPricing && finalSplitPricing.enabled
            ? true
            : aiListingType === 'HAS_FULLSET_SKU'
            ? true
            : aiListingType === 'SINGLE_ITEM'
            ? false
            : keywordFullSet
            ? true
            : (typeof aiIsFullSet === 'boolean' ? aiIsFullSet : Boolean(scoreIsFullSet === true));

        const finalCaption = buildMochiCaption({
          postCode,
          aiContent,
          sizeText: finalSizeText,
          costVnd: finalSplitPricing && finalSplitPricing.enabled ? finalSplitPricing.fullsetCostVnd : cost.costVnd,
          isFullSet,
          splitPricing: finalSplitPricing
        });

        // Luon do vao hang cho duyet DRAFT (tuyet doi KHONG tu dong dang len Group FB)
        const draftPost = await upsertMochiPost({
          postCode,
          isFullSet,
          title: detail.title,
          price1688Ndt: savedPrice1688Ndt,
          basePrice1688Ndt: savedBasePrice1688Ndt,
          ship1688Ndt: savedShip1688Ndt,
          exchangeRateCny: costOptions.exchangeRateCny,
          fixedMarkupVnd: costOptions.fixedMarkupVnd,
          splitPricing: finalSplitPricing,
          shippingCheckNote: checkoutPricing ? checkoutPricing.shippingCheckNote : '',
          priceNote: savedPriceNote,
          skippedBaitVariants: detail.variantAnalysis ? detail.variantAnalysis.skippedBaitVariants : '',
          quantity: savedQuantity,
          sizeText: finalSizeText,
          aiContent,
          finalCaption,
          images: savedImages,
          status: 'DRAFT',
          sourceOfferId: offer.offerId,
          sourceUrl: offer.detailUrl,
          sourceShopUrl: shopUrl,
          aiScore: score,
          aiReason: reason ? `${reason} (Gemini: ${modelUsed})` : `Gemini: ${modelUsed}`,
          sizeNote
        });

        addPostToExclusionSet(exclusionSet, { ...draftPost, imageHashes: Array.from(savedHashes) });
        scanState.createdDraftsCount += 1;
        scanState.createdPostIds.push(draftPost.id);
      }

      if (!scanStopRequested) {
        await updateMochiShopMeta(shopUrl, {
          lastScannedAt: toVietnamIsoString(new Date()),
          ...(shopNameHere ? { shopName: shopNameHere } : {}),
          lastPassedCount: picks.length,
          lastScannedCount: totalScannedHere
        }).catch(() => {});
      }

      if (maxDraftsPerRun > 0 && scanState.createdDraftsCount >= maxDraftsPerRun) {
        const globalMsg = `Đã đạt ngân sách phiên: ${scanState.createdDraftsCount}/${maxDraftsPerRun} bài DRAFT — dừng sớm để tiết kiệm token Gemini.`;
        console.log(`[mochi:scan] ${globalMsg}`);
        scanState.message = globalMsg;
        break;
      }

      if (sIdx < selectedShops.length - 1 && !scanStopRequested) {
        await humanPause(3000, 5000);
      }
    }

    scanState.phase = 'DONE';
    scanState.finishedAt = new Date().toISOString();
    scanState.lastSummary = {
      totalShops: selectedShops.length,
      scannedCount: scanState.scannedCount,
      selectedCount: scanState.selectedCount,
      createdDraftsCount: scanState.createdDraftsCount,
      stoppedByUser: scanStopRequested
    };
    scanState.message = scanStopRequested
      ? `Đã dừng quét theo yêu cầu. Đã tạo ${scanState.createdDraftsCount} bài nháp DRAFT (quét ${scanState.scannedCount} mẫu).`
      : `Hoàn tất quét ${config.shopUrls.length} shop: quét ${scanState.scannedCount} mẫu${scanState.skippedRecent20dCount > 0 ? `, bỏ qua ${scanState.skippedRecent20dCount} mẫu trùng ${skipDuplicateDays} ngày` : ''}, chọn ${scanState.selectedCount} mẫu đẹp nhất, tạo ${scanState.createdDraftsCount} bài nháp DRAFT chờ duyệt.`;
    return { ok: true, scan: getMochiScanStatus() };
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    scanState.finishedAt = new Date().toISOString();
    if (err && err.code === 'MOCHI_1688_CAPTCHA') {
      scanState.phase = 'CAPTCHA_STOPPED';
      scanState.captchaBlocked = true;
      scanState.captchaUrl = err.blockInfo && err.blockInfo.url ? err.blockInfo.url : '';
      scanState.lastError = errMsg;
      scanState.message = `⚠️ DỪNG AN TOÀN DO CAPTCHA/ĐĂNG NHẬP 1688: ${errMsg}. Đã giữ nguyên ${scanState.createdDraftsCount} bài nháp DRAFT. Hãy bấm "Đăng nhập 1688" để kéo captcha/đăng nhập tay rồi đóng trình duyệt và quét tiếp.`;
    } else {
      scanState.phase = 'ERROR';
      scanState.lastError = errMsg;
      scanState.message = `Lỗi quét 1688: ${errMsg} (đã giữ nguyên ${scanState.createdDraftsCount} bài nháp DRAFT).`;
    }
    throw err;
  } finally {
    if (ctx) {
      if (hadClean1688Page && !scanState.captchaBlocked) {
        await save1688StorageStateBackup(ctx).catch(() => {});
      }
      await new Promise((r) => setTimeout(r, MOCHI_PROFILE_FLUSH_MS));
      await ctx.close().catch(() => {});
    }
    scanRunning = false;
    scanState.running = false;
  }
}

async function startMochiScan1688InBackground(options = {}) {
  await validateMochiScan1688BeforeRun(options);
  runMochiScan1688(options).catch((err) => {
    console.error('[mochi:scan-1688] Dung/Loi:', err && err.message ? err.message : err);
  });
  return {
    ok: true,
    started: true,
    scan: getMochiScanStatus(),
    message: 'Đã bắt đầu quét Shop 1688 theo tiêu chí. Theo dõi tiến độ ngay bên dưới.'
  };
}


// ==================== LEN LICH HANG LOAT LEN GROUP FACEBOOK MOCHI ====================

function parseVietnamDateTimeParts(isoStr) {
  const ms = new Date(isoStr).getTime();
  if (!Number.isFinite(ms)) return null;
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const year = vn.getUTCFullYear();
  const month = vn.getUTCMonth() + 1;
  const day = vn.getUTCDate();
  const hour24 = vn.getUTCHours();
  const rawMin = vn.getUTCMinutes();
  const min5 = Math.min(55, Math.round(rawMin / 5) * 5);
  return { ms, year, month, day, hour24, min5 };
}

function parseCalendarHeaderMonthYear(headerText) {
  const s = String(headerText || '').trim();
  const vi = s.match(/Tháng\s*(\d{1,2})\s*(?:năm)?\s*(\d{4})/i);
  if (vi) return { month: Number(vi[1]), year: Number(vi[2]) };
  const enMonths = [
    'january', 'february', 'march', 'april', 'may', 'june',
    'july', 'august', 'september', 'october', 'november', 'december'
  ];
  const en = s.match(/([A-Za-z]+)\s+(\d{4})/);
  if (en) {
    const idx = enMonths.indexOf(en[1].toLowerCase());
    if (idx >= 0) return { month: idx + 1, year: Number(en[2]) };
  }
  return null;
}

async function findVisibleScheduleButtonInComposer(page, composerDialog = null, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const scope =
      composerDialog ||
      page
        .locator('[role="dialog"]:visible')
        .filter({ has: page.locator('[contenteditable="true"]') })
        .last();

    if (await scope.isVisible().catch(() => false)) {
      // Tang 1: dung chinh xac aria-label nut len lich ben trong modal Tao bai viet dang visible (tranh dialog Thong bao an)
      const exactBtn = scope
        .locator(
          '[role="button"][aria-label="Lên lịch đăng bài"]:visible, ' +
          '[role="button"][aria-label="Lên lịch bài viết"]:visible, ' +
          '[role="button"][aria-label="Schedule post"]:visible, ' +
          '[role="button"][aria-label="Schedule"]:visible'
        )
        .first();
      if (await exactBtn.isVisible().catch(() => false)) {
        return exactBtn;
      }

      // Tang 2: khop rong aria-label ben trong composerDialog dang visible
      const broadBtn = scope
        .locator(
          '[role="button"][aria-label*="Lên lịch" i]:visible, ' +
          '[role="button"][aria-label*="Đặt lịch" i]:visible, ' +
          '[role="button"][aria-label*="Hẹn giờ" i]:visible, ' +
          '[role="button"][aria-label*="Schedule" i]:visible'
        )
        .first();
      if (await broadBtn.isVisible().catch(() => false)) {
        return broadBtn;
      }

      // Tang 3 (fallback cau truc footer): nut icon [role="button"]:visible nam cung hang ngay ben phai nut Dang / Post
      const footerRightIdx = await scope
        .evaluate((dlg) => {
          const isVis = (el) => {
            if (!el) return false;
            const st = window.getComputedStyle(el);
            if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) return false;
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0;
          };
          const btns = Array.from(dlg.querySelectorAll('[role="button"], button'));
          const postBtn = btns.find((b) => {
            if (!isVis(b)) return false;
            const t = (b.innerText || '').trim();
            const al = (b.getAttribute('aria-label') || '').trim();
            return /^(Đăng|Post)$/i.test(t) || /^(Đăng|Post)$/i.test(al);
          });
          if (!postBtn) return -1;
          const pr = postBtn.getBoundingClientRect();
          for (let i = 0; i < btns.length; i++) {
            const b = btns[i];
            if (b === postBtn || !isVis(b)) continue;
            const br = b.getBoundingClientRect();
            const sameRow = Math.abs(br.top - pr.top) <= 20 && Math.abs(br.height - pr.height) <= 16;
            const toRight = br.left >= pr.right - 4 && br.left <= pr.right + 120;
            if (sameRow && toRight) return i;
          }
          return -1;
        })
        .catch(() => -1);

      if (footerRightIdx >= 0) {
        const fallbackBtn = scope.locator('[role="button"], button').nth(footerRightIdx);
        if (await fallbackBtn.isVisible().catch(() => false)) {
          return fallbackBtn;
        }
      }
    }

    await page.waitForTimeout(300);
  }

  // Ghi log chan doan vung footer khi loi de doi chieu nhanh neu Facebook doi DOM
  try {
    const diag = await page.evaluate(() => {
      const isVis = (el) => {
        if (!el) return false;
        const st = window.getComputedStyle(el);
        if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const visDlgs = Array.from(document.querySelectorAll('[role="dialog"]')).filter(isVis);
      const dlg = visDlgs.find((d) => d.querySelector('[contenteditable="true"]')) || visDlgs[visDlgs.length - 1];
      if (!dlg) return { visibleDialogs: visDlgs.length, buttons: [] };
      const btns = Array.from(dlg.querySelectorAll('[role="button"], button'))
        .filter(isVis)
        .slice(-8)
        .map((b) => ({
          aria: b.getAttribute('aria-label'),
          dis: b.getAttribute('aria-disabled'),
          txt: (b.innerText || '').trim().slice(0, 40)
        }));
      return { visibleDialogs: visDlgs.length, buttons: btns };
    });
    console.warn('[mochi:schedule] Khong tim thay nut Len lich trong modal. Footer buttons dump:', JSON.stringify(diag));
  } catch (_) {}

  throw new Error('Không thấy nút "Lên lịch đăng bài" trong Group Facebook (kiểm tra quyền Admin/Mod của tài khoản).');
}

async function fillFacebookGroupSchedulePopup(page, scheduledAtIso, composerDialog = null) {
  const parts = parseVietnamDateTimeParts(scheduledAtIso);
  if (!parts) {
    throw new Error(`Thời gian hẹn đăng không hợp lệ: ${scheduledAtIso}`);
  }
  if (parts.ms < Date.now() + 18 * 60 * 1000) {
    throw new Error('Thời gian hẹn đăng đã trôi qua hoặc còn dưới 20 phút (giới hạn Facebook). Hãy bấm "Chia lịch tránh trùng ngày" để cập nhật lại.');
  }

  const openSchedBtn = await findVisibleScheduleButtonInComposer(page, composerDialog, 15000);

  const waitDeadline = Date.now() + 45000;
  while (Date.now() < waitDeadline) {
    const disabled = await openSchedBtn.getAttribute('aria-disabled').catch(() => null);
    if (disabled !== 'true') break;
    await page.waitForTimeout(800);
  }
  if ((await openSchedBtn.getAttribute('aria-disabled').catch(() => null)) === 'true') {
    throw new Error('Nút "Lên lịch đăng bài" vẫn bị khóa sau 45 giây chờ tải ảnh.');
  }

  await openSchedBtn.click({ timeout: 10000 });
  await page.waitForTimeout(1200);

  const comboboxes = page.locator('[role="dialog"]:visible input[type="text"][role="combobox"]:visible');
  await comboboxes.nth(1).waitFor({ state: 'visible', timeout: 15000 }).catch(() => {
    throw new Error('Không mở được popup chọn Ngày & Giờ Lên lịch của Facebook Group.');
  });

  const dateInput = comboboxes.nth(0);
  const timeInput = page
    .locator('[role="dialog"]:visible input[type="text"][role="combobox"][aria-haspopup="listbox"]:visible')
    .first();

  // --- BUOC 1: CHON NGAY TREN LICH [role="grid"] ---
  await dateInput.click({ timeout: 8000 });
  await page.waitForTimeout(700);

  const grid = page.locator('[role="grid"]').first();
  const gridVisible = await grid.isVisible().catch(() => false);
  if (gridVisible) {
    for (let step = 0; step < 6; step++) {
      const headerText = await grid
        .evaluate((el) => (el.parentElement ? el.parentElement.innerText : el.innerText) || '')
        .catch(() => '');
      const curYM = parseCalendarHeaderMonthYear(headerText);
      if (!curYM) break;
      const diffMonths = (parts.year - curYM.year) * 12 + (parts.month - curYM.month);
      if (diffMonths === 0) break;
      const navBtn = diffMonths > 0
        ? page.locator('[role="button"][aria-label="Tháng sau"], [role="button"][aria-label*="Next month" i]').first()
        : page.locator('[role="button"][aria-label="Tháng trước"], [role="button"][aria-label*="Previous month" i]').first();
      if (!(await navBtn.isVisible().catch(() => false))) break;
      await navBtn.click({ timeout: 5000 });
      await page.waitForTimeout(450);
    }

    const enMonthNames = [
      'January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'
    ];
    const enMonth = enMonthNames[parts.month - 1] || '';
    const viDateRe = new RegExp('(?:^|\\D)' + parts.day + '\\s*Tháng\\s*' + parts.month + ',\\s*' + parts.year + '\\b', 'i');
    const enDateRe = new RegExp('(?:\\b' + enMonth + '\\s+' + parts.day + ',\\s*' + parts.year + '\\b|(?:^|\\D)' + parts.day + '\\s+' + enMonth + '\\s+' + parts.year + '\\b)', 'i');

    const cellVi = grid.locator('[role="gridcell"]').filter({ hasText: viDateRe }).first();
    const cellEn = grid.locator('[role="gridcell"]').filter({ hasText: enDateRe }).first();
    if (await cellVi.isVisible().catch(() => false)) {
      await cellVi.click({ timeout: 8000 });
      await page.waitForTimeout(600);
    } else if (await cellEn.isVisible().catch(() => false)) {
      await cellEn.click({ timeout: 8000 });
      await page.waitForTimeout(600);
    }
  }

  let dateVal = await dateInput.inputValue().catch(() => '');
  if (!dateVal.trim()) {
    await dateInput.click({ timeout: 5000 });
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.insertText(`${parts.day} Tháng ${parts.month}, ${parts.year}`);
    await page.keyboard.press('Enter').catch(() => {});
    await page.waitForTimeout(600);
    dateVal = await dateInput.inputValue().catch(() => '');
  }
  if (!dateVal.trim()) {
    throw new Error(`Không điền được Ngày hẹn đăng (${parts.day}/${parts.month}/${parts.year}) vào popup Facebook.`);
  }

  // --- BUOC 2: CHON GIO (24h HH:mm hoac fallback 12h AM/PM) ---
  const hh24 = String(parts.hour24).padStart(2, '0');
  const mmStr = String(parts.min5).padStart(2, '0');
  const time24Str = `${hh24}:${mmStr}`;
  const h12 = parts.hour24 % 12 || 12;
  const ampm = parts.hour24 >= 12 ? 'PM' : 'AM';
  const ampmVi = parts.hour24 >= 12 ? 'CH' : 'SA';
  const time24Re = new RegExp('^' + hh24 + ':' + mmStr + '$');
  const time12Re = new RegExp('^0?' + h12 + ':' + mmStr + '\\s*(?:' + ampm + '|' + ampmVi + ')$', 'i');

  await timeInput.click({ timeout: 8000 });
  await page.waitForTimeout(700);

  let pickedTime = false;
  const opt24 = page.locator('[role="option"]').filter({ hasText: time24Re }).first();
  const opt12 = page.locator('[role="option"]').filter({ hasText: time12Re }).first();

  if ((await opt24.count().catch(() => 0)) > 0) {
    await opt24.scrollIntoViewIfNeeded().catch(() => {});
    await opt24.click({ timeout: 8000 });
    pickedTime = true;
  } else if ((await opt12.count().catch(() => 0)) > 0) {
    await opt12.scrollIntoViewIfNeeded().catch(() => {});
    await opt12.click({ timeout: 8000 });
    pickedTime = true;
  }

  if (!pickedTime) {
    await timeInput.click({ timeout: 5000 });
    await page.keyboard.press('Control+A').catch(() => {});
    await page.keyboard.insertText(time24Str);
    await page.keyboard.press('Enter').catch(() => {});
  }
  await page.waitForTimeout(700);

  const timeVal = await timeInput.inputValue().catch(() => '');
  if (!timeVal.trim()) {
    throw new Error(`Không điền được Giờ hẹn đăng (${time24Str}) vào popup Facebook.`);
  }

  // --- BUOC 3: XAC NHAN NUT "Lên lịch" / "Schedule" ---
  const confirmBtn = page
    .locator('[role="dialog"]:visible [role="button"][aria-label="Lên lịch"]:visible, [role="dialog"]:visible [role="button"][aria-label="Schedule"]:visible')
    .last();
  await confirmBtn.waitFor({ state: 'visible', timeout: 10000 });

  const enableDeadline = Date.now() + 10000;
  while (Date.now() < enableDeadline) {
    const dis = await confirmBtn.getAttribute('aria-disabled').catch(() => null);
    if (dis !== 'true') break;
    await page.waitForTimeout(400);
  }
  if ((await confirmBtn.getAttribute('aria-disabled').catch(() => null)) === 'true') {
    throw new Error(`Nút xác nhận "Lên lịch" vẫn bị khóa (Ngày="${dateVal}", Giờ="${timeVal}"). Kiểm tra thời gian hẹn >= 20 phút.`);
  }

  await confirmBtn.click({ timeout: 10000 });
  await confirmBtn.waitFor({ state: 'hidden', timeout: 60000 });
  await page.waitForTimeout(2500);
  return { dateVal, timeVal };
}

async function validateMochiScheduleBatchBeforeRun() {
  if (scheduleBatchRunning) {
    throw new Error('Đang chạy lên lịch hàng loạt lên Group Facebook Mochi. Vui lòng đợi hoặc bấm Dừng.');
  }
  if (postingRunning) {
    throw new Error('Đang có bài Mochi đang đăng ngay lên Group Facebook. Vui lòng đợi đăng xong.');
  }
  if (loginContexts.fb || loginOpening.fb) {
    throw new Error('Cửa sổ "Đăng nhập Facebook Mochi" đang mở. Hãy đóng cửa sổ đó trước khi chạy lên lịch.');
  }
  const config = await loadMochiConfig();
  const fbGroupUrl = String(config.fbGroupUrl || '').trim();
  if (!fbGroupUrl || !/^https?:\/\//i.test(fbGroupUrl)) {
    throw new Error('Chưa nhập Link Group Facebook Mochi hợp lệ trong Mục 1 (Cấu hình).');
  }
  const posts = await readMochiPosts();
  const pendingScheduled = posts
    .filter((p) => p.status === 'PENDING' && p.scheduledAt && Number.isFinite(new Date(p.scheduledAt).getTime()))
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());

  if (pendingScheduled.length === 0) {
    throw new Error('Không có bài PENDING nào đã có thời gian hẹn đăng. Hãy bấm "Chia lịch tránh trùng ngày" trước.');
  }
  return { config, fbGroupUrl, pendingScheduled };
}

async function runMochiScheduleBatch() {
  const { config, fbGroupUrl, pendingScheduled } = await validateMochiScheduleBatchBeforeRun();

  scheduleBatchRunning = true;
  scheduleStopRequested = false;
  scheduleState.running = true;
  scheduleState.startedAt = new Date().toISOString();
  scheduleState.finishedAt = null;
  scheduleState.totalCount = pendingScheduled.length;
  scheduleState.processedCount = 0;
  scheduleState.succeededCount = 0;
  scheduleState.failedCount = 0;
  scheduleState.currentPostId = null;
  scheduleState.currentPostCode = '';
  scheduleState.currentScheduledAt = '';
  scheduleState.lastError = null;
  scheduleState.lastSummary = null;
  scheduleState.message = `Đang mở Chrome Facebook Mochi để lên lịch ${pendingScheduled.length} bài...`;

  let ctx = null;
  let page = null;
  try {
    ctx = await launchChromeContext(MOCHI_PROFILE_FB_DIR, {
      viewport: { width: 1280, height: 900 }
    });
    page = ctx.pages()[0] || (await ctx.newPage());
    if (config.autoMinimizeBrowser) {
      await minimizeBrowserWindow(ctx, page, { disableMinimize: false }).catch(() => {});
    }

    const MAX_CONSECUTIVE_FAILURES = 3;
    let consecutiveFailures = 0;
    let stoppedByCircuitBreaker = false;

    for (let i = 0; i < pendingScheduled.length; i++) {
      if (scheduleStopRequested) break;
      const post = pendingScheduled[i];
      scheduleState.currentPostId = post.id;
      scheduleState.currentPostCode = post.postCode || post.id.slice(-6);
      scheduleState.currentScheduledAt = post.scheduledAt;
      scheduleState.message = `Đang lên lịch bài ${i + 1}/${pendingScheduled.length} (${scheduleState.currentPostCode})...`;

      try {
        const validImages = (post.images || []).filter((imgPath) => imgPath && fsSync.existsSync(imgPath));
        if (validImages.length === 0) {
          throw new Error('Bài đăng chưa có ảnh hợp lệ trên ổ đĩa.');
        }
        const caption = String(post.finalCaption || '').trim();
        if (!caption) {
          throw new Error('Nội dung bài đăng (caption) đang trống.');
        }

        await page.goto(fbGroupUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(3000);

        const curUrl = page.url();
        const loginFormVisible = await page
          .locator('input[name="email"], input[name="pass"], form[action*="login"]')
          .first()
          .isVisible()
          .catch(() => false);
        if (/\/login|checkpoint/i.test(curUrl) || loginFormVisible) {
          throw new Error('Tài khoản Facebook Mochi bị đăng xuất hoặc dính xác minh. Hãy bấm "Đăng nhập Facebook Mochi" lại.');
        }

        const composerCandidates = [
          page.locator('[role="button"]').filter({ hasText: /Bạn viết gì đi|Write something|Tạo bài viết công khai|Create a public post|Tạo bài viết/i }).first(),
          page.getByText(/Bạn viết gì đi|Write something/i).first()
        ];
        let openedComposer = false;
        for (const loc of composerCandidates) {
          if (await loc.isVisible().catch(() => false)) {
            await loc.click({ timeout: 10000 });
            openedComposer = true;
            break;
          }
        }
        if (!openedComposer) {
          throw new Error('Không tìm thấy khung "Bạn viết gì đi..." trong Group Facebook.');
        }

        const { dialog: schedDialog } = await findFacebookComposerDialogAndTextbox(page, 15000);
        await page.waitForTimeout(800);

        await uploadImagesToFacebookDialog(page, schedDialog, validImages);

        const { dialog: activeDialog, textbox } = await findFacebookComposerDialogAndTextbox(page, 15000);
        await textbox.scrollIntoViewIfNeeded().catch(() => {});
        await textbox.click({ timeout: 10000 });
        await page.waitForTimeout(300);
        await page.keyboard.insertText(caption);
        await page.waitForTimeout(1200);

        const { dateVal, timeVal } = await fillFacebookGroupSchedulePopup(page, post.scheduledAt, activeDialog);

        const scheduledCompletedAt = new Date().toISOString();
        const updatedSched = await updateMochiPostStatus(post.id, {
          status: 'SCHEDULED',
          scheduledAt: post.scheduledAt,
          scheduledCompletedAt,
          errorMessage: ''
        });
        await recordMochiScheduleHistory(
          updatedSched || { ...post, status: 'SCHEDULED', scheduledCompletedAt },
          'SCHEDULED'
        ).catch(() => {});
        scheduleState.succeededCount += 1;
        consecutiveFailures = 0;
        scheduleState.message = `Đã lên lịch xong ${i + 1}/${pendingScheduled.length} (${scheduleState.currentPostCode} → ${dateVal} ${timeVal}).`;
      } catch (postErr) {
        const errMsg = postErr && postErr.message ? postErr.message : String(postErr);
        scheduleState.failedCount += 1;
        scheduleState.lastError = errMsg;
        if (page && !page.isClosed()) {
          try {
            await fs.mkdir(LOGS_DIR, { recursive: true });
            await page.screenshot({
              path: path.join(LOGS_DIR, `mochi-schedule-error-${post.id}-${Date.now()}.png`),
              fullPage: false
            });
          } catch (_) {}
        }
        await updateMochiPostStatus(post.id, {
          status: 'FAILED',
          errorMessage: errMsg
        }).catch(() => {});
        console.error(`[mochi:schedule] Bai ${post.id} that bai:`, errMsg);
        consecutiveFailures += 1;
        if (/đăng xuất|xác minh/i.test(errMsg)) {
          break;
        }
        if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
          stoppedByCircuitBreaker = true;
          console.warn(
            `[mochi:schedule] Da tu dung sau ${MAX_CONSECUTIVE_FAILURES} bai loi lien tiep (da xong ${scheduleState.succeededCount}/${scheduleState.totalCount}, loi ${scheduleState.failedCount}).`
          );
          break;
        }
      } finally {
        scheduleState.processedCount += 1;
      }

      if (i < pendingScheduled.length - 1 && !scheduleStopRequested) {
        await humanPause(2500, 4200);
      }
    }

    scheduleState.finishedAt = new Date().toISOString();
    scheduleState.lastSummary = {
      totalCount: scheduleState.totalCount,
      processedCount: scheduleState.processedCount,
      succeededCount: scheduleState.succeededCount,
      failedCount: scheduleState.failedCount,
      stoppedByUser: scheduleStopRequested,
      stoppedByCircuitBreaker
    };
    scheduleState.message = stoppedByCircuitBreaker
      ? `Đã tự dừng sau ${MAX_CONSECUTIVE_FAILURES} bài lỗi liên tiếp (đã xong ${scheduleState.succeededCount}/${scheduleState.totalCount}, lỗi ${scheduleState.failedCount}). Vui lòng kiểm tra bài lỗi gần nhất.`
      : scheduleStopRequested
        ? `Đã dừng lên lịch theo yêu cầu: thành công ${scheduleState.succeededCount}/${scheduleState.totalCount}, lỗi ${scheduleState.failedCount}.`
        : `Hoàn tất lên lịch hàng loạt: thành công ${scheduleState.succeededCount}/${scheduleState.totalCount}, lỗi ${scheduleState.failedCount}.`;
    return { ok: true, schedule: getMochiScheduleStatus() };
  } finally {
    if (ctx) {
      await ctx.close().catch(() => {});
    }
    scheduleBatchRunning = false;
    scheduleState.running = false;
    scheduleState.currentPostId = null;
    scheduleState.currentPostCode = '';
    scheduleState.currentScheduledAt = '';
  }
}

async function startMochiScheduleBatchInBackground() {
  await validateMochiScheduleBatchBeforeRun();
  runMochiScheduleBatch().catch((err) => {
    console.error('[mochi:schedule-batch] Loi:', err && err.message ? err.message : err);
    scheduleState.lastError = err && err.message ? err.message : String(err);
    scheduleState.message = `Lỗi lên lịch hàng loạt: ${scheduleState.lastError}`;
  });
  return {
    ok: true,
    started: true,
    schedule: getMochiScheduleStatus(),
    message: 'Đã bắt đầu chạy lên lịch hàng loạt lên Group Facebook Mochi.'
  };
}

module.exports = {
  getMochiScheduleStatus,
  stopMochiScheduleBatch,
  validateMochiScheduleBatchBeforeRun,
  runMochiScheduleBatch,
  startMochiScheduleBatchInBackground,
  validateMochiPostBeforeRun,
  startMochiPostInBackground,
  getMochiWorkerStatus,
  getMochiScanStatus,
  isDecoyOrAccessoryName,
  classify1688SplitPiece,
  detect1688SplitSetFromGroups,
  applyGeminiVariantClassification,
  selectShopsForScanRun,
  runGlobalBudgetShopLoop,
  collectPaginatedUniqueOffers,
  formatRejectedOfferLogLines,
  filterScoredOffersByCriteria,
  score1688OffersWithGemini,
  classifyVariantsWithGeminiVision,
  analyze1688SkuVariants,
  formatNormalizedSizes,
  scrape1688ProductDetail,
  check1688CheckoutPriceAndShip,
  stopMochiScan1688,
  validateMochiScan1688BeforeRun,
  runMochiScan1688,
  startMochiScan1688InBackground,
  MOCHI_1688_STATE_BACKUP_PATH,
  isChromeProfileLockedByProcess,
  cleanupOrphanProfileLocks,
  trim1688ProfileCacheIfLarge,
  isChromeChannelMissingError,
  openMochiLoginBrowser,
  MOCHI_CONTENT_STYLES,
  extractRecentMochiContentLines,
  buildRecentCooldownHints,
  pickNextMochiContentStyle,
  pickNextMochiFallbackLine,
  buildMochiContentPrompt,
  generateMochiAiContent,
  postMochiToFacebookGroup
};
