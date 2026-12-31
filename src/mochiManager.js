const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT_DIR = path.resolve(__dirname, '..');
const MOCHI_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'mochi-auto.json');
const MOCHI_POSTS_FILE = path.join(ROOT_DIR, 'data', 'mochi-auto-posts.json');
const MOCHI_SEEN_HISTORY_FILE = path.join(ROOT_DIR, 'data', 'mochi-seen-history.json');
const MOCHI_SCHEDULE_HISTORY_FILE = path.join(ROOT_DIR, 'data', 'mochi-schedule-history.json');
const MOCHI_DEDUP_DAYS = 20;
const DEFAULT_MOCHI_MEDIA_DIR = 'E:\\My Drive\\WorkSpace\\Mochi';
const MOCHI_PROFILES_ROOT = path.join(ROOT_DIR, 'profiles', 'mochi-auto');
const MOCHI_PROFILE_1688_DIR = path.join(MOCHI_PROFILES_ROOT, 'chrome_profile_1688');
const MOCHI_PROFILE_FB_DIR = path.join(MOCHI_PROFILES_ROOT, 'chrome_profile_fb');

const ALLOWED_IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.bmp', '.jfif']);
const VALID_STATUSES = new Set(['DRAFT', 'PENDING', 'SCHEDULED', 'DONE', 'FAILED']);
const VALID_THREADS_STATUSES = new Set(['IDLE', 'PENDING', 'SCHEDULED', 'DONE', 'FAILED']);
const VALID_FANPAGE_STATUSES = new Set(['NONE', 'SCHEDULED', 'DONE', 'FAILED']);

function extractFbPageId(rawUrlOrId) {
  const s = String(rawUrlOrId || '').trim();
  if (!s) return '';
  if (/^\d{5,30}$/.test(s)) return s;
  const assetMatch = s.match(/[?&]asset_id=(\d{5,30})/i) || s.match(/asset_id=(\d{5,30})/i);
  if (assetMatch) return assetMatch[1];
  const pageIdMatch = s.match(/[?&]page_id=(\d{5,30})/i);
  if (pageIdMatch) return pageIdMatch[1];
  return '';
}

const DEFAULT_EXCHANGE_RATE_CNY = 4000;
const DEFAULT_FIXED_MARKUP_VND = 70000;

const DEFAULT_MOCHI_CONFIG = Object.freeze({
  fbGroupUrl: '',
  fbPageUrl: '',
  fbPageId: '',
  threadsCommunity: '',
  mediaDir: DEFAULT_MOCHI_MEDIA_DIR,
  shopUrls: [],
  criteria: '',
  geminiApiKey: '',
  autoMinimizeBrowser: false,
  scheduleDefaultTime: '09:00',
  windowEndTime: '21:00',
  scheduleMaxPerDay: 1,
  scheduleIntervalMinutes: 180,
  scheduleJitterMinutes: 0,
  scanLimitPerShop: 15,
  scanTopPerShop: 2,
  maxShopsPerRun: 0,
  maxDraftsPerRun: 0,
  skipDuplicateDays: 20,
  shopMeta: {},
  exchangeRateCny: DEFAULT_EXCHANGE_RATE_CNY,
  fixedMarkupVnd: DEFAULT_FIXED_MARKUP_VND
});

const mediaHashIndexByDir = new Map();
let configWriteChain = Promise.resolve();
let postsWriteChain = Promise.resolve();
let scheduleHistoryWriteChain = Promise.resolve();

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function writeJsonAtomic(filePath, payload) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpFile = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const jsonText = JSON.stringify(payload, null, 2);
  await fs.writeFile(tmpFile, jsonText, 'utf8');
  try {
    await fs.rename(tmpFile, filePath);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

function normalizeShopUrlKey(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const withProto = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    const u = new URL(withProto);
    const host = String(u.hostname || '').toLowerCase().replace(/^www\./, '');
    if (!host) return s.toLowerCase().replace(/\/+$/, '');
    if (/\.1688\.com$/i.test(host) && !/^detail\.1688\.com$/i.test(host)) {
      return `https://${host}/`;
    }
    const cleanPath = String(u.pathname || '/').replace(/\/+$/, '') || '/';
    return `https://${host}${cleanPath}`;
  } catch (_) {
    return s.toLowerCase().replace(/\/+$/, '');
  }
}

function dedupeShopUrls(raw) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw.map((u) => String(u || '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    list = raw
      .split(/\r?\n/)
      .map((u) => u.trim())
      .filter(Boolean);
  }
  const seenKeys = new Set();
  const urls = [];
  let removedDuplicates = 0;
  for (const item of list) {
    const key = normalizeShopUrlKey(item);
    if (!key) continue;
    if (seenKeys.has(key)) {
      removedDuplicates += 1;
      continue;
    }
    seenKeys.add(key);
    urls.push(key);
  }
  return { urls, removedDuplicates };
}

function normalizeShopUrls(raw) {
  return dedupeShopUrls(raw).urls;
}

function normalizeShopMeta(rawMeta) {
  const out = {};
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return out;
  for (const [rawKey, val] of Object.entries(rawMeta)) {
    const key = normalizeShopUrlKey(rawKey);
    if (!key || !val || typeof val !== 'object') continue;
    const lastScannedAtRaw = String(val.lastScannedAt || '').trim();
    const lastScannedAt = lastScannedAtRaw && Number.isFinite(new Date(lastScannedAtRaw).getTime()) ? lastScannedAtRaw : null;
    const shopName = String(val.shopName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const lastPassedCount = Number.isFinite(Number(val.lastPassedCount)) && Number(val.lastPassedCount) >= 0 ? Math.floor(Number(val.lastPassedCount)) : 0;
    const lastScannedCount = Number.isFinite(Number(val.lastScannedCount)) && Number(val.lastScannedCount) >= 0 ? Math.floor(Number(val.lastScannedCount)) : 0;
    const existing = out[key];
    if (!existing || (lastScannedAt && (!existing.lastScannedAt || new Date(lastScannedAt).getTime() >= new Date(existing.lastScannedAt).getTime()))) {
      out[key] = {
        lastScannedAt,
        shopName: shopName || (existing ? existing.shopName : ''),
        lastPassedCount,
        lastScannedCount
      };
    }
  }
  return out;
}

function normalizeTimeHHMM(rawTime, fallback = '09:00') {
  const m = String(rawTime || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return fallback;
  }
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function normalizeJitterMinutes(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(60, Math.max(0, Math.round(n / 5) * 5));
}

function computeEffectiveGapMinutes(baseGapMinutes, jitterMinutes = 0, rng = Math.random) {
  const safeBase = Math.max(5, Math.round((Number(baseGapMinutes) || 60) / 5) * 5);
  const safeJitter = normalizeJitterMinutes(jitterMinutes);
  if (safeJitter <= 0) return safeBase;
  const maxSteps = Math.floor(safeJitter / 5);
  const randomFn = typeof rng === 'function' ? rng : Math.random;
  const stepOffset = Math.floor(randomFn() * (2 * maxSteps + 1)) - maxSteps;
  return Math.max(5, safeBase + stepOffset * 5);
}

function normalizeConfig(raw = {}) {
  const mediaDir = String(raw.mediaDir || '').trim() || DEFAULT_MOCHI_MEDIA_DIR;
  const maxPerDayNum = Math.floor(Number(raw.scheduleMaxPerDay));
  const intervalNum = Math.floor(Number(raw.scheduleIntervalMinutes));
  const hasRawRate = raw.exchangeRateCny !== undefined && raw.exchangeRateCny !== null && raw.exchangeRateCny !== '';
  const rateNum = hasRawRate ? Number(raw.exchangeRateCny) : NaN;
  const hasRawMarkup = raw.fixedMarkupVnd !== undefined && raw.fixedMarkupVnd !== null && raw.fixedMarkupVnd !== '';
  const markupNum = hasRawMarkup ? Number(raw.fixedMarkupVnd) : NaN;
  const scanLimitNum = Math.floor(Number(raw.scanLimitPerShop));
  const scanTopNum = Math.floor(Number(raw.scanTopPerShop));
  const hasMaxShops = raw.maxShopsPerRun !== undefined && raw.maxShopsPerRun !== null && raw.maxShopsPerRun !== '';
  const maxShopsNum = hasMaxShops ? Math.floor(Number(raw.maxShopsPerRun)) : NaN;
  const hasMaxDrafts = raw.maxDraftsPerRun !== undefined && raw.maxDraftsPerRun !== null && raw.maxDraftsPerRun !== '';
  const maxDraftsNum = hasMaxDrafts ? Math.floor(Number(raw.maxDraftsPerRun)) : NaN;
  const hasSkipDup = raw.skipDuplicateDays !== undefined && raw.skipDuplicateDays !== null && raw.skipDuplicateDays !== '';
  const skipDupNum = hasSkipDup ? Math.floor(Number(raw.skipDuplicateDays)) : NaN;
  return {
    fbGroupUrl: String(raw.fbGroupUrl || '').trim(),
    fbPageUrl: String(raw.fbPageUrl || '').trim(),
    fbPageId: extractFbPageId(raw.fbPageId || raw.fbPageUrl),
    threadsCommunity: String(raw.threadsCommunity || '').replace(/\s+/g, ' ').trim().slice(0, 120),
    mediaDir,
    shopUrls: normalizeShopUrls(raw.shopUrls),
    criteria: String(raw.criteria || '').trim(),
    geminiApiKey: String(raw.geminiApiKey || '').trim(),
    autoMinimizeBrowser: Boolean(raw.autoMinimizeBrowser),
    scheduleDefaultTime: normalizeTimeHHMM(raw.scheduleDefaultTime || raw.defaultPostTime, '09:00'),
    windowEndTime: normalizeTimeHHMM(raw.windowEndTime || raw.scheduleWindowEndTime, '21:00'),
    scheduleMaxPerDay: Number.isFinite(maxPerDayNum) && maxPerDayNum >= 1 && maxPerDayNum <= 10 ? maxPerDayNum : 1,
    scheduleIntervalMinutes: Number.isFinite(intervalNum) && intervalNum >= 15 && intervalNum <= 720 ? intervalNum : 180,
    scheduleJitterMinutes: normalizeJitterMinutes(
      raw.scheduleJitterMinutes !== undefined ? raw.scheduleJitterMinutes : raw.jitterMinutes
    ),
    scanLimitPerShop: Number.isFinite(scanLimitNum) && scanLimitNum >= 1 ? scanLimitNum : 15,
    scanTopPerShop: Number.isFinite(scanTopNum) && scanTopNum >= 1 && scanTopNum <= 20 ? scanTopNum : 2,
    maxShopsPerRun: Number.isFinite(maxShopsNum) && maxShopsNum >= 0 ? Math.min(200, maxShopsNum) : 0,
    maxDraftsPerRun: Number.isFinite(maxDraftsNum) && maxDraftsNum >= 0 ? Math.min(500, maxDraftsNum) : 0,
    skipDuplicateDays: Number.isFinite(skipDupNum) && skipDupNum >= 0 ? Math.min(365, skipDupNum) : MOCHI_DEDUP_DAYS,
    shopMeta: normalizeShopMeta(raw.shopMeta),
    exchangeRateCny: Number.isFinite(rateNum) && rateNum > 0 ? rateNum : DEFAULT_EXCHANGE_RATE_CNY,
    fixedMarkupVnd: Number.isFinite(markupNum) && markupNum >= 0 ? Math.round(markupNum) : DEFAULT_FIXED_MARKUP_VND
  };
}

async function loadMochiConfig() {
  try {
    const rawText = await fs.readFile(MOCHI_CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(rawText);
    return normalizeConfig(parsed);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return normalizeConfig(DEFAULT_MOCHI_CONFIG);
    }
    throw err;
  }
}

function enqueueConfigWrite(fn) {
  const next = configWriteChain.then(fn, fn);
  configWriteChain = next.catch(() => {});
  return next;
}

async function saveMochiConfig(patch = {}) {
  return enqueueConfigWrite(async () => {
  const current = await loadMochiConfig();
  const next = { ...current };

  if (patch.fbGroupUrl !== undefined) next.fbGroupUrl = String(patch.fbGroupUrl || '').trim();
  if (patch.fbPageUrl !== undefined) {
    next.fbPageUrl = String(patch.fbPageUrl || '').trim();
    const extractedId = extractFbPageId(next.fbPageUrl);
    if (extractedId || !next.fbPageUrl) next.fbPageId = extractedId;
  }
  if (patch.fbPageId !== undefined) {
    next.fbPageId = extractFbPageId(patch.fbPageId);
  }
  if (patch.threadsCommunity !== undefined) {
    next.threadsCommunity = String(patch.threadsCommunity || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  if (patch.mediaDir !== undefined) {
    next.mediaDir = String(patch.mediaDir || '').trim() || DEFAULT_MOCHI_MEDIA_DIR;
  }
  let removedDuplicateShops = 0;
  if (patch.shopUrls !== undefined) {
    const deduped = dedupeShopUrls(patch.shopUrls);
    next.shopUrls = deduped.urls;
    removedDuplicateShops = deduped.removedDuplicates;
  }
  if (patch.criteria !== undefined) next.criteria = String(patch.criteria || '').trim();
  if (patch.autoMinimizeBrowser !== undefined) {
    next.autoMinimizeBrowser = Boolean(patch.autoMinimizeBrowser);
  }
  const incomingSchedTime =
    patch.scheduleDefaultTime !== undefined ? patch.scheduleDefaultTime : patch.defaultPostTime;
  if (incomingSchedTime !== undefined) {
    next.scheduleDefaultTime = normalizeTimeHHMM(incomingSchedTime, next.scheduleDefaultTime || '09:00');
  }
  const incomingWindowEnd =
    patch.windowEndTime !== undefined ? patch.windowEndTime : patch.scheduleWindowEndTime;
  if (incomingWindowEnd !== undefined) {
    next.windowEndTime = normalizeTimeHHMM(incomingWindowEnd, next.windowEndTime || '21:00');
  }
  const [stH, stM] = String(next.scheduleDefaultTime || '09:00').split(':').map(Number);
  const [enH, enM] = String(next.windowEndTime || '21:00').split(':').map(Number);
  if (enH * 60 + enM <= stH * 60 + stM) {
    const err = new Error('Giờ kết thúc khung giờ đăng phải lớn hơn giờ bắt đầu (ví dụ 09:00 → 21:00).');
    err.statusCode = 400;
    throw err;
  }
  const incomingMaxPerDay =
    patch.scheduleMaxPerDay !== undefined ? patch.scheduleMaxPerDay : patch.maxPostsPerDay;
  if (incomingMaxPerDay !== undefined) {
    const n = Math.floor(Number(incomingMaxPerDay));
    if (Number.isFinite(n) && n >= 1 && n <= 10) next.scheduleMaxPerDay = n;
  }
  const incomingInterval =
    patch.scheduleIntervalMinutes !== undefined ? patch.scheduleIntervalMinutes : patch.minGapMinutes;
  if (incomingInterval !== undefined) {
    const n = Math.floor(Number(incomingInterval));
    if (Number.isFinite(n) && n >= 15 && n <= 720) next.scheduleIntervalMinutes = n;
  }
  const incomingJitter =
    patch.scheduleJitterMinutes !== undefined ? patch.scheduleJitterMinutes : patch.jitterMinutes;
  if (incomingJitter !== undefined) {
    next.scheduleJitterMinutes = normalizeJitterMinutes(incomingJitter);
  }
  if (patch.scanLimitPerShop !== undefined) {
    const rawStr = String(patch.scanLimitPerShop === null ? '' : patch.scanLimitPerShop).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isInteger(n) || n < 1) {
      const err = new Error('Số mẫu quét / shop không hợp lệ — vui lòng nhập số nguyên dương (>= 1).');
      err.statusCode = 400;
      throw err;
    }
    next.scanLimitPerShop = n;
  }
  if (patch.scanTopPerShop !== undefined) {
    const rawStr = String(patch.scanTopPerShop === null ? '' : patch.scanTopPerShop).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isInteger(n) || n < 1 || n > 20) {
      const err = new Error('Chọn Top AI / shop không hợp lệ — vui lòng nhập số nguyên từ 1 đến 20.');
      err.statusCode = 400;
      throw err;
    }
    next.scanTopPerShop = n;
  }
  if (patch.maxShopsPerRun !== undefined) {
    const rawStr = String(patch.maxShopsPerRun === null ? '' : patch.maxShopsPerRun).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isInteger(n) || n < 0 || n > 200) {
      const err = new Error('Tối đa shop / phiên không hợp lệ — vui lòng nhập số nguyên từ 0 đến 200 (0 = tất cả).');
      err.statusCode = 400;
      throw err;
    }
    next.maxShopsPerRun = n;
  }
  if (patch.maxDraftsPerRun !== undefined) {
    const rawStr = String(patch.maxDraftsPerRun === null ? '' : patch.maxDraftsPerRun).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isInteger(n) || n < 0 || n > 500) {
      const err = new Error('Đủ DRAFT / phiên dừng không hợp lệ — vui lòng nhập số nguyên từ 0 đến 500 (0 = tất cả).');
      err.statusCode = 400;
      throw err;
    }
    next.maxDraftsPerRun = n;
  }
  if (patch.skipDuplicateDays !== undefined) {
    const rawStr = String(patch.skipDuplicateDays === null ? '' : patch.skipDuplicateDays).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isInteger(n) || n < 0 || n > 365) {
      const err = new Error('Bỏ qua mẫu trùng (ngày) không hợp lệ — vui lòng nhập số nguyên từ 0 đến 365 (0 = tắt).');
      err.statusCode = 400;
      throw err;
    }
    next.skipDuplicateDays = n;
  }
  if (patch.shopMeta !== undefined && patch.shopMeta && typeof patch.shopMeta === 'object') {
    next.shopMeta = normalizeShopMeta({ ...(current.shopMeta || {}), ...patch.shopMeta });
  }
  if (patch.exchangeRateCny !== undefined) {
    const rawStr = String(patch.exchangeRateCny === null ? '' : patch.exchangeRateCny).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isFinite(n) || n <= 0) {
      const err = new Error('Tỉ giá NDT (đ) không hợp lệ — vui lòng nhập số dương lớn hơn 0.');
      err.statusCode = 400;
      throw err;
    }
    next.exchangeRateCny = n;
  }
  if (patch.fixedMarkupVnd !== undefined) {
    const rawStr = String(patch.fixedMarkupVnd === null ? '' : patch.fixedMarkupVnd).trim();
    const n = rawStr === '' ? NaN : Number(rawStr);
    if (!Number.isFinite(n) || n < 0) {
      const err = new Error('Cộng cứng (đ) không hợp lệ — vui lòng nhập số lớn hơn hoặc bằng 0.');
      err.statusCode = 400;
      throw err;
    }
    next.fixedMarkupVnd = Math.round(n);
  }

  if (patch.clearGeminiApiKey === true) {
    next.geminiApiKey = '';
  } else if (patch.geminiApiKey !== undefined) {
    const incomingKey = String(patch.geminiApiKey || '').trim();
    if (incomingKey && !incomingKey.includes('...')) {
      next.geminiApiKey = incomingKey;
    }
  }

  const normalized = normalizeConfig(next);
  await writeJsonAtomic(MOCHI_CONFIG_FILE, normalized);
  if (removedDuplicateShops > 0) {
    Object.defineProperty(normalized, '_removedDuplicateShops', {
      value: removedDuplicateShops,
      enumerable: false
    });
  }
  return normalized;
  });
}

