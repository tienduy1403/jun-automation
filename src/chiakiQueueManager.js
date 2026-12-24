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

const CHIAKI_CONFIG_FILE = path.join(ROOT_DIR, 'config', 'chiaki-campaign.json');
const CHIAKI_QUEUE_FILE = path.join(DATA_DIR, 'chiaki-queue.json');
const DEFAULT_MEDIA_DIR = path.join(ROOT_DIR, 'input_videos');
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.m4v', '.avi']);

function resolveChiakiMediaDir(rawDir) {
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
    throw new Error(`Thư mục nguồn video Chiaki không tồn tại: ${baseResolved}`);
  }
  if (!fsSync.statSync(resolved).isDirectory()) {
    throw new Error(`Đường dẫn nguồn video Chiaki không phải là thư mục: ${resolved}`);
  }
  return resolved;
}

async function loadChiakiConfig() {
  try {
    const raw = await fs.readFile(CHIAKI_CONFIG_FILE, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return {
        videoDir: '',
        productKeyword: '',
        defaultTitle: '',
        defaultDescription: '',
        intervalMinutes: 15,
        autoMinimizeWindow: true
      };
    }
    throw err;
  }
}

async function saveChiakiConfig(partial) {
  const current = await loadChiakiConfig();
  const updated = { ...current, ...partial };
  await fs.mkdir(path.dirname(CHIAKI_CONFIG_FILE), { recursive: true });
  await fs.writeFile(CHIAKI_CONFIG_FILE, JSON.stringify(updated, null, 2) + '\n', 'utf8');
  return updated;
}

