const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const { ROOT_DIR, DATA_DIR, toLocalISOString } = require('./queueManager');

const COMMENT_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'threads-comment-campaign.json');
const COMMENT_HISTORY_FILE = path.join(DATA_DIR, 'threads-commented.json');
const COMMENT_MEDIA_DIR = path.join(DATA_DIR, 'threads-comment-media');
const THREADS_DEFAULT_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_threads');
const COMMENT_ACCOUNTS_FILE = path.join(ROOT_DIR, 'config', 'threads-comment-accounts.json');
const COMMENT_CAMPAIGNS_DIR = path.join(ROOT_DIR, 'config', 'threads-comment-campaigns');
const COMMENT_PROFILES_DIR = path.join(ROOT_DIR, 'profiles', 'threads-comment');

/**
 * Resolve nested or flat spin-text {a|b|c}, preserve newlines, and strip http/https links.
 */
function resolveSpinText(template) {
  let result = String(template || '');
  const pattern = /\{([^{}]+)\}/;
  while (pattern.test(result)) {
    result = result.replace(pattern, (_, group) => {
      const choices = group.split('|');
      return choices[Math.floor(Math.random() * choices.length)] || '';
    });
  }
  result = result
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .trim();
  return result;
}

function normalizeTemplates(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((item, idx) => {
      if (typeof item === 'string') {
        return {
          id: `tpl_${idx + 1}`,
          enabled: true,
          text: item,
          mediaList: []
        };
      }
      let mediaList = [];
      if (Array.isArray(item.mediaList)) {
        mediaList = item.mediaList
          .filter((m) => m && typeof m.mediaPath === 'string' && m.mediaPath.trim().length > 0)
          .map((m) => ({
            mediaPath: String(m.mediaPath),
            mediaName: String(m.mediaName || path.basename(m.mediaPath)),
            mediaType: String(m.mediaType || 'image')
          }));
      } else if (typeof item.mediaPath === 'string' && item.mediaPath.trim().length > 0) {
        mediaList = [
          {
            mediaPath: String(item.mediaPath),
            mediaName: String(item.mediaName || path.basename(item.mediaPath)),
            mediaType: String(item.mediaType || 'image')
          }
        ];
      }
      return {
        id: item.id || `tpl_${idx + 1}`,
        enabled: item.enabled !== false,
        text: typeof item.text === 'string' ? item.text : '',
        mediaList
      };
    })
    .filter(
      (t) =>
        t.text.trim().length > 0 ||
        t.mediaList.some((m) => m.mediaPath && fsSync.existsSync(m.mediaPath))
    );
}

async function saveCommentMediaBase64(fileName, base64Data) {
  await fs.mkdir(COMMENT_MEDIA_DIR, { recursive: true });
  const safeName = String(fileName || 'media.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
  const savedName = `${Date.now()}-${safeName}`;
  const fullPath = path.join(COMMENT_MEDIA_DIR, savedName);
  const rawBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '');
  await fs.writeFile(fullPath, Buffer.from(rawBase64, 'base64'));
  const ext = path.extname(safeName).toLowerCase();
  const mediaType = ['.mp4', '.mov', '.webm', '.m4v'].includes(ext) ? 'video' : 'image';
  return { mediaPath: fullPath, mediaName: savedName, mediaType };
}

function normalizePostUrl(rawUrl) {
  try {
    const u = new URL(rawUrl, 'https://www.threads.com');
    return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
  } catch {
    return String(rawUrl || '').split('?')[0].replace(/\/+$/, '');
  }
}