async function updateMochiShopMeta(shopUrl, patch = {}) {
  const key = normalizeShopUrlKey(shopUrl);
  if (!key) return null;
  return enqueueConfigWrite(async () => {
    const current = await loadMochiConfig();
    const existingMap = normalizeShopMeta(current.shopMeta);
    const prev = existingMap[key] || {
      lastScannedAt: null,
      shopName: '',
      lastPassedCount: 0,
      lastScannedCount: 0
    };
    const mergedEntry = {
      lastScannedAt: patch.lastScannedAt !== undefined ? patch.lastScannedAt : prev.lastScannedAt,
      shopName: patch.shopName !== undefined && String(patch.shopName).trim() ? String(patch.shopName).trim() : prev.shopName,
      lastPassedCount: patch.lastPassedCount !== undefined ? patch.lastPassedCount : prev.lastPassedCount,
      lastScannedCount: patch.lastScannedCount !== undefined ? patch.lastScannedCount : prev.lastScannedCount
    };
    const nextMeta = normalizeShopMeta({ ...existingMap, [key]: mergedEntry });
    const normalized = normalizeConfig({ ...current, shopMeta: nextMeta });
    await writeJsonAtomic(MOCHI_CONFIG_FILE, normalized);
    return normalized.shopMeta[key] || null;
  });
}

function maskApiKey(key) {
  const s = String(key || '').trim();
  if (!s) return '';
  if (s.length <= 10) return '****';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

function resolveEffectiveGeminiApiKey(config) {
  const ownKey = String(config && config.geminiApiKey ? config.geminiApiKey : '').trim();
  if (ownKey) {
    return { apiKey: ownKey, source: 'mochi' };
  }

  const defaultThreadsCfg = path.join(ROOT_DIR, 'config', 'threads-comment-campaign.json');
  try {
    if (fsSync.existsSync(defaultThreadsCfg)) {
      const parsed = JSON.parse(fsSync.readFileSync(defaultThreadsCfg, 'utf8'));
      const fallbackKey = String(parsed.geminiApiKey || '').trim();
      if (fallbackKey) {
        return { apiKey: fallbackKey, source: 'threads-comment-default' };
      }
    }
  } catch (_) {}

  const accDir = path.join(ROOT_DIR, 'config', 'threads-comment-campaigns');
  try {
    if (fsSync.existsSync(accDir)) {
      const files = fsSync.readdirSync(accDir).filter((f) => f.endsWith('.json'));
      for (const f of files) {
        try {
          const parsed = JSON.parse(fsSync.readFileSync(path.join(accDir, f), 'utf8'));
          const fallbackKey = String(parsed.geminiApiKey || '').trim();
          if (fallbackKey) {
            return { apiKey: fallbackKey, source: `threads-comment:${f}` };
          }
        } catch (_) {}
      }
    }
  } catch (_) {}

  return { apiKey: '', source: 'none' };
}

function sanitizeConfigForUi(config) {
  const effective = resolveEffectiveGeminiApiKey(config);
  return {
    fbGroupUrl: config.fbGroupUrl,
    fbPageUrl: String(config.fbPageUrl || '').trim(),
    fbPageId: extractFbPageId(config.fbPageId || config.fbPageUrl),
    threadsCommunity: String(config.threadsCommunity || '').trim(),
    mediaDir: config.mediaDir,
    shopUrls: config.shopUrls,
    criteria: config.criteria,
    autoMinimizeBrowser: Boolean(config.autoMinimizeBrowser),
    scheduleDefaultTime: config.scheduleDefaultTime || '09:00',
    scheduleMaxPerDay: config.scheduleMaxPerDay || 1,
    scheduleIntervalMinutes: config.scheduleIntervalMinutes || 180,
    scheduleJitterMinutes: normalizeJitterMinutes(config.scheduleJitterMinutes),
    defaultPostTime: config.scheduleDefaultTime || '09:00',
    windowEndTime: config.windowEndTime || '21:00',
    scheduleWindowEndTime: config.windowEndTime || '21:00',
    maxPostsPerDay: config.scheduleMaxPerDay || 1,
    minGapMinutes: config.scheduleIntervalMinutes || 180,
    jitterMinutes: normalizeJitterMinutes(config.scheduleJitterMinutes),
    scanLimitPerShop:
      Number.isInteger(Number(config.scanLimitPerShop)) && Number(config.scanLimitPerShop) >= 1
        ? Number(config.scanLimitPerShop)
        : 15,
    scanTopPerShop:
      Number.isInteger(Number(config.scanTopPerShop)) && Number(config.scanTopPerShop) >= 1 && Number(config.scanTopPerShop) <= 20
        ? Number(config.scanTopPerShop)
        : 2,
    maxShopsPerRun:
      Number.isInteger(Number(config.maxShopsPerRun)) && Number(config.maxShopsPerRun) >= 0
        ? Math.min(200, Number(config.maxShopsPerRun))
        : 0,
    maxDraftsPerRun:
      Number.isInteger(Number(config.maxDraftsPerRun)) && Number(config.maxDraftsPerRun) >= 0
        ? Math.min(500, Number(config.maxDraftsPerRun))
        : 0,
    skipDuplicateDays:
      config.skipDuplicateDays !== undefined &&
      config.skipDuplicateDays !== null &&
      Number.isInteger(Number(config.skipDuplicateDays)) &&
      Number(config.skipDuplicateDays) >= 0
        ? Math.min(365, Number(config.skipDuplicateDays))
        : MOCHI_DEDUP_DAYS,
    shopMeta: normalizeShopMeta(config.shopMeta),
    exchangeRateCny:
      Number.isFinite(Number(config.exchangeRateCny)) && Number(config.exchangeRateCny) > 0
        ? Number(config.exchangeRateCny)
        : DEFAULT_EXCHANGE_RATE_CNY,
    fixedMarkupVnd:
      config.fixedMarkupVnd !== undefined &&
      config.fixedMarkupVnd !== null &&
      Number.isFinite(Number(config.fixedMarkupVnd)) &&
      Number(config.fixedMarkupVnd) >= 0
        ? Math.round(Number(config.fixedMarkupVnd))
        : DEFAULT_FIXED_MARKUP_VND,
    hasOwnGeminiApiKey: Boolean(config.geminiApiKey),
    geminiApiKeyMasked: maskApiKey(config.geminiApiKey),
    hasEffectiveGeminiApiKey: Boolean(effective.apiKey),
    geminiKeySource: effective.source
  };
}

function formatVnd(amount) {
  const rounded = Math.round(Number(amount) || 0);
  return `${rounded.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}đ`;
}

function resolveMochiCostOptions(options = {}) {
  const rawRate =
    options && options.exchangeRateCny !== undefined && options.exchangeRateCny !== null && options.exchangeRateCny !== ''
      ? Number(options.exchangeRateCny)
      : NaN;
  const exchangeRateCny = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : DEFAULT_EXCHANGE_RATE_CNY;
  const hasMarkup =
    options && options.fixedMarkupVnd !== undefined && options.fixedMarkupVnd !== null && options.fixedMarkupVnd !== '';
  const rawMarkup = hasMarkup ? Number(options.fixedMarkupVnd) : NaN;
  const fixedMarkupVnd = Number.isFinite(rawMarkup) && rawMarkup >= 0 ? Math.round(rawMarkup) : DEFAULT_FIXED_MARKUP_VND;
  return { exchangeRateCny, fixedMarkupVnd };
}

function roundNicePriceK(rawPriceK) {
  const n = Math.round(Number(rawPriceK));
  if (!Number.isFinite(n) || n <= 0) return Number.isFinite(n) ? n : 0;
  if (n < 10) {
    return n >= 8 ? 9 : 5;
  }
  const tens = Math.floor(n / 10) * 10;
  const unit = n % 10;
  if (unit <= 2) return tens - 1;
  if (unit <= 7) return tens + 5;
  return tens + 9;
}

function calculateMochiCost(price1688Ndt, quantity = 1, options = {}) {
  const parsedNdt = Number(price1688Ndt);
  const safeNdt = Number.isFinite(parsedNdt) && parsedNdt >= 0 ? parsedNdt : 0;
  const parsedQty = Number(quantity);
  const safeQty = Number.isFinite(parsedQty) && parsedQty >= 1 ? Math.floor(parsedQty) : 1;
  const { exchangeRateCny, fixedMarkupVnd } = resolveMochiCostOptions(options);
  const shipVnVnd = safeQty <= 1 ? 15000 : 30000;
  const baseVnd = Math.round(safeNdt * exchangeRateCny);
  const marginVnd = fixedMarkupVnd;
  const costVnd = baseVnd + shipVnVnd + marginVnd;
  return {
    price1688Ndt: safeNdt,
    quantity: safeQty,
    rate: exchangeRateCny,
    exchangeRateCny,
    baseVnd,
    shipVnVnd,
    marginVnd,
    fixedMarkupVnd,
    costVnd,
    costFormatted: formatVnd(costVnd)
  };
}

function getSplitItemSortOrder(label = '') {
  const s = String(label || '').trim().toLowerCase();
  if (/áo\s*khoác|ao\s*khoac|áo\s*gile|ao\s*gile|áo\s*ngoài|ao\s*ngoai|khoác|gile|ghi[\s-]?lê/.test(s)) return 0;
  if (/áo\s*(?:mặc\s*)?trong|ao\s*(?:mac\s*)?trong|áo\s*giữ\s*nhiệt|ao\s*giu\s*nhiet|áo\s*lót|ao\s*lot/.test(s)) return 2;
  if (/^(?:áo|ao)(?:\s|$)|áo\s*len|ao\s*len|áo\s*nỉ|ao\s*ni|áo\s*thun|ao\s*thun|áo\s*sơ\s*mi|ao\s*so\s*mi/.test(s)) return 1;
  if (/váy|vay|yếm|yem|quần|quan/.test(s)) return 3;
  return 4;
}

function calculateMochiSplitPricing(rawItems = [], options = {}) {
  const list = Array.isArray(rawItems) ? rawItems : [];
  const defaultShipNdt =
    options &&
    options.ship1688Ndt !== undefined &&
    options.ship1688Ndt !== null &&
    Number.isFinite(Number(options.ship1688Ndt)) &&
    Number(options.ship1688Ndt) >= 0
      ? Number(Number(options.ship1688Ndt).toFixed(2))
      : 0;
  const { exchangeRateCny, fixedMarkupVnd } = resolveMochiCostOptions(options);
  const discountVnd =
    options &&
    options.fullsetDiscountVnd !== undefined &&
    options.fullsetDiscountVnd !== null &&
    Number.isFinite(Number(options.fullsetDiscountVnd)) &&
    Number(options.fullsetDiscountVnd) >= 0
      ? Math.round(Number(options.fullsetDiscountVnd))
      : 10000;

  const computed = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const label = String(raw.label || '').trim();
    const rawBase =
      raw.baseNdt !== undefined && raw.baseNdt !== null && raw.baseNdt !== ''
        ? Number(raw.baseNdt)
        : Number(raw.totalNdt);
    if (!label || !Number.isFinite(rawBase) || rawBase <= 0) continue;
    const baseNdt = Number(rawBase.toFixed(2));
    const hasOwnShip =
      raw.shipNdt !== undefined &&
      raw.shipNdt !== null &&
      raw.shipNdt !== '' &&
      Number.isFinite(Number(raw.shipNdt)) &&
      Number(raw.shipNdt) >= 0;
    const shipNdt = hasOwnShip ? Number(Number(raw.shipNdt).toFixed(2)) : defaultShipNdt;
    const totalNdt = Number((baseNdt + shipNdt).toFixed(2));
    const singleCost = calculateMochiCost(totalNdt, 1, { exchangeRateCny, fixedMarkupVnd });
    const priceK = roundNicePriceK(Math.round(singleCost.costVnd / 1000));
    computed.push({
      label,
      category: String(raw.category || '').trim(),
      variantName: String(raw.variantName || raw.color || '').trim(),
      baseNdt,
      shipNdt,
      totalNdt,
      costVnd: singleCost.costVnd,
      priceK
    });
  }

  if (computed.length < 2) return null;

  computed.sort((a, b) => getSplitItemSortOrder(a.label) - getSplitItemSortOrder(b.label));

  const discountK = Math.round(discountVnd / 1000);
  const sumPriceK = computed.reduce((sum, it) => sum + it.priceK, 0);
  const fullsetPriceK = roundNicePriceK(Math.max(0, sumPriceK - discountK));
  const fullsetCostVnd = fullsetPriceK * 1000;
  const rawFullsetCostVnd = Math.max(
    0,
    computed.reduce((sum, it) => sum + it.costVnd, 0) - discountVnd
  );
  const itemsLine = computed.map((it) => `${it.label} #${it.priceK}k`).join(' · ');
  const fullsetLine =
    computed.length >= 3
      ? `Fullset ${computed.length} món #${fullsetPriceK}k`
      : `Fullset #${fullsetPriceK}k`;
  const priceLine = `${itemsLine}\n${fullsetLine}`;

  return {
    enabled: true,
    items: computed,
    itemsCount: computed.length,
    pieceCount: computed.length,
    exchangeRateCny,
    fixedMarkupVnd,
    fullsetDiscountVnd: discountVnd,
    fullsetPriceK,
    fullsetCostVnd,
    rawFullsetCostVnd,
    itemsLine,
    fullsetLine,
    priceLine
  };
}

