const fs = require('fs/promises');
const fsSync = require('fs');
const os = require('os');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const INPUT_VIDEOS_DIR = path.join(ROOT_DIR, 'input_videos');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const QUEUE_FILE = path.join(DATA_DIR, 'queue.json');
const CAMPAIGN_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'campaign.json');

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.avi']);

/**
 * Resolve videoInputDir (supports quotes, ~/..., relative/absolute paths, and macOS NFC/NFD Unicode).
 * Falls back to ./input_videos when empty. Validates that the directory exists.
 */
function resolveVideoInputDir(rawDir) {
  let trimmed = typeof rawDir === 'string' ? rawDir.trim() : '';
  // Strip surrounding single or double quotes if copied from Terminal/Finder
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }

  if (!trimmed) {
    return INPUT_VIDEOS_DIR;
  }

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
    throw new Error(`Thư mục nguồn video không tồn tại: ${baseResolved}`);
  }
  const stat = fsSync.statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error(`Đường dẫn nguồn video không phải là thư mục: ${resolved}`);
  }

  return resolved;
}
function toLocalISOString(date) {
  const tzOffsetMinutes = -date.getTimezoneOffset();
  const sign = tzOffsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(tzOffsetMinutes);
  const offsetHours = String(Math.floor(absOffset / 60)).padStart(2, '0');
  const offsetMins = String(absOffset % 60).padStart(2, '0');

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');

  return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offsetHours}:${offsetMins}`;
}

/**
 * Return a random integer in [min, max] inclusive.
 */
function randomInt(min, max) {
  const low = Math.ceil(min);
  const high = Math.floor(max);
  return Math.floor(Math.random() * (high - low + 1)) + low;
}

/**
 * Load campaign configuration from config/campaign.json.
 */
async function loadCampaignConfig() {
  const raw = await fs.readFile(CAMPAIGN_CONFIG_FILE, 'utf8');
  return JSON.parse(raw);
}

/**
 * Save campaign configuration to config/campaign.json.
 */
async function saveCampaignConfig(partialConfig) {
  const current = await loadCampaignConfig();
  const updated = { ...current, ...partialConfig };
  await fs.writeFile(CAMPAIGN_CONFIG_FILE, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

/**
 * Read existing queue array from data/queue.json.
 * Returns [] if the file does not exist yet.
 */
async function readQueue() {
  try {
    const raw = await fs.readFile(QUEUE_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) {
      return [];
    }
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) {
      throw new Error('data/queue.json phai la mot mang JSON');
    }
    return parsed;
  } catch (err) {
    if (err.code === 'ENOENT') {
      return [];
    }
    throw new Error(`Loi doc file queue (${QUEUE_FILE}): ${err.message}`);
  }
}

/**
 * Write queue array to data/queue.json.
 */
async function writeQueue(queue) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(QUEUE_FILE, JSON.stringify(queue, null, 2) + '\n', 'utf8');
}

/**
 * Scan input_videos/ and build or sync data/queue.json.
 * Preserves existing jobs (idempotency) and schedules new videos sequentially.
 */
async function buildOrSyncQueue(options = {}) {
  const campaign = await loadCampaignConfig();
  const existingQueue = await readQueue();

  const rawInputDir =
    options && typeof options.videoInputDir === 'string'
      ? options.videoInputDir
      : campaign.videoInputDir;
  const targetInputDir = resolveVideoInputDir(rawInputDir);

  if (targetInputDir === INPUT_VIDEOS_DIR) {
    await fs.mkdir(INPUT_VIDEOS_DIR, { recursive: true });
  }
  const entries = await fs.readdir(targetInputDir, { withFileTypes: true });

  const videoFiles = entries
    .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .filter((name) => VIDEO_EXTENSIONS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const visibleEntries = entries
    .filter((entry) => !entry.name.startsWith('.'))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .slice(0, 8);

  const presentSet = new Set(videoFiles);
  const keptQueue = options.force ? [] : existingQueue.filter((job) => presentSet.has(job.fileName));
  const removedCount = existingQueue.length - keptQueue.length;

  const existingByFileName = new Map(keptQueue.map((job) => [job.fileName, job]));

  const minInterval = Number.isFinite(campaign.intervalMinutesMin) ? campaign.intervalMinutesMin : 60;
  const maxInterval = Number.isFinite(campaign.intervalMinutesMax) ? campaign.intervalMinutesMax : 120;
  const maxJitter = Number.isFinite(campaign.jitterMinutesMax) ? campaign.jitterMinutesMax : 8;

  const startMs = new Date(campaign.startTime).getTime();
  if (Number.isNaN(startMs)) {
    throw new Error(`Gia tri startTime khong hop le trong campaign.json: ${campaign.startTime}`);
  }

  // Determine the base timestamp for the next new job
  let cursorMs = startMs;
  let isFirstInQueue = keptQueue.length === 0;

  if (!isFirstInQueue) {
    const latestScheduledMs = keptQueue.reduce((maxMs, job) => {
      const ts = new Date(job.scheduledAt).getTime();
      return !Number.isNaN(ts) && ts > maxMs ? ts : maxMs;
    }, startMs);
    cursorMs = latestScheduledMs;
  }

  const nowIso = toLocalISOString(new Date());
  const fixedProducts = Array.isArray(campaign.fixedProducts) ? [...campaign.fixedProducts] : [];
  const defaultCaption = typeof campaign.defaultCaption === 'string' ? campaign.defaultCaption : '';

  const updatedQueue = [...keptQueue];
  let addedCount = 0;

  for (const fileName of videoFiles) {
    // Idempotency: never overwrite or duplicate existing jobs (especially DONE/PENDING/FAILED)
    if (existingByFileName.has(fileName) && !options.force) {
      continue;
    }

    if (isFirstInQueue) {
      isFirstInQueue = false;
    } else {
      const stepMinutes = randomInt(minInterval, maxInterval);
      cursorMs += stepMinutes * 60 * 1000;
    }

    const jitterMinutes = maxJitter > 0 ? randomInt(-maxJitter, maxJitter) : 0;
    const scheduledDate = new Date(cursorMs + jitterMinutes * 60 * 1000);

    const parsedPath = path.parse(fileName);
    const txtCandidate = `${parsedPath.name}.txt`;
    const txtPath = path.join(targetInputDir, txtCandidate);
    let caption = defaultCaption;
    let txtFileName = null;

    try {
      const txtContent = await fs.readFile(txtPath, 'utf8');
      txtFileName = txtCandidate;
      if (txtContent.trim().length > 0) {
        caption = txtContent.trim();
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        throw new Error(`Loi doc file caption ${txtPath}: ${err.message}`);
      }
    }

    const jobId = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
    const newJob = {
      id: jobId,
      fileName,
      filePath: path.join(targetInputDir, fileName),
      txtFileName,
      caption,
      fixedProducts,
      scheduledAt: toLocalISOString(scheduledDate),
      status: 'PENDING',
      createdAt: nowIso,
      updatedAt: nowIso,
      error: null,
      screenshotPath: null,
      archivedAt: null
    };

    updatedQueue.push(newJob);
    existingByFileName.set(fileName, newJob);
    addedCount += 1;
  }

  await writeQueue(updatedQueue);
  return {
    queue: updatedQueue,
    addedCount,
    removedCount,
    totalCount: updatedQueue.length,
    videoInputDir: targetInputDir,
    emptyHint:
      videoFiles.length === 0
        ? visibleEntries.length > 0
          ? `Không thấy file video (.mp4/.mov/.m4v/.avi). Các mục hiện có: ${visibleEntries.join(', ')}`
          : 'Thư mục đang trống.'
        : null
  };
}

/**
 * Return all jobs with status === 'PENDING'.
 */
async function getPendingJobs() {
  const queue = await readQueue();
  return queue.filter((job) => job.status === 'PENDING');
}

/**
 * Update a job's status and metadata in data/queue.json.
 */
async function updateJobStatus(jobId, status, metadata = {}) {
  const queue = await readQueue();
  const index = queue.findIndex((job) => job.id === jobId);
  if (index === -1) {
    throw new Error(`Khong tim thay job voi id: ${jobId}`);
  }

  queue[index] = {
    ...queue[index],
    ...metadata,
    status,
    updatedAt: toLocalISOString(new Date())
  };

  await writeQueue(queue);
  return queue[index];
}

/**
 * Bulk update editable fields (caption, fixedProducts, scheduledAt) of jobs from Web UI.
 * Never overwrites DONE status or removes existing jobs.
 */
async function updateJobsBulk(updates = []) {
  const queue = await readQueue();
  const updateMap = new Map(updates.map((u) => [u.id, u]));
  const nowIso = toLocalISOString(new Date());

  const nextQueue = queue.map((job) => {
    const patch = updateMap.get(job.id);
    if (!patch) return job;

    return {
      ...job,
      caption: typeof patch.caption === 'string' ? patch.caption : job.caption,
      fixedProducts: Array.isArray(patch.fixedProducts) ? [...patch.fixedProducts] : job.fixedProducts,
      scheduledAt: typeof patch.scheduledAt === 'string' && patch.scheduledAt.trim()
        ? patch.scheduledAt.trim()
        : job.scheduledAt,
      updatedAt: nowIso
    };
  });

  await writeQueue(nextQueue);
  return nextQueue;
}

/**
 * Return minimum valid start timestamp: (now + 30 minutes) rounded up to nearest 5-minute multiple.
 */
function getMinValidStartTimeMs(nowMs = Date.now()) {
  const targetMs = nowMs + 30 * 60 * 1000;
  const fiveMinMs = 5 * 60 * 1000;
  return Math.ceil(targetMs / fiveMinMs) * fiveMinMs;
}

/**
 * Reschedule all non-DONE jobs in data/queue.json starting from customStartTime
 * (automatically bumped to at least now + 30m rounded to 5m if in the past).
 */
async function reschedulePendingJobs(customStartOrOpts) {
  const campaign = await loadCampaignConfig();
  const queue = await readQueue();
  const opts = customStartOrOpts && typeof customStartOrOpts === 'object'
    ? customStartOrOpts
    : { startTime: customStartOrOpts };

  const minStartMs = getMinValidStartTimeMs();
  const requestedMs = opts.startTime ? new Date(opts.startTime).getTime() : NaN;
  const startMs = !Number.isNaN(requestedMs) && requestedMs >= minStartMs ? requestedMs : minStartMs;

  const reqMin = Number(opts.intervalMinutesMin);
  const reqMax = Number(opts.intervalMinutesMax);
  const reqJitter = Number(opts.jitterMinutesMax);
  const minInterval = Number.isFinite(reqMin) && reqMin > 0 ? reqMin : (Number.isFinite(campaign.intervalMinutesMin) ? campaign.intervalMinutesMin : 60);
  const maxIntervalRaw = Number.isFinite(reqMax) && reqMax > 0 ? reqMax : (Number.isFinite(campaign.intervalMinutesMax) ? campaign.intervalMinutesMax : 120);
  const maxInterval = Math.max(minInterval, maxIntervalRaw);
  const maxJitter = Number.isFinite(reqJitter) && reqJitter >= 0 ? reqJitter : (Number.isFinite(campaign.jitterMinutesMax) ? campaign.jitterMinutesMax : 8);

  const fiveMinMs = 5 * 60 * 1000;
  let cursorMs = startMs;
  let isFirst = true;
  let rescheduledCount = 0;
  const nowIso = toLocalISOString(new Date());

  const nextQueue = queue.map((job) => {
    if (String(job.status || '').toUpperCase() !== 'PENDING') {
      return job;
    }

    if (isFirst) {
      isFirst = false;
    } else {
      const stepMinutes = randomInt(minInterval, maxInterval);
      cursorMs += stepMinutes * 60 * 1000;
    }

    const jitterMinutes = maxJitter > 0 ? randomInt(-maxJitter, maxJitter) : 0;
    let scheduledMs = cursorMs + jitterMinutes * 60 * 1000;
    scheduledMs = Math.ceil(scheduledMs / fiveMinMs) * fiveMinMs;
    if (scheduledMs < minStartMs) {
      scheduledMs = minStartMs;
    }

    rescheduledCount += 1;
    return {
      ...job,
      scheduledAt: toLocalISOString(new Date(scheduledMs)),
      updatedAt: nowIso
    };
  });

  await writeQueue(nextQueue);
  return {
    queue: nextQueue,
    rescheduledCount,
    startTime: toLocalISOString(new Date(startMs))
  };
}

/**
 * Reset all FAILED jobs back to PENDING (preserving all DONE jobs).
 * If a FAILED job's scheduledAt is in the past (< now + 30m), assign a new future slot
 * after the latest scheduled job in the queue.
 */
async function resetFailedToPending() {
  const campaign = await loadCampaignConfig();
  const queue = await readQueue();

  const minInterval = Number.isFinite(campaign.intervalMinutesMin) ? campaign.intervalMinutesMin : 60;
  const maxInterval = Number.isFinite(campaign.intervalMinutesMax) ? campaign.intervalMinutesMax : 120;
  const maxJitter = Number.isFinite(campaign.jitterMinutesMax) ? campaign.jitterMinutesMax : 8;
  const fiveMinMs = 5 * 60 * 1000;
  const minValidMs = getMinValidStartTimeMs();

  let latestMs = queue.reduce((maxMs, job) => {
    const ts = new Date(job.scheduledAt).getTime();
    return !Number.isNaN(ts) && ts > maxMs ? ts : maxMs;
  }, minValidMs);

  if (latestMs < minValidMs) {
    latestMs = minValidMs;
  }

  let resetCount = 0;
  const nowIso = toLocalISOString(new Date());

  const nextQueue = queue.map((job) => {
    if (job.status !== 'FAILED' && job.status !== 'RUNNING') {
      return job;
    }

    resetCount += 1;
    const jobMs = new Date(job.scheduledAt).getTime();
    let nextScheduledAt = job.scheduledAt;

    if (Number.isNaN(jobMs) || jobMs < minValidMs) {
      const stepMinutes = randomInt(minInterval, maxInterval);
      const jitterMinutes = maxJitter > 0 ? randomInt(-maxJitter, maxJitter) : 0;
      latestMs += stepMinutes * 60 * 1000;
      let candidateMs = latestMs + jitterMinutes * 60 * 1000;
      candidateMs = Math.ceil(candidateMs / fiveMinMs) * fiveMinMs;
      if (candidateMs < minValidMs) candidateMs = minValidMs;
      nextScheduledAt = toLocalISOString(new Date(candidateMs));
    }

    return {
      ...job,
      status: 'PENDING',
      error: null,
      errorMessage: null,
      failedAt: null,
      screenshotPath: null,
      scheduledAt: nextScheduledAt,
      updatedAt: nowIso
    };
  });

  await writeQueue(nextQueue);
  return { queue: nextQueue, resetCount };
}

module.exports = {
  ROOT_DIR,
  INPUT_VIDEOS_DIR,
  DATA_DIR,
  QUEUE_FILE,
  CAMPAIGN_CONFIG_FILE,
  loadCampaignConfig,
  saveCampaignConfig,
  readQueue,
  resolveVideoInputDir,
  buildOrSyncQueue,
  getPendingJobs,
  updateJobStatus,
  updateJobsBulk,
  getMinValidStartTimeMs,
  reschedulePendingJobs,
  resetFailedToPending,
  toLocalISOString
};
