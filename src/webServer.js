const http = require('http');
const fs = require('fs/promises');
const path = require('path');
const {
  ROOT_DIR,
  loadCampaignConfig,
  saveCampaignConfig,
  readQueue,
  resolveVideoInputDir,
  buildOrSyncQueue,
  updateJobsBulk,
  reschedulePendingJobs,
  resetFailedToPending
} = require('./queueManager');
const { runShopeeQueue, LOGS_DIR } = require('./shopeeWorker');
const {
  resolveMediaInputDir,
  loadThreadsConfig,
  saveThreadsConfig,
  readThreadsQueue,
  buildOrSyncThreadsQueue,
  updateThreadsJobsBulk,
  reschedulePendingThreadsJobs,
  resetFailedThreadsToPending,
  bulkUpdateThreadsCommunity
} = require('./threadsQueueManager');
const { runThreadsQueue } = require('./threadsWorker');
const {
  resolveFbMediaDir,
  loadFacebookConfig,
  saveFacebookConfig,
  readFacebookQueue,
  buildOrSyncFacebookQueue,
  updateFacebookJobsBulk,
  reschedulePendingFacebookJobs,
  resetFailedFacebookToPending,
  bulkUpdateFacebookAffiliate
} = require('./facebookQueueManager');
const { runFacebookQueue } = require('./facebookWorker');
const {
  resolveIgMediaDir,
  loadInstagramConfig,
  saveInstagramConfig,
  readInstagramQueue,
  buildOrSyncInstagramQueue,
  updateInstagramJobsBulk,
  reschedulePendingInstagramJobs,
  resetFailedInstagramToPending
} = require('./instagramQueueManager');
const { runInstagramQueue } = require('./instagramWorker');
const {
  resolveYtMediaDir,
  loadYoutubeConfig,
  saveYoutubeConfig,
  readYoutubeQueue,
  buildOrSyncYoutubeQueue,
  updateYoutubeItem,
  bulkUpdateYoutubePending,
  reschedulePendingYoutubeJobs,
  resetFailedYoutubeToPending
} = require('./youtubeQueueManager');
const { runYoutubeQueue } = require('./youtubeWorker');
const {
  loadCommentConfig,
  saveCommentConfig,
  readCommentHistory,
  countTodayComments,
  COMMENT_MEDIA_DIR,
  saveCommentMediaBase64
} = require('./threadsCommentManager');
const {
  runThreadsAutoComment,
  requestStopThreadsComment,
  getCommentWorkerProgress
} = require('./threadsCommentWorker');

const PUBLIC_HTML = path.join(ROOT_DIR, 'public', 'index.html');
const DEFAULT_PORT = 3456;

const workerState = {
  running: false,
  mode: null,
  startedAt: null,
  lastResult: null,
  lastError: null
};

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

async function listRecentScreenshots() {
  try {
    const entries = await fs.readdir(LOGS_DIR, { withFileTypes: true });
    const pngs = [];
    for (const entry of entries) {
      if (entry.isFile() && entry.name.toLowerCase().endsWith('.png')) {
        const stat = await fs.stat(path.join(LOGS_DIR, entry.name));
        pngs.push({ name: entry.name, mtimeMs: stat.mtimeMs });
      }
    }
    pngs.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return pngs.slice(0, 20).map((p) => p.name);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    return [];
  }
}