function formatMochiSplitPriceNote(splitPricing) {
  if (!splitPricing || !splitPricing.enabled || !Array.isArray(splitPricing.items) || splitPricing.items.length < 2) {
    return '';
  }
  return (
    'Bán tách món: ' +
    splitPricing.items
      .map((it) =>
        it.shipNdt > 0
          ? `${it.label} (${it.baseNdt} + ${it.shipNdt} ship = ${it.totalNdt} NDT)`
          : `${it.label} ${it.totalNdt} NDT`
      )
      .join(' + ') +
    ` → ${splitPricing.itemsLine} | ${splitPricing.fullsetLine}`
  );
}

function normalizeSplitPricing(raw, options = {}) {
  if (!raw || typeof raw !== 'object' || raw.enabled !== true || !Array.isArray(raw.items) || raw.items.length < 2) {
    return null;
  }
  const hasOptRate = options && options.exchangeRateCny !== undefined && options.exchangeRateCny !== null;
  const hasOptMarkup = options && options.fixedMarkupVnd !== undefined && options.fixedMarkupVnd !== null;
  return calculateMochiSplitPricing(raw.items, {
    ship1688Ndt: 0,
    fullsetDiscountVnd: raw.fullsetDiscountVnd,
    exchangeRateCny: hasOptRate ? options.exchangeRateCny : raw.exchangeRateCny,
    fixedMarkupVnd: hasOptMarkup ? options.fixedMarkupVnd : raw.fixedMarkupVnd
  });
}

function getVietnamDatePrefix(date = new Date()) {
  const vnMs = (date instanceof Date ? date.getTime() : Date.now()) + 7 * 60 * 60 * 1000;
  const vn = new Date(vnMs);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yy = String(vn.getUTCFullYear() % 100).padStart(2, '0');
  return `M${dd}${mm}${yy}.`;
}

function extractSeqFromPostCode(postCode, expectedPrefix = '') {
  const code = String(postCode || '').trim();
  if (!code) return null;
  if (expectedPrefix) {
    if (!code.toUpperCase().startsWith(expectedPrefix.toUpperCase())) return null;
    const suffix = code.slice(expectedPrefix.length).trim();
    if (/^\d+$/.test(suffix)) {
      const n = parseInt(suffix, 10);
      return Number.isFinite(n) && n > 0 ? n : null;
    }
    return null;
  }
  const m = code.match(/^M\d{6}\.(\d+)$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function getNextMochiPostCode(existingPosts = [], date = new Date()) {
  const prefix = getVietnamDatePrefix(date);
  const prefixUpper = prefix.toUpperCase();
  const targetDateKey = getVietnamDateKey(date);
  let maxSeq = 0;

  for (const post of existingPosts || []) {
    if (!post || typeof post !== 'object') continue;
    if (targetDateKey && post.dateKey === targetDateKey) {
      const seqNum = Number(post.seq);
      if (Number.isInteger(seqNum) && seqNum > maxSeq) {
        maxSeq = seqNum;
      }
    }
    const candidates = [];
    if (post.postCode) candidates.push(String(post.postCode).trim());
    if (post.finalCaption) {
      const firstLine = String(post.finalCaption).split(/\r?\n/)[0].trim();
      if (firstLine) candidates.push(firstLine);
    }
    for (const code of candidates) {
      if (code.toUpperCase().startsWith(prefixUpper)) {
        const suffix = code.slice(prefix.length).trim();
        if (/^\d+$/.test(suffix)) {
          const num = parseInt(suffix, 10);
          if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
        }
      }
    }
  }

  return `${prefix}${String(maxSeq + 1).padStart(2, '0')}`;
}

async function generateNextMochiPostCode(date = new Date()) {
  const posts = await readMochiPosts();
  return getNextMochiPostCode(posts, date);
}

function formatMochiHashPrice(costVnd) {
  const roundedK = roundNicePriceK(Math.round((Number(costVnd) || 0) / 1000));
  return `#${roundedK}k`;
}

function formatMochiSizeLine(sizeText) {
  let s = String(sizeText || '').replace(/\r?\n+/g, ' ').trim();
  s = s.replace(/^(?:size|sz)\s*[:：\-]?\s*/i, '').trim();
  s = s.replace(/^từ\s+/i, '').trim();
  s = s.replace(/\s*\([^)]*\)\s*$/g, '').trim();
  return s ? `Size từ ${s}` : 'Size từ';
}

function detectIsFullSetFromText(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return /套装|两件套|二件套|三件套|四件套|五件套|[2-5]件套|全套|套组|full\s*set|set\s*bộ|cả\s*set|nguyên\s*set|bộ\s*đồ|set\s*[2-5]\s*món|bộ\s*[2-5]\s*món|two[\s-]piece|2[\s-]piece|3[\s-]piece/i.test(s);
}

function buildMochiCaption({ postCode = '', aiContent = '', sizeText = '', costVnd = 0, isFullSet = false, splitPricing = null } = {}) {
  const code = String(postCode || '').replace(/\r?\n+/g, ' ').trim();
  const line2 = String(aiContent || '').replace(/\r?\n+/g, ' ').trim();
  const hasSplit = Boolean(splitPricing && splitPricing.enabled && splitPricing.priceLine);
  const hashPrice = formatMochiHashPrice(costVnd);
  const priceLine = hasSplit ? String(splitPricing.priceLine).trim() : (isFullSet ? `Fullset ${hashPrice}` : hashPrice);
  const lines = [];
  if (code) lines.push(code);
  if (line2) lines.push(line2);
  lines.push(formatMochiSizeLine(sizeText));
  lines.push(priceLine);
  return lines.join('\n');
}

function normalizePostThreadsState(rawThreads) {
  if (!rawThreads || typeof rawThreads !== 'object') {
    return { status: 'IDLE', scheduledAt: null, postedAt: null, errorMessage: '' };
  }
  const stUpper = String(rawThreads.status || 'IDLE').trim().toUpperCase();
  const status = VALID_THREADS_STATUSES.has(stUpper) ? stUpper : 'IDLE';
  const rawSched = String(rawThreads.scheduledAt || '').trim();
  const scheduledAt = rawSched && Number.isFinite(new Date(rawSched).getTime()) ? rawSched : null;
  const rawPosted = String(rawThreads.postedAt || '').trim();
  const postedAt = rawPosted && Number.isFinite(new Date(rawPosted).getTime()) ? rawPosted : null;
  const errorMessage = String(rawThreads.errorMessage || '').trim();
  return { status, scheduledAt, postedAt, errorMessage };
}

function getEligibleMochiThreadsPosts(posts = [], nowMs = Date.now(), minLeadMinutes = 15) {
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeLeadMs = Math.max(0, Number(minLeadMinutes) || 0) * 60 * 1000;
  const minAllowedMs = safeNow + safeLeadMs;

  return (Array.isArray(posts) ? posts : [])
    .filter((p) => {
      if (!p || typeof p !== 'object') return false;
      const fbStatus = String(p.status || '').toUpperCase();
      if (fbStatus === 'DRAFT' || fbStatus === 'FAILED') return false;
      const schedMs = p.scheduledAt ? new Date(p.scheduledAt).getTime() : NaN;
      if (!Number.isFinite(schedMs) || schedMs < minAllowedMs) return false;
      const tState = normalizePostThreadsState(p.threads);
      if (tState.status === 'SCHEDULED' || tState.status === 'DONE') return false;
      return true;
    })
    .slice()
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
}

function normalizePostFanpageState(rawFanpage) {
  if (!rawFanpage || typeof rawFanpage !== 'object') {
    return { status: 'NONE', scheduledAt: null, postedAt: null, pageUrl: '', errorMessage: '', updatedAt: null };
  }
  const stUpper = String(rawFanpage.status || 'NONE').trim().toUpperCase();
  const mapped = stUpper === 'IDLE' || !stUpper ? 'NONE' : stUpper;
  const status = VALID_FANPAGE_STATUSES.has(mapped) ? mapped : 'NONE';
  const rawSched = String(rawFanpage.scheduledAt || '').trim();
  const scheduledAt = rawSched && Number.isFinite(new Date(rawSched).getTime()) ? rawSched : null;
  const rawPosted = String(rawFanpage.postedAt || '').trim();
  const postedAt = rawPosted && Number.isFinite(new Date(rawPosted).getTime()) ? rawPosted : null;
  const pageUrl = String(rawFanpage.pageUrl || '').trim();
  const errorMessage = String(rawFanpage.errorMessage || '').trim();
  const rawUpdated = String(rawFanpage.updatedAt || '').trim();
  const updatedAt = rawUpdated && Number.isFinite(new Date(rawUpdated).getTime()) ? rawUpdated : null;
  return { status, scheduledAt, postedAt, pageUrl, errorMessage, updatedAt };
}

function getEligibleMochiFanpagePosts(posts = [], nowMs = Date.now(), minLeadMinutes = 20) {
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const safeLeadMs = Math.max(0, Number(minLeadMinutes) || 0) * 60 * 1000;
  const minAllowedMs = safeNow + safeLeadMs;

  return (Array.isArray(posts) ? posts : [])
    .filter((p) => {
      if (!p || typeof p !== 'object') return false;
      const fbStatus = String(p.status || '').toUpperCase();
      if (fbStatus === 'DRAFT' || fbStatus === 'FAILED') return false;
      const schedMs = p.scheduledAt ? new Date(p.scheduledAt).getTime() : NaN;
      if (!Number.isFinite(schedMs) || schedMs < minAllowedMs) return false;
      const fpState = normalizePostFanpageState(p.fanpage);
      if (fpState.status === 'SCHEDULED' || fpState.status === 'DONE') return false;
      return true;
    })
    .slice()
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());
}

