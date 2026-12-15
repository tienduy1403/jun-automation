const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');
const {
  ROOT_DIR,
  DATA_DIR,
  toLocalISOString,
  getMinValidStartTimeMs
} = require('./queueManager');

const FB_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'facebook-campaign.json');
const FB_QUEUE_FILE = path.join(DATA_DIR, 'facebook-queue.json');
const DEFAULT_MEDIA_DIR = path.join(ROOT_DIR, 'input_videos');
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.avi']);

function randomInt(min, max) {
  const low = Math.ceil(min);
  const high = Math.floor(max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function resolveFbMediaDir(rawDir) {
  let trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (!trimmed) return DEFAULT_MEDIA_DIR;

  const expanded =
    trimmed === '~'
      ? os.homedir()
      : trimmed.startsWith('~/')
      ? path.join(os.homedir(), trimmed.slice(2))
      : trimmed;

  const baseResolved = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(ROOT_DIR, expanded);

  const candidates = [baseResolved, baseResolved.normalize('NFC'), baseResolved.normalize('NFD')];
  const resolved = candidates.find((p) => fsSync.existsSync(p));
  if (!resolved) {
    throw new Error(`Thư mục nguồn video Facebook không tồn tại: ${baseResolved}`);
  }
  if (!fsSync.statSync(resolved).isDirectory()) {
    throw new Error(`Đường dẫn nguồn video Facebook không phải là thư mục: ${resolved}`);
  }
  return resolved;
}

async function loadFacebookConfig() {
  const raw = await fs.readFile(FB_CONFIG_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  return { shareToStory: true, ...parsed };
}

async function saveFacebookConfig(partial) {
  const current = await loadFacebookConfig();
  const updated = { ...current, ...partial };
  await fs.writeFile(FB_CONFIG_FILE, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

async function readFacebookQueue() {
  try {
    const raw = await fs.readFile(FB_QUEUE_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Loi doc facebook-queue.json: ${err.message}`);
  }
}

async function writeFacebookQueue(queue) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(FB_QUEUE_FILE, JSON.stringify(queue, null, 2) + '\n', 'utf8');
}

async function buildOrSyncFacebookQueue(options = {}) {
  const cfg = await loadFacebookConfig();
  const existingQueue = await readFacebookQueue();

  const rawDir =
    options && typeof options.mediaInputDir === 'string'
      ? options.mediaInputDir
      : cfg.mediaInputDir;
  const targetDir = resolveFbMediaDir(rawDir);

  if (targetDir === DEFAULT_MEDIA_DIR) {
    await fs.mkdir(DEFAULT_MEDIA_DIR, { recursive: true });
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  const videoFiles = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((name) => VIDEO_EXTS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const presentSet = new Set(videoFiles);
  const keptQueue = options.force ? [] : existingQueue.filter((j) => presentSet.has(j.fileName));
  const removedCount = existingQueue.length - keptQueue.length;

  const existingByFileName = new Map(keptQueue.map((j) => [j.fileName, j]));
  const minInterval = Number.isFinite(cfg.intervalMinutesMin) ? cfg.intervalMinutesMin : 60;
  const maxInterval = Number.isFinite(cfg.intervalMinutesMax) ? cfg.intervalMinutesMax : 120;
  const maxJitter = Number.isFinite(cfg.jitterMinutes) ? cfg.jitterMinutes : 10;
  const fiveMinMs = 5 * 60 * 1000;
  const minValidMs = getMinValidStartTimeMs();

  const cfgStartMs = new Date(cfg.startTime).getTime();
  let cursorMs = !Number.isNaN(cfgStartMs) && cfgStartMs >= minValidMs ? cfgStartMs : minValidMs;
  let isFirst = keptQueue.length === 0;

  if (!isFirst) {
    const maxExisting = keptQueue.reduce((maxMs, j) => {
      const ts = new Date(j.scheduledAt).getTime();
      return !Number.isNaN(ts) && ts > maxMs ? ts : maxMs;
    }, cursorMs);
    cursorMs = Math.max(maxExisting, minValidMs);
  }

  const nowIso = toLocalISOString(new Date());
  const defaultCaption = typeof cfg.defaultCaption === 'string' ? cfg.defaultCaption : '';
  const defaultAffiliateUrl = typeof cfg.defaultAffiliateUrl === 'string' ? cfg.defaultAffiliateUrl.trim() : '';
  const defaultAffiliateTitle = typeof cfg.defaultAffiliateTitle === 'string' ? cfg.defaultAffiliateTitle.trim() : '';
  const updatedQueue = [...keptQueue];
  let addedCount = 0;

  for (const fileName of videoFiles) {
    if (existingByFileName.has(fileName) && !options.force) continue;

    if (isFirst) {
      isFirst = false;
    } else {
      cursorMs += randomInt(minInterval, maxInterval) * 60 * 1000;
    }

    const jitter = maxJitter > 0 ? randomInt(-maxJitter, maxJitter) : 0;
    let scheduledMs = Math.ceil((cursorMs + jitter * 60 * 1000) / fiveMinMs) * fiveMinMs;
    if (scheduledMs < minValidMs) scheduledMs = minValidMs;

    const txtCandidate = `${path.parse(fileName).name}.txt`;
    let caption = defaultCaption;
    try {
      const txt = await fs.readFile(path.join(targetDir, txtCandidate), 'utf8');
      if (txt.trim()) caption = txt.trim();
    } catch {}

    const job = {
      id: fileName.replace(/[^a-zA-Z0-9._-]/g, '_'),
      fileName,
      filePath: path.join(targetDir, fileName),
      caption,
      affiliateUrl: defaultAffiliateUrl,
      affiliateTitle: defaultAffiliateTitle,
      scheduledAt: toLocalISOString(new Date(scheduledMs)),
      status: 'PENDING',
      createdAt: nowIso,
      updatedAt: nowIso,
      error: null,
      screenshotPath: null
    };

    updatedQueue.push(job);
    existingByFileName.set(fileName, job);
    addedCount += 1;
  }

  await writeFacebookQueue(updatedQueue);
  return {
    queue: updatedQueue,
    addedCount,
    removedCount,
    totalCount: updatedQueue.length,
    mediaInputDir: targetDir
  };
}

async function getPendingFacebookJobs() {
  const queue = await readFacebookQueue();
  return queue.filter((j) => j.status === 'PENDING');
}

async function updateFacebookJobStatus(jobId, status, metadata = {}) {
  const queue = await readFacebookQueue();
  const idx = queue.findIndex((j) => j.id === jobId);
  if (idx === -1) throw new Error(`Khong tim thay Facebook job: ${jobId}`);
  queue[idx] = {
    ...queue[idx],
    ...metadata,
    status,
    updatedAt: toLocalISOString(new Date())
  };
  await writeFacebookQueue(queue);
  return queue[idx];
}

async function updateFacebookJobsBulk(updates = []) {
  const queue = await readFacebookQueue();
  const map = new Map(updates.map((u) => [u.id, u]));
  const nowIso = toLocalISOString(new Date());

  const next = queue.map((job) => {
    const patch = map.get(job.id);
    if (!patch) return job;
    return {
      ...job,
      caption: typeof patch.caption === 'string' ? patch.caption : job.caption,
      affiliateUrl: typeof patch.affiliateUrl === 'string' ? patch.affiliateUrl.trim() : (job.affiliateUrl || ''),
      affiliateTitle: typeof patch.affiliateTitle === 'string' ? patch.affiliateTitle.trim() : (job.affiliateTitle || ''),
      scheduledAt:
        typeof patch.scheduledAt === 'string' && patch.scheduledAt.trim()
          ? patch.scheduledAt.trim()
          : job.scheduledAt,
      updatedAt: nowIso
    };
  });

  await writeFacebookQueue(next);
  return next;
}

async function reschedulePendingFacebookJobs(customStartTime) {
  const cfg = await loadFacebookConfig();
  const queue = await readFacebookQueue();
  const minValidMs = getMinValidStartTimeMs();
  const reqMs = customStartTime ? new Date(customStartTime).getTime() : NaN;
  let cursorMs = !Number.isNaN(reqMs) && reqMs >= minValidMs ? reqMs : minValidMs;

  const minInterval = Number.isFinite(cfg.intervalMinutesMin) ? cfg.intervalMinutesMin : 60;
  const maxInterval = Number.isFinite(cfg.intervalMinutesMax) ? cfg.intervalMinutesMax : 120;
  const maxJitter = Number.isFinite(cfg.jitterMinutes) ? cfg.jitterMinutes : 10;
  const fiveMinMs = 5 * 60 * 1000;
  let isFirst = true;
  let rescheduledCount = 0;
  const nowIso = toLocalISOString(new Date());

  const next = queue.map((job) => {
    if (job.status === 'DONE') return job;
    if (isFirst) {
      isFirst = false;
    } else {
      cursorMs += randomInt(minInterval, maxInterval) * 60 * 1000;
    }
    const jitter = maxJitter > 0 ? randomInt(-maxJitter, maxJitter) : 0;
    let ms = Math.ceil((cursorMs + jitter * 60 * 1000) / fiveMinMs) * fiveMinMs;
    if (ms < minValidMs) ms = minValidMs;
    rescheduledCount += 1;
    return {
      ...job,
      scheduledAt: toLocalISOString(new Date(ms)),
      updatedAt: nowIso
    };
  });

  await writeFacebookQueue(next);
  return { queue: next, rescheduledCount, startTime: toLocalISOString(new Date(cursorMs)) };
}

async function resetFailedFacebookToPending() {
  const cfg = await loadFacebookConfig();
  const queue = await readFacebookQueue();
  const minValidMs = getMinValidStartTimeMs();
  const fiveMinMs = 5 * 60 * 1000;
  const minInterval = Number.isFinite(cfg.intervalMinutesMin) ? cfg.intervalMinutesMin : 60;
  const maxInterval = Number.isFinite(cfg.intervalMinutesMax) ? cfg.intervalMinutesMax : 120;

  let latestMs = queue.reduce((maxMs, j) => {
    const ts = new Date(j.scheduledAt).getTime();
    return !Number.isNaN(ts) && ts > maxMs ? ts : maxMs;
  }, minValidMs);
  if (latestMs < minValidMs) latestMs = minValidMs;

  let resetCount = 0;
  const nowIso = toLocalISOString(new Date());

  const next = queue.map((job) => {
    if (job.status !== 'FAILED') return job;
    resetCount += 1;
    const jobMs = new Date(job.scheduledAt).getTime();
    let nextScheduledAt = job.scheduledAt;
    if (Number.isNaN(jobMs) || jobMs < minValidMs) {
      latestMs += randomInt(minInterval, maxInterval) * 60 * 1000;
      const ms = Math.ceil(latestMs / fiveMinMs) * fiveMinMs;
      nextScheduledAt = toLocalISOString(new Date(ms));
    }
    return {
      ...job,
      status: 'PENDING',
      error: null,
      screenshotPath: null,
      scheduledAt: nextScheduledAt,
      updatedAt: nowIso
    };
  });

  await writeFacebookQueue(next);
  return { queue: next, resetCount };
}

async function bulkUpdateFacebookAffiliate(affiliateUrl, affiliateTitle) {
  const queue = await readFacebookQueue();
  const url = String(affiliateUrl || '').trim();
  const title = String(affiliateTitle || '').trim();
  const nowIso = toLocalISOString(new Date());
  let updatedCount = 0;

  const next = queue.map((job) => {
    if (job.status !== 'PENDING') return job;
    updatedCount += 1;
    return {
      ...job,
      affiliateUrl: url,
      affiliateTitle: title,
      updatedAt: nowIso
    };
  });

  await writeFacebookQueue(next);
  return { queue: next, updatedCount, affiliateUrl: url, affiliateTitle: title };
}

module.exports = {
  FB_CONFIG_FILE,
  FB_QUEUE_FILE,
  resolveFbMediaDir,
  loadFacebookConfig,
  saveFacebookConfig,
  readFacebookQueue,
  buildOrSyncFacebookQueue,
  getPendingFacebookJobs,
  updateFacebookJobStatus,
  updateFacebookJobsBulk,
  reschedulePendingFacebookJobs,
  resetFailedFacebookToPending,
  bulkUpdateFacebookAffiliate
};