function extractPostId(postUrl) {
  const m = String(postUrl || '').match(/\/post\/([^/?#]+)/i);
  return m ? m[1] : normalizePostUrl(postUrl);
}

function getVnDateString(date = new Date()) {
  const vn = new Date(date.getTime() + 7 * 60 * 60 * 1000);
  const yyyy = vn.getUTCFullYear();
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

const DEFAULT_EXCLUDE_KEYWORDS = [
  'shopee',
  'lazada',
  'tiktok',
  'link bio',
  'pass',
  'thanh lý',
  'tuyển sỉ',
  'ctv',
  'aff',
  'http'
];

const DEFAULT_AI_TARGET_PROMPT =
  'Ưu tiên 8-10 điểm (HIGH_INTENT): Người dùng thật đang trực tiếp hỏi mua, xin gợi ý, xin link, phân vân chọn mẫu hoặc tìm quà tặng liên quan đến túi xách, túi tote, túi đi học/đi làm, túi đựng mỹ phẩm, phụ kiện thời trang nữ. Mức 6-7 điểm (MEDIUM_INTENT): Bài chia sẻ outfit, đồ đi học/đi làm hoặc thảo luận mua sắm tự nhiên có tương tác thật mà comment gợi ý túi/quà tặng vẫn hợp ngữ cảnh. Loại thẳng 1-5 điểm (LOW_OR_SPAM): Bài của shop/người bán tự PR hoặc thả link affiliate, bài pass/thanh lý đồ cũ, bài than thở tâm sự cá nhân không liên quan mua sắm, bài câu tương tác nhảm hoặc nội dung quá mơ hồ vô nghĩa.';

function applyQualityFilterDefaults(cfg) {
  if (!cfg.discoveryMode) cfg.discoveryMode = 'feed';
  const age = Number(cfg.maxPostAgeDays);
  cfg.maxPostAgeDays = Number.isFinite(age) ? Math.min(365, Math.max(1, Math.round(age))) : 7;

  const minLikes = Number(cfg.minLikes);
  cfg.minLikes = Number.isFinite(minLikes) ? Math.max(0, Math.round(minLikes)) : 2;

  const minReplies = Number(cfg.minReplies);
  cfg.minReplies = Number.isFinite(minReplies) ? Math.max(0, Math.round(minReplies)) : 1;

  const minTextLength = Number(cfg.minTextLength);
  cfg.minTextLength = Number.isFinite(minTextLength) ? Math.max(0, Math.round(minTextLength)) : 1;

  cfg.skipDefaultAvatar = cfg.skipDefaultAvatar === true;
  cfg.aiFilterEnabled = cfg.aiFilterEnabled !== false;
  const aiMinScore = Number(cfg.aiMinScore);
  cfg.aiMinScore = Number.isFinite(aiMinScore) ? Math.min(10, Math.max(1, Math.round(aiMinScore))) : 7;
  cfg.geminiApiKey = typeof cfg.geminiApiKey === 'string' ? cfg.geminiApiKey.trim() : '';
  cfg.aiTargetPrompt =
    typeof cfg.aiTargetPrompt === 'string' && cfg.aiTargetPrompt.trim()
      ? cfg.aiTargetPrompt.trim()
      : DEFAULT_AI_TARGET_PROMPT;

  if (Array.isArray(cfg.excludeKeywords)) {
    cfg.excludeKeywords = cfg.excludeKeywords.map((k) => String(k).trim()).filter(Boolean);
  } else if (typeof cfg.excludeKeywords === 'string') {
    cfg.excludeKeywords = cfg.excludeKeywords.split(',').map((k) => k.trim()).filter(Boolean);
  } else {
    cfg.excludeKeywords = [...DEFAULT_EXCLUDE_KEYWORDS];
  }
  return cfg;
}

function normalizeKeywords(rawKeywords) {
  let items = [];
  if (Array.isArray(rawKeywords)) {
    items = rawKeywords;
  } else if (typeof rawKeywords === 'string') {
    items = rawKeywords.split(/\r?\n|,/);
  }
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const text = typeof item === 'string' ? item.trim() : String(item?.text || '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const enabled = typeof item === 'string' ? true : item?.enabled !== false;
    out.push({ text, enabled });
  }
  return out;
}

function slugifyAccountId(label, existingIds = new Set()) {
  const ascii = String(label || '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28) || 'nick';
  const base = ascii === 'default' ? 'nick' : ascii;
  let candidate = `${base}-${Math.random().toString(36).slice(2, 6)}`;
  while (existingIds.has(candidate) || candidate === 'default') {
    candidate = `${base}-${Math.random().toString(36).slice(2, 6)}`;
  }
  return candidate;
}

function buildDefaultAccountRecord() {
  return {
    id: 'default',
    label: 'Nick chính (Mặc định)',
    profileDir: THREADS_DEFAULT_PROFILE_DIR,
    useSharedCampaign: true,
    createdAt: toLocalISOString(new Date())
  };
}

async function writeCommentAccounts(accounts) {
  await fs.mkdir(path.dirname(COMMENT_ACCOUNTS_FILE), { recursive: true });
  await fs.writeFile(COMMENT_ACCOUNTS_FILE, JSON.stringify({ accounts }, null, 2) + '\n', 'utf8');
}

async function loadCommentAccounts() {
  let accounts = null;
  let needsWrite = false;
  try {
    const rawAcc = await fs.readFile(COMMENT_ACCOUNTS_FILE, 'utf8');
    const parsed = JSON.parse(rawAcc);
    if (Array.isArray(parsed?.accounts) && parsed.accounts.length > 0) {
      accounts = parsed.accounts;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Loi doc threads-comment-accounts.json: ${err.message}`);
    }
  }
  if (!accounts) {
    accounts = [buildDefaultAccountRecord()];
    needsWrite = true;
  }
  const normalized = accounts
    .filter((a) => a && typeof a.id === 'string' && a.id.trim())
    .map((a) => {
      const id = String(a.id).trim();
      const isDefault = id === 'default';
      return {
        id,
        label: String(a.label || (isDefault ? 'Nick chính (Mặc định)' : id)).trim(),
        profileDir: String(a.profileDir || (isDefault ? THREADS_DEFAULT_PROFILE_DIR : path.join(COMMENT_PROFILES_DIR, id))),
        useSharedCampaign: a.useSharedCampaign !== false,
        createdAt: a.createdAt || toLocalISOString(new Date())
      };
    });
  if (!normalized.some((a) => a.id === 'default')) {
    normalized.unshift(buildDefaultAccountRecord());
    needsWrite = true;
  }
  if (needsWrite) {
    await writeCommentAccounts(normalized);
  }
  return normalized;
}

async function getCommentAccountById(accountId = 'default') {
  const targetId = String(accountId || 'default').trim() || 'default';
  const accounts = await loadCommentAccounts();
  const found = accounts.find((a) => a.id === targetId);
  if (found) return found;
  if (targetId === 'default') return accounts[0];
  throw new Error(`Không tìm thấy tài khoản Threads Auto-Comment: ${targetId}`);
}

function getCampaignFileForAccount(account) {
  if (!account || account.id === 'default' || account.useSharedCampaign !== false) {
    return COMMENT_CONFIG_FILE;
  }
  const safeId = path.basename(String(account.id || '').trim());
  return path.join(COMMENT_CAMPAIGNS_DIR, `${safeId}.json`);
}

async function ensureDedicatedCampaignFile(account) {
  const targetFile = getCampaignFileForAccount(account);
  if (targetFile === COMMENT_CONFIG_FILE) return targetFile;
  if (!fsSync.existsSync(targetFile)) {
    await fs.mkdir(COMMENT_CAMPAIGNS_DIR, { recursive: true });
    const sharedRaw = await fs.readFile(COMMENT_CONFIG_FILE, 'utf8');
    await fs.writeFile(targetFile, sharedRaw, 'utf8');
  }
  return targetFile;
}

async function createCommentAccount({ label, useSharedCampaign = true } = {}) {
  const cleanLabel = String(label || '').trim();
  if (!cleanLabel) {
    throw new Error('Vui lòng nhập tên hiển thị cho tài khoản mới.');
  }
  const accounts = await loadCommentAccounts();
  const existingIds = new Set(accounts.map((a) => a.id));
  const id = slugifyAccountId(cleanLabel, existingIds);
  const profileDir = path.join(COMMENT_PROFILES_DIR, id);
  await fs.mkdir(profileDir, { recursive: true });
  const record = {
    id,
    label: cleanLabel,
    profileDir,
    useSharedCampaign: useSharedCampaign !== false,
    createdAt: toLocalISOString(new Date())
  };
  accounts.push(record);
  await writeCommentAccounts(accounts);
  if (!record.useSharedCampaign) {
    await ensureDedicatedCampaignFile(record);
  }
  return record;
}

async function updateCommentAccount(id, patch = {}) {
  const targetId = String(id || '').trim();
  const accounts = await loadCommentAccounts();
  const idx = accounts.findIndex((a) => a.id === targetId);
  if (idx === -1) {
    throw new Error(`Không tìm thấy tài khoản: ${targetId}`);
  }
  const acc = { ...accounts[idx] };
  if (typeof patch.label === 'string' && patch.label.trim()) {
    acc.label = patch.label.trim();
  }
  if (typeof patch.useSharedCampaign === 'boolean') {
    acc.useSharedCampaign = patch.useSharedCampaign;
    if (acc.id !== 'default' && !acc.useSharedCampaign) {
      await ensureDedicatedCampaignFile(acc);
    }
  }
  accounts[idx] = acc;
  await writeCommentAccounts(accounts);
  return acc;
}

async function deleteCommentAccount(id, runningAccountId = null) {
  const targetId = String(id || '').trim();
  if (!targetId || targetId === 'default') {
    throw new Error('Không thể xóa tài khoản mặc định (default).');
  }
  if (runningAccountId && runningAccountId === targetId) {
    throw new Error('Tài khoản này đang chạy, vui lòng bấm Dừng trước khi xóa.');
  }
  const accounts = await loadCommentAccounts();
  if (accounts.length <= 1) {
    throw new Error('Không thể xóa tài khoản duy nhất còn lại.');
  }
  const next = accounts.filter((a) => a.id !== targetId);
  if (next.length === accounts.length) {
    throw new Error(`Không tìm thấy tài khoản: ${targetId}`);
  }
  await writeCommentAccounts(next);
  return { ok: true, deletedId: targetId };
}

async function loadCommentConfig(accountId = 'default') {
  const account = await getCommentAccountById(accountId);
  const cfgFile = await ensureDedicatedCampaignFile(account);
  const raw = await fs.readFile(cfgFile, 'utf8');
  const parsed = JSON.parse(raw);
  parsed.keywords = normalizeKeywords(parsed.keywords);
  parsed.commentTemplates = normalizeTemplates(parsed.commentTemplates);
  return applyQualityFilterDefaults(parsed);
}

async function saveCommentConfig(partial, accountId = 'default') {
  const account = await getCommentAccountById(accountId);
  const cfgFile = await ensureDedicatedCampaignFile(account);
  const current = await loadCommentConfig(account.id);
  const updated = { ...current, ...partial };
  if (updated.keywords !== undefined) {
    updated.keywords = normalizeKeywords(updated.keywords);
  }
  if (Array.isArray(updated.commentTemplates)) {
    updated.commentTemplates = normalizeTemplates(updated.commentTemplates);
  }
  applyQualityFilterDefaults(updated);
  await fs.writeFile(cfgFile, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

async function readCommentHistory(accountIdFilter = null) {
  try {
    const raw = await fs.readFile(COMMENT_HISTORY_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) return [];
    const normalized = parsed.map((item) => ({
      ...item,
      accountId: item?.accountId || 'default',
      accountLabel: item?.accountLabel || 'Nick chính (Mặc định)'
    }));
    if (accountIdFilter && accountIdFilter !== 'all') {
      return normalized.filter((item) => item.accountId === accountIdFilter);
    }
    return normalized;
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Loi doc threads-commented.json: ${err.message}`);
  }
}

async function writeCommentHistory(history) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(COMMENT_HISTORY_FILE, JSON.stringify(history, null, 2) + '\n', 'utf8');
}

async function isPostAlreadyCommented(postUrl) {
  const history = await readCommentHistory();
  const normUrl = normalizePostUrl(postUrl);
  const postId = extractPostId(normUrl);
  return history.some(
    (item) =>
      item.status === 'DONE' &&
      (normalizePostUrl(item.postUrl) === normUrl || (postId && item.postId === postId))
  );
}

async function readDailyLimitForAccount(account, sharedCfgCache = null) {
  const cfgFile = await ensureDedicatedCampaignFile(account);
  let parsed = null;
  if (cfgFile === COMMENT_CONFIG_FILE && sharedCfgCache) {
    parsed = sharedCfgCache;
  } else {
    try {
      parsed = JSON.parse(await fs.readFile(cfgFile, 'utf8'));
    } catch (_) {
      parsed = null;
    }
  }
  const rawLimit = Number(parsed?.maxCommentsPerDay);
  return Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : 0;
}

async function getCommentAccountsWithStats() {
  const [accounts, history] = await Promise.all([loadCommentAccounts(), readCommentHistory()]);
  const today = getVnDateString();
  const countsByAcc = new Map();
  for (const item of history) {
    if (item && item.status === 'DONE' && typeof item.commentedAt === 'string' && item.commentedAt.startsWith(today)) {
      const accId = item.accountId || 'default';
      countsByAcc.set(accId, (countsByAcc.get(accId) || 0) + 1);
    }
  }
  let sharedCfg = null;
  try {
    sharedCfg = JSON.parse(await fs.readFile(COMMENT_CONFIG_FILE, 'utf8'));
  } catch (_) {
    sharedCfg = null;
  }
  return Promise.all(
    accounts.map(async (acc) => {
      const todayCount = countsByAcc.get(acc.id) || 0;
      const dailyLimit = await readDailyLimitForAccount(acc, sharedCfg);
      return {
        ...acc,
        todayCount,
        dailyLimit
      };
    })
  );
}

async function countTodayComments(accountId = null) {
  const history = await readCommentHistory();
  const today = getVnDateString();
  return history.filter(
    (item) =>
      item.status === 'DONE' &&
      typeof item.commentedAt === 'string' &&
      item.commentedAt.startsWith(today) &&
      (!accountId || (item.accountId || 'default') === accountId)
  ).length;
}

async function recordCommentEntry(entry) {
  const history = await readCommentHistory();
  const normUrl = normalizePostUrl(entry.postUrl);
  const postId = extractPostId(normUrl);
  const record = {
    id: `${postId}_${Date.now()}`,
    accountId: entry.accountId || 'default',
    accountLabel: entry.accountLabel || 'Nick chính (Mặc định)',
    postUrl: normUrl,
    postId,
    authorUsername: entry.authorUsername || '',
    postSnippet: String(entry.postSnippet || '').slice(0, 120),
    keywordUsed: entry.keywordUsed || 'FEED',
    commentText: entry.commentText || '',
    status: entry.status || 'DONE',
    errorMessage: entry.errorMessage ? String(entry.errorMessage) : '',
    commentedAt: toLocalISOString(new Date())
  };
  history.unshift(record);
  await writeCommentHistory(history.slice(0, 1000));
  return record;
}

async function clearCommentHistory() {
  await writeCommentHistory([]);
  return [];
}

module.exports = {
  COMMENT_CONFIG_FILE,
  COMMENT_HISTORY_FILE,
  COMMENT_MEDIA_DIR,
  COMMENT_ACCOUNTS_FILE,
  COMMENT_CAMPAIGNS_DIR,
  COMMENT_PROFILES_DIR,
  THREADS_DEFAULT_PROFILE_DIR,
  resolveSpinText,
  normalizeTemplates,
  normalizeKeywords,
  saveCommentMediaBase64,
  normalizePostUrl,
  extractPostId,
  loadCommentAccounts,
  getCommentAccountsWithStats,
  getCommentAccountById,
  createCommentAccount,
  updateCommentAccount,
  deleteCommentAccount,
  loadCommentConfig,
  saveCommentConfig,
  readCommentHistory,
  isPostAlreadyCommented,
  countTodayComments,
  recordCommentEntry,
  clearCommentHistory
};