async function handleRequest(req, res) {
  const urlPath = (req.url || '/').split('?')[0];

  try {
    if (req.method === 'GET' && urlPath === '/') {
      const html = await fs.readFile(PUBLIC_HTML, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadCampaignConfig(),
        readQueue(),
        listRecentScreenshots()
      ]);
      sendJson(res, 200, { campaign, queue, workerState, screenshots });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/campaign') {
      const body = await readJsonBody(req);
      if (typeof body.videoInputDir === 'string' && body.videoInputDir.trim()) {
        try {
          resolveVideoInputDir(body.videoInputDir);
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const updated = await saveCampaignConfig(body);
      sendJson(res, 200, { ok: true, campaign: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/scan') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.videoInputDir === 'string') {
        try {
          resolveVideoInputDir(body.videoInputDir);
          await saveCampaignConfig({ videoInputDir: body.videoInputDir.trim() });
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      try {
        const result = await buildOrSyncQueue();
        sendJson(res, 200, { ok: true, ...result });
      } catch (scanErr) {
        sendJson(res, 400, { error: scanErr.message });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/queue') {
      const body = await readJsonBody(req);
      const queue = await updateJobsBulk(Array.isArray(body.updates) ? body.updates : []);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/reschedule') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await reschedulePendingJobs(body.startTime);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/retry-failed') {
      const result = await resetFailedToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/run') {
      if (workerState.running) {
        sendJson(res, 409, { error: 'Worker dang chay mot phien khac. Vui long cho hoan tat.' });
        return;
      }

      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'DRY-RUN' : 'REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runShopeeQueue({ dryRun, limit })
        .then((result) => {
          workerState.lastResult = result;
        })
        .catch((err) => {
          workerState.lastError = err.message;
        })
        .finally(() => {
          workerState.running = false;
        });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadThreadsConfig(),
        readThreadsQueue(),
        listRecentScreenshots()
      ]);
      const threadsRunning = Boolean(
        workerState.running && String(workerState.mode || '').includes('THREADS')
      );
      sendJson(res, 200, { campaign, queue, workerState, threadsRunning, screenshots });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/config') {
      const body = await readJsonBody(req);
      if (typeof body.mediaInputDir === 'string' && body.mediaInputDir.trim()) {
        try {
          resolveMediaInputDir(body.mediaInputDir);
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const updated = await saveThreadsConfig(body);
      sendJson(res, 200, { ok: true, campaign: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/scan') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.mediaInputDir === 'string') {
        try {
          resolveMediaInputDir(body.mediaInputDir);
          await saveThreadsConfig({ mediaInputDir: body.mediaInputDir.trim() });
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const result = await buildOrSyncThreadsQueue();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/queue') {
      const body = await readJsonBody(req);
      const queue = await updateThreadsJobsBulk(Array.isArray(body.updates) ? body.updates : []);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/reschedule') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await reschedulePendingThreadsJobs(body.startTime);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/retry-failed') {
      const result = await resetFailedThreadsToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/bulk-community') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await bulkUpdateThreadsCommunity(body.community);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/run') {
      if (workerState.running) {
        sendJson(res, 409, { error: 'Worker dang chay mot phien khac. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'THREADS DRY-RUN' : 'THREADS REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runThreadsQueue({ dryRun, limit })
        .then((result) => { workerState.lastResult = result; })
        .catch((err) => { workerState.lastError = err.message; })
        .finally(() => { workerState.running = false; });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/facebook/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadFacebookConfig(),
        readFacebookQueue(),
        listRecentScreenshots()
      ]);
      const fbRunning = Boolean(
        workerState.running && String(workerState.mode || '').includes('FACEBOOK')
      );
      sendJson(res, 200, { campaign, queue, workerState, fbRunning, screenshots });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/config') {
      const body = await readJsonBody(req);
      if (typeof body.mediaInputDir === 'string' && body.mediaInputDir.trim()) {
        try {
          resolveFbMediaDir(body.mediaInputDir);
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const updated = await saveFacebookConfig(body);
      sendJson(res, 200, { ok: true, campaign: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/scan') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.mediaInputDir === 'string') {
        try {
          resolveFbMediaDir(body.mediaInputDir);
          await saveFacebookConfig({ mediaInputDir: body.mediaInputDir.trim() });
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const result = await buildOrSyncFacebookQueue();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/queue') {
      const body = await readJsonBody(req);
      const queue = await updateFacebookJobsBulk(Array.isArray(body.updates) ? body.updates : []);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/reschedule') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await reschedulePendingFacebookJobs(body.startTime);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/retry-failed') {
      const result = await resetFailedFacebookToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/bulk-affiliate') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await bulkUpdateFacebookAffiliate(body.affiliateUrl, body.affiliateTitle);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/run') {
      if (workerState.running) {
        sendJson(res, 409, { error: 'Worker dang chay mot phien khac. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'FACEBOOK DRY-RUN' : 'FACEBOOK REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runFacebookQueue({ dryRun, limit })
        .then((result) => { workerState.lastResult = result; })
        .catch((err) => { workerState.lastError = err.message; })
        .finally(() => { workerState.running = false; });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/instagram/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadInstagramConfig(),
        readInstagramQueue(),
        listRecentScreenshots()
      ]);
      const igRunning = Boolean(
        workerState.running && String(workerState.mode || '').includes('INSTAGRAM')
      );
      sendJson(res, 200, { campaign, queue, workerState, igRunning, screenshots });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/config') {
      const body = await readJsonBody(req);
      if (typeof body.mediaInputDir === 'string' && body.mediaInputDir.trim()) {
        try {
          resolveIgMediaDir(body.mediaInputDir);
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const updated = await saveInstagramConfig(body);
      sendJson(res, 200, { ok: true, campaign: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/scan') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.mediaInputDir === 'string') {
        try {
          resolveIgMediaDir(body.mediaInputDir);
          await saveInstagramConfig({ mediaInputDir: body.mediaInputDir.trim() });
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const result = await buildOrSyncInstagramQueue();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/queue') {
      const body = await readJsonBody(req);
      const queue = await updateInstagramJobsBulk(Array.isArray(body.updates) ? body.updates : []);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/reschedule') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await reschedulePendingInstagramJobs(body.startTime);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/retry-failed') {
      const result = await resetFailedInstagramToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/run') {
      if (workerState.running) {
        sendJson(res, 409, { error: 'Worker dang chay mot phien khac. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'INSTAGRAM DRY-RUN' : 'INSTAGRAM REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runInstagramQueue({ dryRun, limit })
        .then((result) => { workerState.lastResult = result; })
        .catch((err) => { workerState.lastError = err.message; })
        .finally(() => { workerState.running = false; });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && (urlPath === '/api/youtube/status' || urlPath === '/api/youtube/state')) {
      const [campaign, queue, screenshots] = await Promise.all([
        loadYoutubeConfig(),
        readYoutubeQueue(),
        listRecentScreenshots()
      ]);
      const youtubeRunning = Boolean(
        workerState.running && String(workerState.mode || '').includes('YOUTUBE')
      );
      sendJson(res, 200, { campaign, queue, workerState, youtubeRunning, screenshots });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/config') {
      const body = await readJsonBody(req);
      if (typeof body.mediaInputDir === 'string' && body.mediaInputDir.trim()) {
        try {
          resolveYtMediaDir(body.mediaInputDir);
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const updated = await saveYoutubeConfig(body);
      sendJson(res, 200, { ok: true, campaign: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/scan') {
      const body = await readJsonBody(req).catch(() => ({}));
      if (typeof body.mediaInputDir === 'string') {
        try {
          resolveYtMediaDir(body.mediaInputDir);
          await saveYoutubeConfig({ mediaInputDir: body.mediaInputDir.trim() });
        } catch (dirErr) {
          sendJson(res, 400, { error: dirErr.message });
          return;
        }
      }
      const result = await buildOrSyncYoutubeQueue();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/bulk-update') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await bulkUpdateYoutubePending({
        title: body.title,
        description: body.description
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath.startsWith('/api/youtube/item/')) {
      const id = decodeURIComponent(urlPath.slice('/api/youtube/item/'.length));
      const body = await readJsonBody(req).catch(() => ({}));
      const updated = await updateYoutubeItem(id, body);
      sendJson(res, 200, { ok: true, item: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/reschedule') {
      const body = await readJsonBody(req).catch(() => ({}));
      const result = await reschedulePendingYoutubeJobs(body.startTime);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/retry-failed') {
      const result = await resetFailedYoutubeToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/run') {
      if (workerState.running) {
        sendJson(res, 409, { error: 'Worker dang chay mot phien khac. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'YOUTUBE DRY-RUN' : 'YOUTUBE REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runYoutubeQueue({ dryRun, limit })
        .then((result) => { workerState.lastResult = result; })
        .catch((err) => { workerState.lastError = err.message; })
        .finally(() => { workerState.running = false; });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads-comment/status') {
      const [config, history, todayCount] = await Promise.all([
        loadCommentConfig(),
        readCommentHistory(),
        countTodayComments()
      ]);
      const threadsCommentRunning = Boolean(
        workerState.running && String(workerState.mode || '').includes('THREADS_COMMENT')
      );
      sendJson(res, 200, {
        config,
        history,
        todayCount,
        threadsCommentRunning,
        progress: getCommentWorkerProgress(),
        workerState
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/config') {
      const body = await readJsonBody(req);
      const updated = await saveCommentConfig(body);
      sendJson(res, 200, { ok: true, config: updated });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/upload-media') {
      const body = await readJsonBody(req);
      const saved = await saveCommentMediaBase64(body.fileName, body.dataBase64);
      sendJson(res, 200, {
        ok: true,
        ...saved,
        previewUrl: `/api/threads-comment/media/${encodeURIComponent(path.basename(saved.mediaPath))}`
      });
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/api/threads-comment/media/')) {
      const rawName = decodeURIComponent(urlPath.slice('/api/threads-comment/media/'.length));
      const safeName = path.basename(rawName);
      const filePath = path.join(COMMENT_MEDIA_DIR, safeName);
      try {
        const buf = await fs.readFile(filePath);
        const ext = path.extname(safeName).toLowerCase();
        const mimeMap = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.mp4': 'video/mp4',
          '.mov': 'video/quicktime',
          '.m4v': 'video/mp4',
          '.webm': 'video/webm'
        };
        res.writeHead(200, {
          'Content-Type': mimeMap[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache'
        });
        res.end(buf);
      } catch (_err) {
        sendJson(res, 404, { error: 'Media not found' });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads-comment/history') {
      const history = await readCommentHistory();
      sendJson(res, 200, { history });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/stop') {
      requestStopThreadsComment();
      sendJson(res, 200, { ok: true, message: 'Da gui tin hieu dung khan cap.' });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/run') {
      if (workerState.running) {
        const msg = String(workerState.mode || '').includes('THREADS')
          ? 'Profile Threads dang ban dang bai, vui long cho hoan tat roi chay Auto-Comment.'
          : 'Worker dang chay mot phien khac. Vui long cho hoan tat.';
        sendJson(res, 409, { error: msg });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;

      workerState.running = true;
      workerState.mode = dryRun ? 'THREADS_COMMENT DRY-RUN' : 'THREADS_COMMENT REAL';
      workerState.startedAt = new Date().toISOString();
      workerState.lastError = null;

      runThreadsAutoComment({ dryRun, limit })
        .then((result) => { workerState.lastResult = result; })
        .catch((err) => { workerState.lastError = err.message; })
        .finally(() => { workerState.running = false; });

      sendJson(res, 202, { ok: true, workerState });
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/logs/')) {
      const fileName = path.basename(urlPath);
      if (!fileName.toLowerCase().endsWith('.png')) {
        sendJson(res, 403, { error: 'Chi ho tro xem file anh PNG trong logs/.' });
        return;
      }
      const filePath = path.join(LOGS_DIR, fileName);
      const buf = await fs.readFile(filePath);
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(buf);
      return;
    }

    sendJson(res, 404, { error: 'Khong tim thay endpoint.' });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
}

function startWebServer(port = DEFAULT_PORT) {
  const server = http.createServer(handleRequest);
  return new Promise((resolve, reject) => {
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`Cong ${port} dang bi tien trinh khac chiem dung.`));
      } else {
        reject(err);
      }
    });
    server.listen(port, '127.0.0.1', () => {
      console.log(`[ui] Web Dashboard dang chay tai: http://localhost:${port}`);
      resolve(server);
    });
  });
}

if (require.main === module) {
  startWebServer().catch((err) => {
    console.error(`[ui] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  DEFAULT_PORT,
  startWebServer
};
