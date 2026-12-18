const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const { ROOT_DIR, DATA_DIR, toLocalISOString } = require('./queueManager');

const COMMENT_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'threads-comment-campaign.json');
const COMMENT_HISTORY_FILE = path.join(DATA_DIR, 'threads-commented.json');
const COMMENT_MEDIA_DIR = path.join(DATA_DIR, 'threads-comment-media');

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

async function loadCommentConfig() {
  const raw = await fs.readFile(COMMENT_CONFIG_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  parsed.commentTemplates = normalizeTemplates(parsed.commentTemplates);
  return applyQualityFilterDefaults(parsed);
}

async function saveCommentConfig(partial) {
  const current = await loadCommentConfig();
  const updated = { ...current, ...partial };
  if (Array.isArray(updated.keywords)) {
    updated.keywords = updated.keywords.map((k) => String(k).trim()).filter(Boolean);
  }
  if (Array.isArray(updated.commentTemplates)) {
    updated.commentTemplates = normalizeTemplates(updated.commentTemplates);
  }
  applyQualityFilterDefaults(updated);
  await fs.writeFile(COMMENT_CONFIG_FILE, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

async function readCommentHistory() {
  try {
    const raw = await fs.readFile(COMMENT_HISTORY_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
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

async function countTodayComments() {
  const history = await readCommentHistory();
  const today = getVnDateString();
  return history.filter(
    (item) => item.status === 'DONE' && typeof item.commentedAt === 'string' && item.commentedAt.startsWith(today)
  ).length;
}

async function recordCommentEntry(entry) {
  const history = await readCommentHistory();
  const normUrl = normalizePostUrl(entry.postUrl);
  const postId = extractPostId(normUrl);
  const record = {
    id: `${postId}_${Date.now()}`,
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
  resolveSpinText,
  normalizeTemplates,
  saveCommentMediaBase64,
  normalizePostUrl,
  extractPostId,
  loadCommentConfig,
  saveCommentConfig,
  readCommentHistory,
  isPostAlreadyCommented,
  countTodayComments,
  recordCommentEntry,
  clearCommentHistory
};