function normalizePostRecord(raw = {}, costOptions = null) {
  const statusUpper = String(raw.status || 'DRAFT').toUpperCase();
  const status = VALID_STATUSES.has(statusUpper) ? statusUpper : 'DRAFT';
  const isLockedPost = status === 'SCHEDULED' || status === 'DONE';

  const recordCostOpts = {
    exchangeRateCny:
      costOptions && costOptions.exchangeRateCny !== undefined
        ? costOptions.exchangeRateCny
        : raw.exchangeRateCny !== undefined
        ? raw.exchangeRateCny
        : raw.splitPricing && raw.splitPricing.exchangeRateCny !== undefined
        ? raw.splitPricing.exchangeRateCny
        : undefined,
    fixedMarkupVnd:
      costOptions && costOptions.fixedMarkupVnd !== undefined
        ? costOptions.fixedMarkupVnd
        : raw.fixedMarkupVnd !== undefined
        ? raw.fixedMarkupVnd
        : raw.splitPricing && raw.splitPricing.fixedMarkupVnd !== undefined
        ? raw.splitPricing.fixedMarkupVnd
        : undefined
  };

  const cost = calculateMochiCost(raw.price1688Ndt, raw.quantity, recordCostOpts);
  const hasStoredSplit = Boolean(
    raw.splitPricing &&
      raw.splitPricing.enabled === true &&
      Array.isArray(raw.splitPricing.items) &&
      raw.splitPricing.items.length >= 2 &&
      Number.isFinite(Number(raw.splitPricing.fullsetCostVnd))
  );
  // Bao ve gia cac bai da len lich / da dang (SCHEDULED/DONE): tuyet doi khong tu dong tinh lai ghi de gia cu
  const splitPricing = isLockedPost && hasStoredSplit
    ? raw.splitPricing
    : normalizeSplitPricing(raw.splitPricing, recordCostOpts);
  const hasSplitPricing = Boolean(splitPricing && splitPricing.enabled);
  const storedCostNum = Number(raw.costVnd);
  const effectiveCostVnd =
    isLockedPost && Number.isFinite(storedCostNum) && storedCostNum > 0
      ? Math.round(storedCostNum)
      : hasSplitPricing
      ? splitPricing.fullsetCostVnd
      : cost.costVnd;
  const postCode = String(raw.postCode || '').trim();
  const isFullSet = hasSplitPricing ? true : (typeof raw.isFullSet === 'boolean' ? raw.isFullSet : false);
  const aiContent = String(raw.aiContent || '').trim();
  const sizeText = String(raw.sizeText || '').trim();
  const finalCaption =
    String(raw.finalCaption || '').trim() ||
    buildMochiCaption({ postCode, aiContent, sizeText, costVnd: effectiveCostVnd, isFullSet, splitPricing });
  const images = Array.isArray(raw.images)
    ? raw.images.map((p) => String(p || '').trim()).filter(Boolean)
    : [];

  const parsedBaseNdt =
    raw.basePrice1688Ndt !== undefined && raw.basePrice1688Ndt !== null && raw.basePrice1688Ndt !== ''
      ? Number(raw.basePrice1688Ndt)
      : NaN;
  const parsedShipNdt =
    raw.ship1688Ndt !== undefined && raw.ship1688Ndt !== null && raw.ship1688Ndt !== ''
      ? Number(raw.ship1688Ndt)
      : NaN;
  const basePrice1688Ndt =
    Number.isFinite(parsedBaseNdt) && parsedBaseNdt >= 0 ? Number(parsedBaseNdt.toFixed(2)) : null;
  const ship1688Ndt =
    Number.isFinite(parsedShipNdt) && parsedShipNdt >= 0 ? Number(parsedShipNdt.toFixed(2)) : null;
  const shippingCheckNote = String(raw.shippingCheckNote || '').trim();
  const rawPriceNote = String(raw.priceNote || '').trim();
  const priceNote =
    !isLockedPost && hasSplitPricing && (!rawPriceNote || /^Bán tách món\b/i.test(rawPriceNote))
      ? formatMochiSplitPriceNote(splitPricing)
      : rawPriceNote;
  const skippedBaitVariants = String(raw.skippedBaitVariants || '').trim();

  return {
    id: String(raw.id || '').trim() || `mochi-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    postCode,
    isFullSet,
    title: String(raw.title || '').trim(),
    price1688Ndt: cost.price1688Ndt,
    basePrice1688Ndt,
    ship1688Ndt,
    shippingCheckNote,
    priceNote,
    skippedBaitVariants,
    quantity: cost.quantity,
    shipVnVnd: cost.shipVnVnd,
    costVnd: effectiveCostVnd,
    ...(recordCostOpts.exchangeRateCny !== undefined ? { exchangeRateCny: cost.exchangeRateCny } : {}),
    ...(recordCostOpts.fixedMarkupVnd !== undefined ? { fixedMarkupVnd: cost.fixedMarkupVnd } : {}),
    splitPricing,
    sizeText,
    aiContent,
    finalCaption,
    images,
    status,
    createdAt: raw.createdAt || new Date().toISOString(),
    scheduledAt: (() => {
      const rawSched = String(raw.scheduledAt || '').trim();
      if (!rawSched) return null;
      return ceilTo5MinutesIso(rawSched) || rawSched;
    })(),
    scheduledCompletedAt: raw.scheduledCompletedAt || null,
    postedAt: raw.postedAt || null,
    errorMessage: String(raw.errorMessage || '').trim(),
    sourceOfferId: String(raw.sourceOfferId || '').trim(),
    sourceUrl: String(raw.sourceUrl || '').trim(),
    sourceShopUrl: String(raw.sourceShopUrl || '').trim(),
    aiScore: Number.isFinite(Number(raw.aiScore)) ? Number(raw.aiScore) : null,
    aiReason: String(raw.aiReason || '').trim(),
    sizeNote: String(raw.sizeNote || '').trim(),
    ...(raw.threads && typeof raw.threads === 'object' ? { threads: normalizePostThreadsState(raw.threads) } : {}),
    ...(raw.fanpage && typeof raw.fanpage === 'object' ? { fanpage: normalizePostFanpageState(raw.fanpage) } : {})
  };
}

async function readMochiPosts() {
  try {
    const rawText = await fs.readFile(MOCHI_POSTS_FILE, 'utf8');
    const parsed = JSON.parse(rawText);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.posts) ? parsed.posts : [];
    return list.map(normalizePostRecord);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

function enqueuePostsWrite(fn) {
  const next = postsWriteChain.then(fn, fn);
  postsWriteChain = next.catch(() => {});
  return next;
}

async function upsertMochiPost(input = {}) {
  return enqueuePostsWrite(async () => {
    const config = await loadMochiConfig();
    const posts = await readMochiPosts();
    const existingIdx = input.id ? posts.findIndex((p) => p.id === input.id) : -1;
    const prev = existingIdx >= 0 ? posts[existingIdx] : null;
    const incomingCode = String(input.postCode || '').trim();
    let resolvedPostCode = incomingCode || (prev && prev.postCode ? prev.postCode : getNextMochiPostCode(posts));
    let resolvedScheduledAt = input.scheduledAt !== undefined ? input.scheduledAt : (prev ? prev.scheduledAt : null);
    let resolvedFinalCaption = input.finalCaption !== undefined ? input.finalCaption : (prev ? prev.finalCaption : '');

    if (resolvedScheduledAt) {
      const ceiledSched = ceilTo5Minutes(resolvedScheduledAt);
      if (ceiledSched) {
        resolvedScheduledAt = toVietnamIsoString(ceiledSched);
        const targetPrefix = getVietnamDatePrefix(ceiledSched).toUpperCase();
        if (!resolvedPostCode.toUpperCase().startsWith(targetPrefix)) {
          const scheduleHistory = await readMochiScheduleHistory(posts);
          const otherActivePosts = (existingIdx >= 0 ? posts.filter((_, i) => i !== existingIdx) : posts).filter(
            (p) => p && (p.status === 'DONE' || p.status === 'SCHEDULED' || (p.status === 'PENDING' && p.scheduledAt))
          );
          resolvedPostCode = getNextMochiPostCode([...scheduleHistory, ...otherActivePosts], ceiledSched);
          if (resolvedFinalCaption) {
            resolvedFinalCaption = syncCaptionFirstLinePostCode(resolvedFinalCaption, resolvedPostCode);
          }
        }
      }
    }

    const manualPriceOverride =
      prev &&
      input.price1688Ndt !== undefined &&
      input.basePrice1688Ndt === undefined &&
      input.ship1688Ndt === undefined &&
      Math.abs(Number(input.price1688Ndt) - Number(prev.price1688Ndt)) > 0.005;

    const targetStatus = String((input.status !== undefined ? input.status : prev && prev.status) || 'DRAFT').toUpperCase();
    const isLockedTarget = targetStatus === 'SCHEDULED' || targetStatus === 'DONE';
    const upsertCostOpts = isLockedTarget
      ? null
      : {
          exchangeRateCny:
            input.exchangeRateCny !== undefined
              ? input.exchangeRateCny
              : prev && prev.exchangeRateCny !== undefined && !manualPriceOverride
              ? prev.exchangeRateCny
              : config.exchangeRateCny,
          fixedMarkupVnd:
            input.fixedMarkupVnd !== undefined
              ? input.fixedMarkupVnd
              : prev && prev.fixedMarkupVnd !== undefined && !manualPriceOverride
              ? prev.fixedMarkupVnd
              : config.fixedMarkupVnd
        };

    const merged = normalizePostRecord(
      {
        ...(prev || {}),
        ...input,
        ...(manualPriceOverride
          ? {
              basePrice1688Ndt: null,
              ship1688Ndt: null,
              ...(input.splitPricing === undefined ? { splitPricing: null } : {})
            }
          : {}),
        postCode: resolvedPostCode,
        scheduledAt: resolvedScheduledAt,
        finalCaption: resolvedFinalCaption,
        id: prev ? prev.id : input.id || undefined,
        createdAt: prev ? prev.createdAt : new Date().toISOString(),
        postedAt: input.postedAt !== undefined ? input.postedAt : prev ? prev.postedAt : null,
        errorMessage: input.errorMessage !== undefined ? input.errorMessage : prev ? prev.errorMessage : ''
      },
      upsertCostOpts
    );

    if (existingIdx >= 0) {
      posts[existingIdx] = merged;
    } else {
      posts.unshift(merged);
    }

    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    return merged;
  });
}

async function updateMochiPostThreadsStatus(postId, threadsPatch = {}) {
  return enqueuePostsWrite(async () => {
    const posts = await readMochiPosts();
    const idx = posts.findIndex((p) => p.id === postId);
    if (idx < 0) return null;
    const prev = posts[idx];
    const nextThreads = normalizePostThreadsState({
      ...(prev.threads && typeof prev.threads === 'object' ? prev.threads : {}),
      ...(threadsPatch && typeof threadsPatch === 'object' ? threadsPatch : {})
    });
    // Tuyet doi giu nguyen toan bo truong Facebook hien co, chi cap nhat object con threads
    posts[idx] = {
      ...prev,
      threads: nextThreads
    };
    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    return posts[idx];
  });
}

async function updateMochiPostFanpageStatus(postId, fanpagePatch = {}) {
  return enqueuePostsWrite(async () => {
    const posts = await readMochiPosts();
    const idx = posts.findIndex((p) => p.id === postId);
    if (idx < 0) return null;
    const prev = posts[idx];
    const nextFanpage = normalizePostFanpageState({
      ...(prev.fanpage && typeof prev.fanpage === 'object' ? prev.fanpage : {}),
      ...(fanpagePatch && typeof fanpagePatch === 'object' ? fanpagePatch : {}),
      updatedAt: toVietnamIsoString(new Date())
    });
    // Tuyet doi giu nguyen toan bo truong Facebook Group va Threads, chi cap nhat object con fanpage
    posts[idx] = {
      ...prev,
      fanpage: nextFanpage
    };
    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    return posts[idx];
  });
}

async function updateMochiPostStatus(postId, patch = {}) {
  return enqueuePostsWrite(async () => {
    const posts = await readMochiPosts();
    const idx = posts.findIndex((p) => p.id === postId);
    if (idx < 0) return null;
    const updated = normalizePostRecord({
      ...posts[idx],
      ...patch,
      id: posts[idx].id,
      createdAt: posts[idx].createdAt
    });
    posts[idx] = updated;
    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    if (updated.status === 'DONE' || updated.status === 'SCHEDULED') {
      await recordMochiSeenHistory(updated, updated.status).catch(() => {});
      await recordMochiScheduleHistory(updated, updated.status).catch(() => {});
    }
    return updated;
  });
}

async function deleteMochiPost(postId) {
  return enqueuePostsWrite(async () => {
    const posts = await readMochiPosts();
    const idx = posts.findIndex((p) => p.id === postId);
    if (idx < 0) return { deleted: false, post: null };
    const [removed] = posts.splice(idx, 1);
    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    if (removed) {
      await recordMochiSeenHistory(removed, 'DELETED_' + (removed.status || 'POST')).catch(() => {});
    }
    return { deleted: true, post: removed };
  });
}

async function getMochiPostById(postId) {
  const posts = await readMochiPosts();
  return posts.find((p) => p.id === postId) || null;
}

function toVietnamIsoString(date = new Date()) {
  const ms = date instanceof Date ? date.getTime() : new Date(date).getTime();
  if (!Number.isFinite(ms)) return '';
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const yyyy = vn.getUTCFullYear();
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const mi = String(vn.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:00+07:00`;
}

function ceilTo5Minutes(isoOrDate) {
  if (isoOrDate === null || isoOrDate === undefined || isoOrDate === '') return null;
  const ms = isoOrDate instanceof Date ? isoOrDate.getTime() : new Date(isoOrDate).getTime();
  if (!Number.isFinite(ms)) return null;
  const FIVE_MIN_MS = 5 * 60 * 1000;
  const ceiledMs = Math.ceil(ms / FIVE_MIN_MS) * FIVE_MIN_MS;
  return new Date(ceiledMs);
}

function ceilTo5MinutesIso(isoOrDate) {
  const d = ceilTo5Minutes(isoOrDate);
  return d ? toVietnamIsoString(d) : '';
}

function getVietnamDateKey(isoOrDate) {
  if (!isoOrDate) return '';
  const ms = isoOrDate instanceof Date ? isoOrDate.getTime() : new Date(isoOrDate).getTime();
  if (!Number.isFinite(ms)) return '';
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const yyyy = vn.getUTCFullYear();
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function syncCaptionFirstLinePostCode(finalCaption, newPostCode) {
  const code = String(newPostCode || '').trim();
  const raw = String(finalCaption || '').trim();
  if (!raw) return code;
  if (!code) return raw;
  const lines = raw.split(/\r?\n/);
  if (/^M\d{6}\.\d+$/i.test(lines[0].trim())) {
    lines[0] = code;
    return lines.join('\n');
  }
  return [code, ...lines].join('\n');
}

function enqueueScheduleHistoryWrite(fn) {
  const next = scheduleHistoryWriteChain.then(fn, fn);
  scheduleHistoryWriteChain = next.catch(() => {});
  return next;
}

function buildScheduleHistoryEntry(post = {}, statusOverride = '') {
  if (!post || typeof post !== 'object') return null;
  const status = String(statusOverride || post.status || '').trim().toUpperCase();
  if (status !== 'SCHEDULED' && status !== 'DONE') return null;

  const refTime =
    status === 'DONE'
      ? post.postedAt || post.scheduledAt || post.createdAt
      : post.scheduledAt || post.scheduledCompletedAt;
  if (!refTime) return null;

  const parsedMs = refTime instanceof Date ? refTime.getTime() : new Date(refTime).getTime();
  if (!Number.isFinite(parsedMs)) return null;

  const refDate = new Date(parsedMs);
  const dateKey = String(post.dateKey || '').trim() || getVietnamDateKey(refDate);
  const scheduledAt = toVietnamIsoString(refDate);
  if (!dateKey || !scheduledAt) return null;

  let postCode = String(post.postCode || '').trim();
  if (!postCode && post.finalCaption) {
    const firstLine = String(post.finalCaption).split(/\r?\n/)[0].trim();
    if (/^M\d{6}\.\d+$/i.test(firstLine)) postCode = firstLine;
  }

  const expectedPrefix = getVietnamDatePrefix(refDate);
  let seq = Number.isInteger(Number(post.seq)) && Number(post.seq) > 0 ? Number(post.seq) : null;
  if (!seq && postCode) {
    seq = extractSeqFromPostCode(postCode, expectedPrefix) || extractSeqFromPostCode(postCode);
  }

  return {
    dateKey,
    scheduledAt,
    postCode,
    seq,
    postId: String(post.id || post.postId || '').trim(),
    status,
    recordedAt: post.recordedAt || new Date().toISOString()
  };
}

function normalizeScheduleHistoryList(rawList = []) {
  const arr = Array.isArray(rawList) ? rawList : [];
  const byPostId = new Map();
  const byFallbackKey = new Map();
  const ordered = [];

  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const status = String(raw.status || 'SCHEDULED').trim().toUpperCase();
    const entry = buildScheduleHistoryEntry({ ...raw, status }, status === 'DONE' ? 'DONE' : 'SCHEDULED');
    if (!entry) continue;

    if (entry.postId) {
      if (byPostId.has(entry.postId)) {
        const idx = byPostId.get(entry.postId);
        ordered[idx] = { ...ordered[idx], ...entry };
        continue;
      }
      byPostId.set(entry.postId, ordered.length);
      ordered.push(entry);
    } else {
      const fk = `${entry.dateKey}|${entry.scheduledAt}|${entry.postCode}`;
      if (byFallbackKey.has(fk)) {
        const idx = byFallbackKey.get(fk);
        ordered[idx] = { ...ordered[idx], ...entry };
        continue;
      }
      byFallbackKey.set(fk, ordered.length);
      ordered.push(entry);
    }
  }

  ordered.sort((a, b) => {
    if (a.dateKey !== b.dateKey) return a.dateKey.localeCompare(b.dateKey);
    const ta = new Date(a.scheduledAt).getTime();
    const tb = new Date(b.scheduledAt).getTime();
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
    return (a.seq || 0) - (b.seq || 0);
  });

  return ordered;
}

async function readMochiScheduleHistory(seedPosts = null, customFilePath = MOCHI_SCHEDULE_HISTORY_FILE) {
  const targetFile = customFilePath || MOCHI_SCHEDULE_HISTORY_FILE;
  try {
    const rawText = await fs.readFile(targetFile, 'utf8');
    const parsed = JSON.parse(rawText);
    const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.entries) ? parsed.entries : [];
    return normalizeScheduleHistoryList(list);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const sourcePosts = Array.isArray(seedPosts) ? seedPosts : [];
      const seeded = normalizeScheduleHistoryList(
        sourcePosts.filter((p) => p && (p.status === 'SCHEDULED' || p.status === 'DONE'))
      );
      await writeJsonAtomic(targetFile, seeded).catch(() => {});
      return seeded;
    }
    return [];
  }
}