async function readChiakiQueue() {
  try {
    const raw = await fs.readFile(CHIAKI_QUEUE_FILE, 'utf8');
    const trimmed = raw.trim();
    if (!trimmed) return [];
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Lỗi đọc chiaki-queue.json: ${err.message}`);
  }
}

async function writeChiakiQueue(queue) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmpFile = `${CHIAKI_QUEUE_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
  await fs.writeFile(tmpFile, JSON.stringify(queue, null, 2) + '\n', 'utf8');
  try {
    await fs.rename(tmpFile, CHIAKI_QUEUE_FILE);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }
}

function clampTitle(text) {
  return String(text || '').trim().slice(0, 120);
}

function clampDescription(text) {
  return String(text || '').trim().slice(0, 500);
}

async function buildOrSyncChiakiQueue(options = {}) {
  const cfg = await loadChiakiConfig();
  const existingQueue = await readChiakiQueue();

  const rawDir =
    options && typeof options.videoDir === 'string'
      ? options.videoDir
      : cfg.videoDir;
  const targetDir = resolveChiakiMediaDir(rawDir);

  if (targetDir === DEFAULT_MEDIA_DIR) {
    await fs.mkdir(DEFAULT_MEDIA_DIR, { recursive: true });
  }

  const entries = await fs.readdir(targetDir, { withFileTypes: true });
  const videoFiles = entries
    .filter((e) => e.isFile() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .filter((name) => VIDEO_EXTS.has(path.extname(name).toLowerCase()))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));

  const existingByPath = new Map(existingQueue.map((item) => [item.videoPath, item]));
  const intervalMs = Math.max(1, Number(cfg.intervalMinutes || 15)) * 60 * 1000;
  const baseStartMs = Math.max(Date.now() + 60 * 1000, getMinValidStartTimeMs());

  let scheduleCursorMs = baseStartMs;
  const nextQueue = [];

  for (let i = 0; i < videoFiles.length; i++) {
    const fileName = videoFiles[i];
    const videoPath = path.join(targetDir, fileName);
    const prev = existingByPath.get(videoPath);
    if (prev) {
      nextQueue.push(prev);
      const prevTime = new Date(prev.scheduledTime).getTime();
      if (!Number.isNaN(prevTime) && prevTime >= scheduleCursorMs) {
        scheduleCursorMs = prevTime + intervalMs;
      }
    } else {
      const baseName = path.parse(fileName).name;
      const defaultTitle = clampTitle(cfg.defaultTitle || baseName);
      const defaultDesc = clampDescription(cfg.defaultDescription || '');
      nextQueue.push({
        id: `chiaki_${Date.now()}_${i}`,
        fileName,
        videoPath,
        title: defaultTitle,
        description: defaultDesc,
        productKeyword: String(cfg.productKeyword || '').trim(),
        scheduledTime: toLocalISOString(new Date(scheduleCursorMs)),
        status: 'PENDING',
        errorMessage: null,
        finishedAt: null
      });
      scheduleCursorMs += intervalMs;
    }
  }

  await writeChiakiQueue(nextQueue);
  return { queue: nextQueue, videoDir: targetDir };
}

async function rescheduleChiakiPendingJobs(intervalMinutes) {
  const cfg = await loadChiakiConfig();
  const interval = Math.max(1, Number(intervalMinutes || cfg.intervalMinutes || 15));
  const intervalMs = interval * 60 * 1000;
  const queue = await readChiakiQueue();

  let cursorMs = Math.max(Date.now() + 60 * 1000, getMinValidStartTimeMs());
  const updated = queue.map((item) => {
    if (item.status !== 'PENDING') return item;
    const nextItem = {
      ...item,
      scheduledTime: toLocalISOString(new Date(cursorMs))
    };
    cursorMs += intervalMs;
    return nextItem;
  });

  await writeChiakiQueue(updated);
  return updated;
}

async function updateChiakiQueueItems(items) {
  const queue = await readChiakiQueue();
  const incomingMap = new Map((Array.isArray(items) ? items : []).map((it) => [it.id, it]));

  const updated = queue.map((item) => {
    const patch = incomingMap.get(item.id);
    if (!patch) return item;
    return {
      ...item,
      title: patch.title !== undefined ? clampTitle(patch.title) : item.title,
      description: patch.description !== undefined ? clampDescription(patch.description) : item.description,
      productKeyword: patch.productKeyword !== undefined ? String(patch.productKeyword || '').trim() : item.productKeyword,
      scheduledTime: patch.scheduledTime !== undefined ? patch.scheduledTime : item.scheduledTime,
      status: patch.status !== undefined ? patch.status : item.status
    };
  });

  await writeChiakiQueue(updated);
  return updated;
}

async function getPendingChiakiJobs() {
  const queue = await readChiakiQueue();
  return queue.filter((item) => item.status === 'PENDING');
}

async function updateChiakiJobStatus(id, patch) {
  const queue = await readChiakiQueue();
  const updated = queue.map((item) => (item.id === id ? { ...item, ...patch } : item));
  await writeChiakiQueue(updated);
  return updated.find((item) => item.id === id) || null;
}

async function resetFailedToPending(options = {}) {
  const includeStuckRunning = Boolean(options.includeStuckRunning);
  const queue = await readChiakiQueue();
  let resetCount = 0;

  const updated = queue.map((item) => {
    const st = String(item.status || '').toUpperCase();
    const shouldReset = st === 'FAILED' || (includeStuckRunning && st === 'RUNNING');
    if (!shouldReset) return item;
    resetCount++;
    const nextItem = {
      ...item,
      status: 'PENDING',
      errorMessage: null,
      finishedAt: null
    };
    if ('error' in nextItem) nextItem.error = null;
    return nextItem;
  });

  if (resetCount > 0) {
    await writeChiakiQueue(updated);
  }
  return { resetCount, count: resetCount, queue: updated };
}

module.exports = {
  CHIAKI_CONFIG_FILE,
  CHIAKI_QUEUE_FILE,
  loadChiakiConfig,
  saveChiakiConfig,
  readChiakiQueue,
  writeChiakiQueue,
  buildOrSyncChiakiQueue,
  rescheduleChiakiPendingJobs,
  updateChiakiQueueItems,
  getPendingChiakiJobs,
  updateChiakiJobStatus,
  resetFailedToPending
};
