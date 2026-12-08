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

const IG_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'instagram-campaign.json');
const IG_QUEUE_FILE = path.join(DATA_DIR, 'instagram-queue.json');
const DEFAULT_MEDIA_DIR = path.join(ROOT_DIR, 'input_videos');
const MEDIA_EXTS = new Set(['.mp4', '.mov', '.jpg', '.jpeg', '.png', '.webp']);

function randomInt(min, max) {
  const low = Math.ceil(min);
  const high = Math.floor(max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

function resolveIgMediaDir(rawDir) {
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
    throw new Error(`Thư mục nguồn media Instagram không tồn tại: ${baseResolved}`);
  }
  if (!fsSync.statSync(resolved).isDirectory()) {
    throw new Error(`Đường dẫn nguồn media Instagram không phải là thư mục: ${resolved}`);
  }
  return resolved;
}

async function loadInstagramConfig() {
  const raw = await fs.readFile(IG_CONFIG_FILE, 'utf8');
  return JSON.parse(raw);
}

async function saveInstagramConfig(partial) {
  const current = await loadInstagramConfig();
  const updated = { ...current, ...partial };
  await fs.writeFile(IG_CONFIG_FILE, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

async function readInstagramQueue() {
  try {
    const raw = await fs.readFile(IG_QUEUE_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Loi doc instagram-queue.json: ${err.message}`);
  }
}

async function writeInstagramQueue(queue) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(IG_QUEUE_FILE, JSON.stringify(queue, null, 2) + '\n', 'utf8');
}

async function buildOrSyncInstagramQueue(options = {}) {
  const cfg = await loadInstagramConfig();
  const existingQueue = await readInstagramQueue();

  const rawDir =
    options && typeof options.mediaInputDir === 'string'
      ? options.mediaInputDir
      : cfg.mediaInputDir;
  const targetDir = resolveIgMediaDir(rawDir);

  if (targetDir === DEFAULT_MEDIA_DIR) {
    await fs.mkdir(DEFAULT_MEDIA_DIR, { recursive: true });
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  const mediaFiles = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((name) => MEDIA_EXTS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const presentSet = new Set(mediaFiles);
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
  const updatedQueue = [...keptQueue];
  let addedCount = 0;

  for (const fileName of mediaFiles) {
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

  await writeInstagramQueue(updatedQueue);
  return {
    queue: updatedQueue,
    addedCount,
    removedCount,
    totalCount: updatedQueue.length,
    mediaInputDir: targetDir
  };
}

async function getPendingInstagramJobs() {
  const queue = await readInstagramQueue();
  return queue.filter((j) => j.status === 'PENDING');
}

async function updateInstagramJobStatus(jobId, status, metadata = {}) {
  const queue = await readInstagramQueue();
  const idx = queue.findIndex((j) => j.id === jobId);
  if (idx === -1) throw new Error(`Khong tim thay Instagram job: ${jobId}`);
  queue[idx] = {
    ...queue[idx],
    ...metadata,
    status,
    updatedAt: toLocalISOString(new Date())
  };
  await writeInstagramQueue(queue);
  return queue[idx];
}

async function updateInstagramJobsBulk(updates = []) {
  const queue = await readInstagramQueue();
  const map = new Map(updates.map((u) => [u.id, u]));
  const nowIso = toLocalISOString(new Date());

  const next = queue.map((job) => {
    const patch = map.get(job.id);
    if (!patch) return job;
    return {
      ...job,
      caption: typeof patch.caption === 'string' ? patch.caption : job.caption,
      scheduledAt:
        typeof patch.scheduledAt === 'string' && patch.scheduledAt.trim()
          ? patch.scheduledAt.trim()
          : job.scheduledAt,
      updatedAt: nowIso
    };
  });

  await writeInstagramQueue(next);
  return next;
}

async function reschedulePendingInstagramJobs(customStartTime) {
  const cfg = await loadInstagramConfig();
  const queue = await readInstagramQueue();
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

  await writeInstagramQueue(next);
  return { queue: next, rescheduledCount, startTime: toLocalISOString(new Date(cursorMs)) };
}

async function resetFailedInstagramToPending() {
  const cfg = await loadInstagramConfig();
  const queue = await readInstagramQueue();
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

  await writeInstagramQueue(next);
  return { queue: next, resetCount };
}

module.exports = {
  IG_CONFIG_FILE,
  IG_QUEUE_FILE,
  resolveIgMediaDir,
  loadInstagramConfig,
  saveInstagramConfig,
  readInstagramQueue,
  buildOrSyncInstagramQueue,
  getPendingInstagramJobs,
  updateInstagramJobStatus,
  updateInstagramJobsBulk,
  reschedulePendingInstagramJobs,
  resetFailedInstagramToPending
};