async function recordMochiScheduleHistory(post, statusOverride = '', customFilePath = MOCHI_SCHEDULE_HISTORY_FILE) {
  const targetFile = customFilePath || MOCHI_SCHEDULE_HISTORY_FILE;
  const entry = buildScheduleHistoryEntry(post, statusOverride);
  if (!entry) return null;

  return enqueueScheduleHistoryWrite(async () => {
    let entries = [];
    try {
      const rawText = await fs.readFile(targetFile, 'utf8');
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed.entries) ? parsed.entries : [];
      entries = normalizeScheduleHistoryList(list);
    } catch (err) {
      if (err.code !== 'ENOENT') entries = [];
    }

    let replaced = false;
    if (entry.postId) {
      const idx = entries.findIndex((e) => e.postId && e.postId === entry.postId);
      if (idx >= 0) {
        entries[idx] = { ...entries[idx], ...entry };
        replaced = true;
      }
    }
    if (!replaced) {
      const idx = entries.findIndex(
        (e) => e.dateKey === entry.dateKey && e.scheduledAt === entry.scheduledAt && e.postCode === entry.postCode
      );
      if (idx >= 0) {
        entries[idx] = { ...entries[idx], ...entry };
        replaced = true;
      }
    }
    if (!replaced) {
      entries.push(entry);
    }

    const normalized = normalizeScheduleHistoryList(entries);
    await writeJsonAtomic(targetFile, normalized);
    return entry;
  });
}

function buildOccupiedScheduleState(existingPosts = [], targetIdxSet = new Set(), scheduleHistory = []) {
  const dayCounts = new Map();
  const daySlotMinutes = new Map();
  const codeTrackingRecords = [];
  const seenPostIds = new Set();
  let latestOccupiedMs = null;

  // (a) Cac ban ghi da len lich/dang thanh cong luu ben vung trong mochi-schedule-history.json
  for (const h of Array.isArray(scheduleHistory) ? scheduleHistory : []) {
    if (!h || typeof h !== 'object') continue;
    const key = String(h.dateKey || '').trim() || getVietnamDateKey(h.scheduledAt);
    if (!key) continue;
    if (h.postId) seenPostIds.add(String(h.postId).trim());
    codeTrackingRecords.push({
      postCode: h.postCode || '',
      seq: h.seq || null,
      dateKey: key,
      finalCaption: ''
    });
    dayCounts.set(key, (dayCounts.get(key) || 0) + 1);
    const mins = getVietnamMinutesOfDay(h.scheduledAt);
    if (mins !== null) {
      if (!daySlotMinutes.has(key)) daySlotMinutes.set(key, []);
      daySlotMinutes.get(key).push(mins);
    }
    const hMs = h.scheduledAt ? new Date(h.scheduledAt).getTime() : NaN;
    if (Number.isFinite(hMs) && (latestOccupiedMs === null || hMs > latestOccupiedMs)) {
      latestOccupiedMs = hMs;
    }
  }

  // (b) Chi tinh cac bai dang o Hang cho (PENDING co lich), SCHEDULED hoac DONE - TUYET DOI KHONG tinh DRAFT / FAILED
  for (let i = 0; i < existingPosts.length; i++) {
    if (targetIdxSet.has(i)) continue;
    const p = existingPosts[i];
    if (!p || typeof p !== 'object') continue;

    let refTime = null;
    if (p.status === 'DONE') {
      refTime = p.postedAt || p.scheduledAt || p.createdAt;
    } else if (p.status === 'SCHEDULED') {
      refTime = p.scheduledAt || p.scheduledCompletedAt;
    } else if (p.status === 'PENDING' && p.scheduledAt) {
      refTime = p.scheduledAt;
    } else {
      // DRAFT, FAILED, hoac PENDING chua co lich -> khong chiem slot va khong cong don so thu tu ma bai
      continue;
    }

    if (p.id && seenPostIds.has(String(p.id).trim())) {
      // Da duoc dem tu scheduleHistory -> tranh dem trung lap 2 lan
      continue;
    }

    const key = getVietnamDateKey(refTime);
    if (!key) continue;

    if (p.id) seenPostIds.add(String(p.id).trim());
    codeTrackingRecords.push({
      postCode: p.postCode || '',
      finalCaption: p.finalCaption || '',
      dateKey: key
    });
    dayCounts.set(key, (dayCounts.get(key) || 0) + 1);
    const mins = getVietnamMinutesOfDay(refTime);
    if (mins !== null) {
      if (!daySlotMinutes.has(key)) daySlotMinutes.set(key, []);
      daySlotMinutes.get(key).push(mins);
    }
    const refMs = refTime instanceof Date ? refTime.getTime() : new Date(refTime).getTime();
    if (Number.isFinite(refMs) && (latestOccupiedMs === null || refMs > latestOccupiedMs)) {
      latestOccupiedMs = refMs;
    }
  }

  return { dayCounts, daySlotMinutes, codeTrackingRecords, latestOccupiedMs };
}

function findNextAvailableSlot({
  baseYear,
  baseMonth,
  baseDay,
  dayCounts,
  daySlotMinutes,
  defaultMin,
  maxAllowedMinOfDay,
  maxPostsPerDay,
  intervalMinutes,
  minValidMs
}) {
  const vnMinValid = new Date(minValidMs + 7 * 60 * 60 * 1000);
  const minValidDateKey = `${vnMinValid.getUTCFullYear()}-${String(vnMinValid.getUTCMonth() + 1).padStart(2, '0')}-${String(vnMinValid.getUTCDate()).padStart(2, '0')}`;
  const minValidRawMin =
    vnMinValid.getUTCHours() * 60 +
    vnMinValid.getUTCMinutes() +
    (vnMinValid.getUTCSeconds() > 0 || vnMinValid.getUTCMilliseconds() > 0 ? 1 : 0);
  const minValidMinCeil5 = Math.ceil(minValidRawMin / 5) * 5;

  for (let dayOffset = 0; dayOffset < 365; dayOffset++) {
    const dayUtc = new Date(Date.UTC(baseYear, baseMonth, baseDay + dayOffset, 0, 0, 0, 0));
    const y = dayUtc.getUTCFullYear();
    const m = dayUtc.getUTCMonth() + 1;
    const d = dayUtc.getUTCDate();
    const dateKey = `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

    if (dateKey < minValidDateKey) continue;

    const usedOnDay = dayCounts.get(dateKey) || 0;
    if (usedOnDay >= maxPostsPerDay) continue;

    const occupiedMins = daySlotMinutes.get(dateKey) || [];
    let candidateMin = defaultMin;

    if (occupiedMins.length > 0) {
      const latestOccMin = Math.max(...occupiedMins);
      candidateMin = Math.max(candidateMin, latestOccMin + intervalMinutes);
    }

    if (dateKey === minValidDateKey) {
      candidateMin = Math.max(candidateMin, minValidMinCeil5);
    }

    candidateMin = Math.ceil(candidateMin / 5) * 5;
    if (candidateMin > maxAllowedMinOfDay) continue;

    const slotHour = Math.floor(candidateMin / 60);
    const slotMin = candidateMin % 60;
    const candMs = Date.UTC(y, m - 1, d, slotHour - 7, slotMin, 0, 0);
    if (candMs < minValidMs) continue;

    return {
      assignedMs: candMs,
      assignedDateKey: dateKey,
      assignedMinOfDay: candidateMin
    };
  }

  return null;
}

function computeAutoSchedulePlan(existingPosts = [], options = {}) {
  const defaultTime = normalizeTimeHHMM(options.defaultTime, '09:00');
  const windowEndTime = normalizeTimeHHMM(options.windowEndTime || options.scheduleWindowEndTime, '21:00');
  const [endHour, endMinPart] = windowEndTime.split(':').map(Number);
  const maxAllowedMinOfDay = Math.min(23 * 60 + 55, endHour * 60 + endMinPart);
  const maxPostsPerDay = Math.max(1, Math.min(10, Math.floor(Number(options.maxPostsPerDay) || 1)));
  const intervalMinutes = Math.max(15, Math.min(720, Math.floor(Number(options.intervalMinutes) || 180)));
  const jitterMinutes = normalizeJitterMinutes(
    options.jitterMinutes !== undefined ? options.jitterMinutes : options.scheduleJitterMinutes
  );
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;
  const reschedulePending = Boolean(options.reschedulePending);
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  // Dem toi thieu 60 phut (lam tron len boi 5 phut) cho bai dau tien gan hien tai nhat
  const minValidMs = ceilTo5Minutes(nowMs + 60 * 60 * 1000).getTime();

  const [baseHour, baseMin] = defaultTime.split(':').map(Number);

  // Clone posts array
  const cloned = (existingPosts || []).map((p) => ({ ...p }));

  // Xac dinh bai can chia lich: DRAFT hoac PENDING chua co scheduledAt hop le (hoac tat ca PENDING neu reschedulePending=true)
  const targetIndices = [];
  const targetIdxSet = new Set();
  for (let i = 0; i < cloned.length; i++) {
    const p = cloned[i];
    const hasValidSched = Boolean(p.scheduledAt && Number.isFinite(new Date(p.scheduledAt).getTime()));
    const isTarget =
      p.status === 'DRAFT' ||
      (p.status === 'PENDING' && (!hasValidSched || reschedulePending));
    if (isTarget) {
      targetIndices.push(i);
      targetIdxSet.add(i);
    }
  }

  const scheduleHistory = Array.isArray(options.scheduleHistory) ? options.scheduleHistory : [];
  const { dayCounts, daySlotMinutes, codeTrackingRecords, latestOccupiedMs } = buildOccupiedScheduleState(
    cloned,
    targetIdxSet,
    scheduleHistory
  );

  // Khoa moc bat dau mot chieu: max(hien tai + 60p boi 5, bai muon nhat da chiem slot + effectiveGap boi 5)
  let cursorMinValidMs = minValidMs;
  let currentGapMinutes = intervalMinutes;
  if (latestOccupiedMs !== null) {
    currentGapMinutes = computeEffectiveGapMinutes(intervalMinutes, jitterMinutes, rng);
    const nextAfterLatest = ceilTo5Minutes(latestOccupiedMs + currentGapMinutes * 60 * 1000);
    if (nextAfterLatest) {
      cursorMinValidMs = Math.max(cursorMinValidMs, nextAfterLatest.getTime());
    }
  }

  const vnStart = new Date(cursorMinValidMs + 7 * 60 * 60 * 1000);
  const baseYear = vnStart.getUTCFullYear();
  const baseMonth = vnStart.getUTCMonth(); // 0-indexed
  const baseDay = vnStart.getUTCDate();
  const defaultMin = Math.ceil((baseHour * 60 + baseMin) / 5) * 5;

  const scheduledItems = [];

  for (const idx of targetIndices) {
    const post = cloned[idx];
    const slot = findNextAvailableSlot({
      baseYear,
      baseMonth,
      baseDay,
      dayCounts,
      daySlotMinutes,
      defaultMin,
      maxAllowedMinOfDay,
      maxPostsPerDay,
      intervalMinutes: currentGapMinutes,
      minValidMs: cursorMinValidMs
    });

    if (!slot) continue;

    const { assignedMs, assignedDateKey, assignedMinOfDay } = slot;
    dayCounts.set(assignedDateKey, (dayCounts.get(assignedDateKey) || 0) + 1);
    if (!daySlotMinutes.has(assignedDateKey)) daySlotMinutes.set(assignedDateKey, []);
    daySlotMinutes.get(assignedDateKey).push(assignedMinOfDay);
    currentGapMinutes = computeEffectiveGapMinutes(intervalMinutes, jitterMinutes, rng);
    const nextCursor = ceilTo5Minutes(assignedMs + currentGapMinutes * 60 * 1000);
    if (nextCursor) {
      cursorMinValidMs = Math.max(cursorMinValidMs, nextCursor.getTime());
    }

    const scheduledDate = new Date(assignedMs);
    const scheduledAt = toVietnamIsoString(scheduledDate);
    const newPostCode = getNextMochiPostCode(codeTrackingRecords, scheduledDate);
    codeTrackingRecords.push({ postCode: newPostCode, finalCaption: '', dateKey: assignedDateKey });

    const updatedCaption = post.finalCaption
      ? syncCaptionFirstLinePostCode(post.finalCaption, newPostCode)
      : buildMochiCaption({
          postCode: newPostCode,
          aiContent: post.aiContent,
          sizeText: post.sizeText,
          costVnd: post.costVnd,
          isFullSet: Boolean(post.isFullSet),
          splitPricing: post.splitPricing || null
        });

    cloned[idx] = normalizePostRecord({
      ...post,
      postCode: newPostCode,
      scheduledAt,
      status: 'PENDING',
      errorMessage: '',
      finalCaption: updatedCaption
    });

    scheduledItems.push({
      id: cloned[idx].id,
      postCode: newPostCode,
      scheduledAt,
      dateKey: assignedDateKey
    });
  }

  return {
    posts: cloned,
    scheduledCount: scheduledItems.length,
    scheduledItems,
    defaultTime,
    maxPostsPerDay
  };
}

async function autoScheduleMochiPosts(options = {}) {
  return enqueuePostsWrite(async () => {
    const config = await loadMochiConfig();
    const posts = await readMochiPosts();
    const scheduleHistory = Array.isArray(options.scheduleHistory)
      ? options.scheduleHistory
      : await readMochiScheduleHistory(posts);
    const plan = computeAutoSchedulePlan(posts, {
      defaultTime: options.defaultTime || config.scheduleDefaultTime || '09:00',
      windowEndTime: options.windowEndTime || config.windowEndTime || '21:00',
      maxPostsPerDay: options.maxPostsPerDay || config.scheduleMaxPerDay || 1,
      intervalMinutes: options.intervalMinutes || config.scheduleIntervalMinutes || 180,
      jitterMinutes:
        options.jitterMinutes !== undefined
          ? options.jitterMinutes
          : options.scheduleJitterMinutes !== undefined
          ? options.scheduleJitterMinutes
          : config.scheduleJitterMinutes || 0,
      reschedulePending: Boolean(options.reschedulePending),
      scheduleHistory
    });

    if (plan.scheduledCount > 0) {
      await writeJsonAtomic(MOCHI_POSTS_FILE, plan.posts);
    }

    return {
      ok: true,
      scheduledCount: plan.scheduledCount,
      scheduledItems: plan.scheduledItems,
      defaultTime: plan.defaultTime,
      maxPostsPerDay: plan.maxPostsPerDay,
      posts: plan.posts
    };
  });
}

function extract1688OfferId(rawUrlOrId) {
  const s = String(rawUrlOrId || '').trim();
  if (!s) return '';
  if (/^\d{6,}$/.test(s)) return s;
  const m = s.match(/\/offer\/(\d{6,})\.html/i) || s.match(/[?&](?:offerId|id)=(\d{6,})/i);
  return m ? m[1] : '';
}

function normalize1688OfferUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const id = extract1688OfferId(s);
  if (id) return `https://detail.1688.com/offer/${id}.html`;
  try {
    const u = new URL(s);
    return `${u.origin.toLowerCase()}${u.pathname.replace(/\/+$/, '').toLowerCase()}`;
  } catch (_) {
    return s.split(/[?#]/)[0].trim().toLowerCase();
  }
}

function getRecentlyPublishedOfferSet(existingPosts = [], days = 20, now = new Date()) {
  const safeDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 20;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;
  const offerIds = new Set();
  const normalizedUrls = new Set();
  let matchedPostCount = 0;

  for (const p of existingPosts || []) {
    if (!p || (p.status !== 'DONE' && p.status !== 'SCHEDULED')) continue;
    const refTime =
      p.status === 'DONE'
        ? p.postedAt || p.scheduledAt || p.createdAt
        : p.scheduledAt || p.scheduledCompletedAt || p.createdAt;
    const refMs = refTime ? new Date(refTime).getTime() : NaN;
    if (!Number.isFinite(refMs) || refMs < cutoffMs) continue;

    let added = false;
    const idDirect = extract1688OfferId(p.sourceOfferId);
    const idFromUrl = extract1688OfferId(p.sourceUrl);
    if (idDirect) {
      offerIds.add(idDirect);
      added = true;
    }
    if (idFromUrl) {
      offerIds.add(idFromUrl);
      added = true;
    }
    const normUrl = normalize1688OfferUrl(p.sourceUrl);
    if (normUrl) {
      normalizedUrls.add(normUrl);
      added = true;
    }
    if (added) matchedPostCount += 1;
  }

  return { offerIds, normalizedUrls, matchedPostCount, days: safeDays };
}

function isOfferRecentlyPublished(offer, recentSet) {
  if (!offer || !recentSet) return false;
  const id1 = extract1688OfferId(offer.offerId || offer.sourceOfferId);
  if (id1 && recentSet.offerIds && recentSet.offerIds.has(id1)) return true;
  const rawUrl = offer.detailUrl || offer.sourceUrl || offer.url || '';
  const id2 = extract1688OfferId(rawUrl);
  if (id2 && recentSet.offerIds && recentSet.offerIds.has(id2)) return true;
  const normUrl = normalize1688OfferUrl(rawUrl);
  if (normUrl && recentSet.normalizedUrls && recentSet.normalizedUrls.has(normUrl)) return true;
  return false;
}

function normalizeMochiTitle(rawTitle) {
  return String(rawTitle || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function extractImageHashesFromPaths(images = []) {
  const out = [];
  const seen = new Set();
  for (const img of Array.isArray(images) ? images : []) {
    const raw = String(img || '').trim();
    if (!raw) continue;
    const base = path.basename(raw);
    const m = base.match(/^\d+-([a-f0-9]{10})-/i);
    const key = m ? m[1].toLowerCase() : (/^[a-f0-9]{10,64}$/i.test(raw) ? raw.slice(0, 10).toLowerCase() : '');
    if (key && !seen.has(key)) {
      seen.add(key);
      out.push(key);
    }
  }
  return out;
}

async function readMochiSeenHistory(days = MOCHI_DEDUP_DAYS, now = new Date()) {
  const parsedDays = Number(days);
  if (Number.isFinite(parsedDays) && parsedDays <= 0) return [];
  const safeDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : MOCHI_DEDUP_DAYS;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const cutoffMs = nowMs - safeDays * 24 * 60 * 60 * 1000;
  try {
    const rawText = await fs.readFile(MOCHI_SEEN_HISTORY_FILE, 'utf8');
    const parsed = JSON.parse(rawText);
    const list = Array.isArray(parsed) ? parsed : [];
    return list.filter((it) => {
      if (!it || typeof it !== 'object') return false;
      const t = it.refTime || it.recordedAt;
      const ms = t ? new Date(t).getTime() : NaN;
      return Number.isFinite(ms) && ms >= cutoffMs;
    });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    return [];
  }
}

async function recordMochiSeenHistory(post, reason = 'SEEN') {
  if (!post || typeof post !== 'object') return;
  const offerId = extract1688OfferId(post.sourceOfferId) || extract1688OfferId(post.sourceUrl);
  const normalizedUrl = normalize1688OfferUrl(post.sourceUrl);
  const normTitle = normalizeMochiTitle(post.title);
  const imageHashes = extractImageHashesFromPaths(post.images);
  if (!offerId && !normalizedUrl && normTitle.length < 10 && imageHashes.length === 0) return;

  const nowIso = new Date().toISOString();
  const refTime = post.postedAt || post.scheduledAt || post.scheduledCompletedAt || nowIso;
  const existing = await readMochiSeenHistory(365);

  const matchIdx = existing.findIndex(
    (it) =>
      (offerId && it.offerId === offerId) ||
      (normalizedUrl && it.normalizedUrl === normalizedUrl)
  );
  const nextEntry = {
    offerId,
    normalizedUrl,
    normTitle,
    imageHashes,
    status: String(post.status || '').toUpperCase(),
    reason: String(reason || 'SEEN'),
    refTime,
    recordedAt: nowIso
  };
  if (matchIdx >= 0) {
    const mergedHashes = Array.from(new Set([...(existing[matchIdx].imageHashes || []), ...imageHashes]));
    existing[matchIdx] = {
      ...existing[matchIdx],
      ...nextEntry,
      normTitle: normTitle || existing[matchIdx].normTitle || '',
      imageHashes: mergedHashes
    };
  } else {
    existing.unshift(nextEntry);
  }
  await writeJsonAtomic(MOCHI_SEEN_HISTORY_FILE, existing);
}

function addPostToExclusionSet(exclusionSet, item = {}) {
  if (!exclusionSet || !item) return;
  const id1 = extract1688OfferId(item.offerId || item.sourceOfferId);
  const id2 = extract1688OfferId(item.detailUrl || item.sourceUrl || item.url);
  if (id1) exclusionSet.offerIds.add(id1);
  if (id2) exclusionSet.offerIds.add(id2);
  const normUrl = normalize1688OfferUrl(item.detailUrl || item.sourceUrl || item.url || item.normalizedUrl);
  if (normUrl) exclusionSet.normalizedUrls.add(normUrl);
  const nt = normalizeMochiTitle(item.normTitle || item.title);
  if (nt.length >= 10) exclusionSet.normTitles.add(nt);
  const hashes = Array.isArray(item.imageHashes) && item.imageHashes.length
    ? item.imageHashes.map((h) => String(h || '').slice(0, 10).toLowerCase()).filter(Boolean)
    : extractImageHashesFromPaths(item.images);
  for (const h of hashes) exclusionSet.imageHashes.add(h);
}

function formatDateDDMMYYYYVN(ms) {
  if (!Number.isFinite(ms)) return '';
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vn.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

function recordExclusionDateMeta(exclusionSet, record, refMs) {
  if (!exclusionSet || !exclusionSet.matchedDateByKey || !record) return;
  const dateStr = formatDateDDMMYYYYVN(refMs);
  if (!dateStr) return;
  const id = extract1688OfferId(record.sourceOfferId || record.offerId) || extract1688OfferId(record.sourceUrl || record.detailUrl || record.url);
  if (id && !exclusionSet.matchedDateByKey.has('id:' + id)) {
    exclusionSet.matchedDateByKey.set('id:' + id, dateStr);
  }
  const normUrl = normalize1688OfferUrl(record.sourceUrl || record.detailUrl || record.url);
  if (normUrl && !exclusionSet.matchedDateByKey.has('url:' + normUrl)) {
    exclusionSet.matchedDateByKey.set('url:' + normUrl, dateStr);
  }
  const nt = normalizeMochiTitle(record.title || record.detailTitle);
  if (nt.length >= 10 && !exclusionSet.matchedDateByKey.has('title:' + nt)) {
    exclusionSet.matchedDateByKey.set('title:' + nt, dateStr);
  }
}

function buildMochiExclusionSet(existingPosts = [], historyEntries = [], days = MOCHI_DEDUP_DAYS, now = new Date()) {
  const parsedDays = Number(days);
  const isDisabled = Number.isFinite(parsedDays) && parsedDays <= 0;
  const safeDays = isDisabled ? 0 : (Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : MOCHI_DEDUP_DAYS);
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const cutoffMs = safeDays > 0 ? nowMs - safeDays * 24 * 60 * 60 * 1000 : Infinity;

  const exclusionSet = {
    offerIds: new Set(),
    normalizedUrls: new Set(),
    normTitles: new Set(),
    imageHashes: new Set(),
    matchedDateByKey: new Map(),
    days: safeDays,
    enabled: !isDisabled,
    activePostsBlocked: 0,
    historyBlocked: 0
  };

  if (isDisabled) {
    return exclusionSet;
  }

  for (const p of existingPosts || []) {
    if (!p) continue;
    const st = String(p.status || '').toUpperCase();
    if (st === 'DRAFT' || st === 'PENDING' || st === 'FAILED') {
      const refTime = p.updatedAt || p.createdAt || p.scheduledAt;
      const refMs = refTime ? new Date(refTime).getTime() : NaN;
      if (!Number.isFinite(refMs) || refMs >= cutoffMs) {
        addPostToExclusionSet(exclusionSet, p);
        recordExclusionDateMeta(exclusionSet, p, refMs);
        exclusionSet.activePostsBlocked += 1;
      }
      continue;
    }
    if (st === 'DONE' || st === 'SCHEDULED') {
      const refTime =
        st === 'DONE'
          ? p.postedAt || p.scheduledAt || p.createdAt
          : p.scheduledAt || p.scheduledCompletedAt || p.createdAt;
      const refMs = refTime ? new Date(refTime).getTime() : NaN;
      if (Number.isFinite(refMs) && refMs >= cutoffMs) {
        addPostToExclusionSet(exclusionSet, p);
        recordExclusionDateMeta(exclusionSet, p, refMs);
        exclusionSet.activePostsBlocked += 1;
      }
    }
  }

  for (const h of historyEntries || []) {
    if (!h) continue;
    const t = h.refTime || h.recordedAt;
    const ms = t ? new Date(t).getTime() : NaN;
    if (!Number.isFinite(ms) || ms < cutoffMs) continue;
    addPostToExclusionSet(exclusionSet, h);
    recordExclusionDateMeta(exclusionSet, h, ms);
    exclusionSet.historyBlocked += 1;
  }

  return exclusionSet;
}

function isOfferExcluded(offer, exclusionSet) {
  if (!offer || !exclusionSet || exclusionSet.enabled === false) {
    return { excluded: false, reason: '', matchedDate: '' };
  }
  const dateMap = exclusionSet.matchedDateByKey;
  const id1 = extract1688OfferId(offer.offerId || offer.sourceOfferId);
  if (id1 && exclusionSet.offerIds.has(id1)) {
    return { excluded: true, reason: 'offerId', matchedDate: (dateMap && dateMap.get('id:' + id1)) || '' };
  }
  const rawUrl = offer.detailUrl || offer.sourceUrl || offer.url || '';
  const id2 = extract1688OfferId(rawUrl);
  if (id2 && exclusionSet.offerIds.has(id2)) {
    return { excluded: true, reason: 'urlOfferId', matchedDate: (dateMap && dateMap.get('id:' + id2)) || '' };
  }
  const normUrl = normalize1688OfferUrl(rawUrl);
  if (normUrl && exclusionSet.normalizedUrls.has(normUrl)) {
    return { excluded: true, reason: 'cleanUrl', matchedDate: (dateMap && dateMap.get('url:' + normUrl)) || '' };
  }
  const nt = normalizeMochiTitle(offer.title || offer.detailTitle);
  if (nt.length >= 10 && exclusionSet.normTitles.has(nt)) {
    return { excluded: true, reason: 'title', matchedDate: (dateMap && dateMap.get('title:' + nt)) || '' };
  }
  return { excluded: false, reason: '' };
}

function hasDuplicateImagesInExclusion(sha256List = [], exclusionSet) {
  if (!exclusionSet || !exclusionSet.imageHashes || !exclusionSet.imageHashes.size) return false;
  const list = (Array.isArray(sha256List) ? sha256List : [])
    .map((h) => String(h || '').slice(0, 10).toLowerCase())
    .filter(Boolean);
  if (!list.length) return false;
  let dupCnt = 0;
  for (const h of list) {
    if (exclusionSet.imageHashes.has(h)) dupCnt += 1;
  }
  // Trung tu 2 anh tro len hoac >= 50% bo anh tai ve -> coi la trung san pham (du khac offerId)
  return dupCnt >= 2 || dupCnt / list.length >= 0.5;
}

function getVietnamMinutesOfDay(isoOrDate) {
  if (!isoOrDate) return null;
  const ms = isoOrDate instanceof Date ? isoOrDate.getTime() : new Date(isoOrDate).getTime();
  if (!Number.isFinite(ms)) return null;
  const vn = new Date(ms + 7 * 60 * 60 * 1000);
  return vn.getUTCHours() * 60 + vn.getUTCMinutes();
}

function computePushToQueuePlan(existingPosts = [], postIds = [], options = {}) {
  const defaultTime = normalizeTimeHHMM(options.defaultTime || options.scheduleDefaultTime, '09:00');
  const windowEndTime = normalizeTimeHHMM(options.windowEndTime || options.scheduleWindowEndTime, '21:00');
  const [endHour, endMinPart] = windowEndTime.split(':').map(Number);
  const maxAllowedMinOfDay = Math.min(23 * 60 + 55, endHour * 60 + endMinPart);
  const maxPostsPerDay = Math.max(
    1,
    Math.min(10, Math.floor(Number(options.maxPostsPerDay || options.scheduleMaxPerDay) || 1))
  );
  const intervalMinutes = Math.max(
    15,
    Math.min(720, Math.floor(Number(options.intervalMinutes || options.scheduleIntervalMinutes || options.minGapMinutes) || 120))
  );
  const jitterMinutes = normalizeJitterMinutes(
    options.jitterMinutes !== undefined ? options.jitterMinutes : options.scheduleJitterMinutes
  );
  const rng = typeof options.rng === 'function' ? options.rng : Math.random;
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.now();
  const minValidMs = ceilTo5Minutes(nowMs + 60 * 60 * 1000).getTime();
  const [baseHour, baseMin] = defaultTime.split(':').map(Number);

  const cloned = (existingPosts || []).map((p) => ({ ...p }));
  const idToIdx = new Map();
  for (let i = 0; i < cloned.length; i++) {
    idToIdx.set(cloned[i].id, i);
  }

  // Giu dung thu tu postIds nguoi dung tich chon; bo qua bai da DONE hoac SCHEDULED
  const targetIndices = [];
  const targetIdxSet = new Set();
  for (const rawId of Array.isArray(postIds) ? postIds : []) {
    const id = String(rawId || '').trim();
    if (!id || !idToIdx.has(id)) continue;
    const idx = idToIdx.get(id);
    if (targetIdxSet.has(idx)) continue;
    const p = cloned[idx];
    if (p.status === 'DONE' || p.status === 'SCHEDULED') continue;
    targetIndices.push(idx);
    targetIdxSet.add(idx);
  }

  const scheduleHistory = Array.isArray(options.scheduleHistory) ? options.scheduleHistory : [];
  const { dayCounts, daySlotMinutes, codeTrackingRecords, latestOccupiedMs } = buildOccupiedScheduleState(
    cloned,
    targetIdxSet,
    scheduleHistory
  );

  // Khoa moc bat dau mot chieu: max(hien tai + 60p boi 5, bai muon nhat da chiem slot + effectiveGap boi 5)
  let cursorMinValidMs = minValidMs;
  let currentGapMinutes = intervalMinutes;
  if (latestOccupiedMs !== null) {
    currentGapMinutes = computeEffectiveGapMinutes(intervalMinutes, jitterMinutes, rng);
    const nextAfterLatest = ceilTo5Minutes(latestOccupiedMs + currentGapMinutes * 60 * 1000);
    if (nextAfterLatest) {
      cursorMinValidMs = Math.max(cursorMinValidMs, nextAfterLatest.getTime());
    }
  }

  const vnStart = new Date(cursorMinValidMs + 7 * 60 * 60 * 1000);
  const baseYear = vnStart.getUTCFullYear();
  const baseMonth = vnStart.getUTCMonth();
  const baseDay = vnStart.getUTCDate();
  const defaultMin = Math.ceil((baseHour * 60 + baseMin) / 5) * 5;
  const pushedItems = [];

  for (const idx of targetIndices) {
    const post = cloned[idx];
    const slot = findNextAvailableSlot({
      baseYear,
      baseMonth,
      baseDay,
      dayCounts,
      daySlotMinutes,
      defaultMin,
      maxAllowedMinOfDay,
      maxPostsPerDay,
      intervalMinutes: currentGapMinutes,
      minValidMs: cursorMinValidMs
    });

    if (!slot) continue;

    const { assignedMs, assignedDateKey, assignedMinOfDay } = slot;
    dayCounts.set(assignedDateKey, (dayCounts.get(assignedDateKey) || 0) + 1);
    if (!daySlotMinutes.has(assignedDateKey)) daySlotMinutes.set(assignedDateKey, []);
    daySlotMinutes.get(assignedDateKey).push(assignedMinOfDay);
    currentGapMinutes = computeEffectiveGapMinutes(intervalMinutes, jitterMinutes, rng);
    const nextCursor = ceilTo5Minutes(assignedMs + currentGapMinutes * 60 * 1000);
    if (nextCursor) {
      cursorMinValidMs = Math.max(cursorMinValidMs, nextCursor.getTime());
    }

    const scheduledDate = new Date(assignedMs);
    const scheduledAt = toVietnamIsoString(scheduledDate);
    const newPostCode = getNextMochiPostCode(codeTrackingRecords, scheduledDate);
    codeTrackingRecords.push({ postCode: newPostCode, finalCaption: '', dateKey: assignedDateKey });

    const updatedCaption = post.finalCaption
      ? syncCaptionFirstLinePostCode(post.finalCaption, newPostCode)
      : buildMochiCaption({
          postCode: newPostCode,
          aiContent: post.aiContent,
          sizeText: post.sizeText,
          costVnd: post.costVnd,
          isFullSet: Boolean(post.isFullSet),
          splitPricing: post.splitPricing || null
        });

    cloned[idx] = normalizePostRecord({
      ...post,
      postCode: newPostCode,
      scheduledAt,
      status: 'PENDING',
      errorMessage: '',
      finalCaption: updatedCaption
    });

    pushedItems.push({
      id: cloned[idx].id,
      postCode: newPostCode,
      scheduledAt,
      dateKey: assignedDateKey,
      minuteOfDay: assignedMinOfDay
    });
  }

  return {
    posts: cloned,
    pushedCount: pushedItems.length,
    pushedItems,
    defaultTime,
    maxPostsPerDay,
    intervalMinutes
  };
}

async function pushMochiPostsToQueue(postIds = [], options = {}) {
  return enqueuePostsWrite(async () => {
    const config = await loadMochiConfig();
    const posts = await readMochiPosts();
    const scheduleHistory = Array.isArray(options.scheduleHistory)
      ? options.scheduleHistory
      : await readMochiScheduleHistory(posts);
    const plan = computePushToQueuePlan(posts, postIds, {
      defaultTime: options.defaultTime || config.scheduleDefaultTime || '09:00',
      windowEndTime: options.windowEndTime || config.windowEndTime || '21:00',
      maxPostsPerDay: options.maxPostsPerDay || config.scheduleMaxPerDay || 1,
      intervalMinutes: options.intervalMinutes || config.scheduleIntervalMinutes || 180,
      jitterMinutes:
        options.jitterMinutes !== undefined
          ? options.jitterMinutes
          : options.scheduleJitterMinutes !== undefined
          ? options.scheduleJitterMinutes
          : config.scheduleJitterMinutes || 0,
      scheduleHistory
    });

    if (plan.pushedCount > 0) {
      await writeJsonAtomic(MOCHI_POSTS_FILE, plan.posts);
    }

    return {
      ok: true,
      pushedCount: plan.pushedCount,
      pushedItems: plan.pushedItems,
      defaultTime: plan.defaultTime,
      maxPostsPerDay: plan.maxPostsPerDay,
      intervalMinutes: plan.intervalMinutes,
      posts: plan.posts
    };
  });
}

async function returnMochiPostToDraft(postId) {
  return enqueuePostsWrite(async () => {
    const posts = await readMochiPosts();
    const idx = posts.findIndex((p) => p.id === postId);
    if (idx < 0) return { ok: false, post: null, posts };
    const updated = normalizePostRecord({
      ...posts[idx],
      status: 'DRAFT',
      scheduledAt: null,
      errorMessage: ''
    });
    posts[idx] = updated;
    await writeJsonAtomic(MOCHI_POSTS_FILE, posts);
    return { ok: true, post: updated, posts };
  });
}

function inferImageExt(fileName, dataBase64) {
  const rawExt = path.extname(String(fileName || '')).toLowerCase();
  if (ALLOWED_IMAGE_EXTS.has(rawExt)) return rawExt;
  const m = String(dataBase64 || '').match(/^data:image\/([a-zA-Z0-9.+-]+);base64,/i);
  if (m) {
    const subtype = m[1].toLowerCase();
    if (subtype === 'png') return '.png';
    if (subtype === 'webp') return '.webp';
    if (subtype === 'gif') return '.gif';
    if (subtype === 'bmp') return '.bmp';
    return '.jpg';
  }
  return '.jpg';
}

async function ensureDirHashIndex(mediaDir) {
  const resolvedDir = path.resolve(mediaDir);
  await fs.mkdir(resolvedDir, { recursive: true });
  let map = mediaHashIndexByDir.get(resolvedDir);
  if (!map) {
    map = new Map();
    mediaHashIndexByDir.set(resolvedDir, map);
    const entries = await fs.readdir(resolvedDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;
      const fullPath = path.join(resolvedDir, entry.name);
      try {
        const buf = await fs.readFile(fullPath);
        map.set(sha256Buffer(buf), entry.name);
      } catch (_) {}
    }
  }
  return { resolvedDir, map };
}

function inferImageExtFromContentType(fileName, contentType) {
  const rawExt = path.extname(String(fileName || '')).toLowerCase();
  if (ALLOWED_IMAGE_EXTS.has(rawExt)) return rawExt;
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('png')) return '.png';
  if (ct.includes('webp')) return '.webp';
  if (ct.includes('gif')) return '.gif';
  if (ct.includes('bmp')) return '.bmp';
  return '.jpg';
}

async function saveMochiMediaBuffer(fileName, buf, contentType, customMediaDir) {
  const config = await loadMochiConfig();
  const targetDir = String(customMediaDir || config.mediaDir || DEFAULT_MOCHI_MEDIA_DIR).trim();
  const { resolvedDir, map } = await ensureDirHashIndex(targetDir);

  if (!Buffer.isBuffer(buf) || !buf.length) {
    throw new Error('Du lieu anh trong (buffer rong).');
  }

  const hash = sha256Buffer(buf);
  const existingName = map.get(hash);
  if (existingName) {
    const existingPath = path.join(resolvedDir, existingName);
    if (fsSync.existsSync(existingPath)) {
      const stat = await fs.stat(existingPath);
      return {
        mediaPath: existingPath,
        fileName: existingName,
        sha256: hash,
        sizeBytes: stat.size,
        deduplicated: true,
        previewUrl: `/api/mochi/media/${encodeURIComponent(existingName)}`
      };
    }
    map.delete(hash);
  }

  const ext = inferImageExtFromContentType(fileName, contentType);
  const baseRaw = path.basename(String(fileName || 'mochi'), path.extname(String(fileName || '')));
  const safeBase = baseRaw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48) || 'mochi';
  const savedName = `${Date.now()}-${hash.slice(0, 10)}-${safeBase}${ext}`;
  const savedPath = path.join(resolvedDir, savedName);

  await fs.writeFile(savedPath, buf);
  map.set(hash, savedName);

  return {
    mediaPath: savedPath,
    fileName: savedName,
    sha256: hash,
    sizeBytes: buf.length,
    deduplicated: false,
    previewUrl: `/api/mochi/media/${encodeURIComponent(savedName)}`
  };
}

async function saveMochiMediaBase64(fileName, dataBase64, customMediaDir) {
  const rawBase64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/, '').trim();
  if (!rawBase64) {
    throw new Error('Du lieu anh trong (base64 rong).');
  }
  const buf = Buffer.from(rawBase64, 'base64');
  if (!buf.length) {
    throw new Error('Khong giai ma duoc du lieu anh.');
  }
  const ext = inferImageExt(fileName, dataBase64);
  const ensuredName = path.extname(String(fileName || '')) ? fileName : `${fileName || 'mochi'}${ext}`;
  return saveMochiMediaBuffer(ensuredName, buf, '', customMediaDir);
}

function collectReferencedMediaSets(posts, resolvedDir) {
  const refFullPaths = new Set();
  const refBaseNames = new Set();
  const normDir = resolvedDir.toLowerCase();

  for (const post of posts) {
    for (const img of post.images || []) {
      const trimmed = String(img || '').trim();
      if (!trimmed) continue;
      const abs = path.resolve(trimmed);
      refFullPaths.add(abs.toLowerCase());
      if (path.dirname(abs).toLowerCase() === normDir) {
        refBaseNames.add(path.basename(abs).toLowerCase());
      }
    }
  }
  return { refFullPaths, refBaseNames };
}

async function getMochiMediaStats(customMediaDir) {
  const config = await loadMochiConfig();
  const targetDir = path.resolve(String(customMediaDir || config.mediaDir || DEFAULT_MOCHI_MEDIA_DIR).trim());
  const posts = await readMochiPosts();
  const { refFullPaths, refBaseNames } = collectReferencedMediaSets(posts, targetDir);

  if (!fsSync.existsSync(targetDir)) {
    return {
      mediaDir: targetDir,
      exists: false,
      totalFiles: 0,
      totalBytes: 0,
      orphanFiles: 0,
      orphanBytes: 0
    };
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true }).catch(() => []);
  let totalFiles = 0;
  let totalBytes = 0;
  let orphanFiles = 0;
  let orphanBytes = 0;

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;
    const fullPath = path.join(targetDir, entry.name);
    let size = 0;
    try {
      const st = await fs.stat(fullPath);
      size = st.size;
    } catch (_) {
      continue;
    }
    totalFiles++;
    totalBytes += size;
    const isRef =
      refFullPaths.has(fullPath.toLowerCase()) || refBaseNames.has(entry.name.toLowerCase());
    if (!isRef) {
      orphanFiles++;
      orphanBytes += size;
    }
  }

  return {
    mediaDir: targetDir,
    exists: true,
    totalFiles,
    totalBytes,
    orphanFiles,
    orphanBytes
  };
}

async function cleanupOrphanMochiMedia(customMediaDir) {
  const config = await loadMochiConfig();
  const targetDir = path.resolve(String(customMediaDir || config.mediaDir || DEFAULT_MOCHI_MEDIA_DIR).trim());
  await fs.mkdir(targetDir, { recursive: true });

  const posts = await readMochiPosts();
  const { refFullPaths, refBaseNames } = collectReferencedMediaSets(posts, targetDir);
  const entries = await fs.readdir(targetDir, { withFileTypes: true });

  let scannedCount = 0;
  let referencedCount = 0;
  let deletedCount = 0;
  let freedBytes = 0;
  const deletedFiles = [];

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith('.')) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!ALLOWED_IMAGE_EXTS.has(ext)) continue;

    scannedCount++;
    const fullPath = path.join(targetDir, entry.name);
    const isRef =
      refFullPaths.has(fullPath.toLowerCase()) || refBaseNames.has(entry.name.toLowerCase());
    if (isRef) {
      referencedCount++;
      continue;
    }

    try {
      const st = await fs.stat(fullPath);
      await fs.unlink(fullPath);
      deletedCount++;
      freedBytes += st.size;
      deletedFiles.push(entry.name);
    } catch (_) {}
  }

  // Refresh in-memory hash cache for this folder after deletion
  mediaHashIndexByDir.delete(targetDir);

  return {
    ok: true,
    mediaDir: targetDir,
    scannedCount,
    referencedCount,
    deletedCount,
    freedBytes,
    freedMb: Number((freedBytes / (1024 * 1024)).toFixed(2)),
    deletedFiles
  };
}

module.exports = {
  ROOT_DIR,
  MOCHI_CONFIG_FILE,
  MOCHI_POSTS_FILE,
  DEFAULT_MOCHI_MEDIA_DIR,
  MOCHI_PROFILES_ROOT,
  MOCHI_PROFILE_1688_DIR,
  MOCHI_PROFILE_FB_DIR,
  ALLOWED_IMAGE_EXTS,
  normalizeShopUrlKey,
  dedupeShopUrls,
  normalizeShopMeta,
  loadMochiConfig,
  saveMochiConfig,
  updateMochiShopMeta,
  sanitizeConfigForUi,
  resolveEffectiveGeminiApiKey,
  formatVnd,
  detectIsFullSetFromText,
  formatMochiHashPrice,
  formatMochiSizeLine,
  getVietnamDatePrefix,
  getNextMochiPostCode,
  generateNextMochiPostCode,
  DEFAULT_EXCHANGE_RATE_CNY,
  DEFAULT_FIXED_MARKUP_VND,
  resolveMochiCostOptions,
  roundNicePriceK,
  calculateMochiCost,
  calculateMochiSplitPricing,
  formatMochiSplitPriceNote,
  normalizeSplitPricing,
  buildMochiCaption,
  readMochiPosts,
  toVietnamIsoString,
  normalizeJitterMinutes,
  computeEffectiveGapMinutes,
  ceilTo5Minutes,
  ceilTo5MinutesIso,
  getVietnamDateKey,
  syncCaptionFirstLinePostCode,
  computeAutoSchedulePlan,
  autoScheduleMochiPosts,
  extract1688OfferId,
  normalize1688OfferUrl,
  getRecentlyPublishedOfferSet,
  MOCHI_SEEN_HISTORY_FILE,
  MOCHI_SCHEDULE_HISTORY_FILE,
  readMochiScheduleHistory,
  recordMochiScheduleHistory,
  isOfferRecentlyPublished,
  normalizeMochiTitle,
  extractImageHashesFromPaths,
  readMochiSeenHistory,
  recordMochiSeenHistory,
  addPostToExclusionSet,
  buildMochiExclusionSet,
  isOfferExcluded,
  hasDuplicateImagesInExclusion,
  computePushToQueuePlan,
  pushMochiPostsToQueue,
  returnMochiPostToDraft,
  extractFbPageId,
  normalizePostThreadsState,
  getEligibleMochiThreadsPosts,
  normalizePostFanpageState,
  getEligibleMochiFanpagePosts,
  upsertMochiPost,
  updateMochiPostStatus,
  updateMochiPostThreadsStatus,
  updateMochiPostFanpageStatus,
  deleteMochiPost,
  getMochiPostById,
  saveMochiMediaBuffer,
  saveMochiMediaBase64,
  getMochiMediaStats,
  cleanupOrphanMochiMedia
};
