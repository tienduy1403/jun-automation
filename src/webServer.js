const http = require('http');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { chromium } = require('playwright');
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
const { runShopeeQueue, LOGS_DIR, requestStopShopee, getShopeeLiveStatus } = require('./shopeeWorker');
const {
  loadMochiConfig,
  saveMochiConfig,
  sanitizeConfigForUi,
  readMochiPosts,
  autoScheduleMochiPosts,
  pushMochiPostsToQueue,
  returnMochiPostToDraft,
  upsertMochiPost,
  deleteMochiPost,
  saveMochiMediaBase64,
  getMochiMediaStats,
  cleanupOrphanMochiMedia
} = require('./mochiManager');
const {
  getMochiWorkerStatus,
  getMochiScanStatus,
  getMochiScheduleStatus,
  stopMochiScheduleBatch,
  startMochiScheduleBatchInBackground,
  stopMochiScan1688,
  startMochiScan1688InBackground,
  openMochiLoginBrowser,
  generateMochiAiContent,
  startMochiPostInBackground,
  isChromeProfileLockedByProcess,
  cleanupOrphanProfileLocks,
  isChromeChannelMissingError
} = require('./mochiWorker');
const {
  getMochiThreadsStatus,
  stopMochiThreadsScheduleBatch,
  openMochiThreadsLoginBrowser,
  startMochiThreadsScheduleBatchInBackground
} = require('./mochiThreadsWorker');
const {
  MOCHI_PROFILE_FB_DIR,
  buildFanpageComposerUrl,
  getMochiFanpageStatus,
  stopMochiFanpageScheduleBatch,
  startMochiFanpageScheduleBatchInBackground
} = require('./mochiFanpageWorker');
const { launchShopeePersistentContext } = require('./recordShopee');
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
const { runThreadsQueue, requestStopThreads } = require('./threadsWorker');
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
const { runFacebookQueue, requestStopFacebook } = require('./facebookWorker');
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
const { runInstagramQueue, requestStopInstagram } = require('./instagramWorker');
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
const { YT_PROFILE_DIR, runYoutubeLogin, runYoutubeQueue } = require('./youtubeWorker');
const {
  THREADS_DEFAULT_PROFILE_DIR,
  loadCommentAccounts,
  getCommentAccountsWithStats,
  getCommentAccountById,
  createCommentAccount,
  updateCommentAccount,
  deleteCommentAccount,
  loadCommentConfig,
  saveCommentConfig,
  readCommentHistory,
  countTodayComments,
  COMMENT_MEDIA_DIR,
  saveCommentMediaBase64
} = require('./threadsCommentManager');
const {
  MAX_CONCURRENT_ACCOUNTS,
  DEFAULT_GEMINI_MODELS_FALLBACK,
  getGeminiModelStatus,
  runThreadsAutoComment,
  requestStopThreadsComment,
  getCommentWorkerProgress,
  getCommentLiveStatus
} = require('./threadsCommentWorker');
const {
  loadChiakiConfig,
  saveChiakiConfig,
  readChiakiQueue,
  buildOrSyncChiakiQueue,
  rescheduleChiakiPendingJobs,
  updateChiakiQueueItems,
  resetFailedToPending: resetChiakiFailedToPending
} = require('./chiakiQueueManager');
const {
  CHIAKI_PROFILE_DIR,
  openChiakiReloginSession,
  isChiakiReloginOpen,
  runChiakiQueue,
  getChiakiStatus
} = require('./chiakiWorker');

let chiakiRunning = false;
let chiakiStartedAt = null;
let chiakiStopRequested = false;
let chiakiLastResult = null;
let chiakiLastError = null;
let threadsReloginContext = null;
const threadsCommentReloginContexts = new Map();
const threadsCommentRuns = new Map();
const threadsCommentLastStateByAccount = new Map();

function getThreadsCommentRunningAccountIds() {
  return Array.from(threadsCommentRuns.keys());
}

function syncThreadsCommentChannelState() {
  const runs = Array.from(threadsCommentRuns.values());
  const st = channelStates.threadsComment;
  st.running = runs.length > 0;
  st.accountIds = runs.map((r) => r.accountId);
  st.accountId = runs[0] ? runs[0].accountId : null;
  st.accountLabel = runs.map((r) => r.accountLabel).filter(Boolean).join(', ');
  st.mode = runs.length > 0 ? runs.map((r) => r.mode).join(' | ') : null;
  if (runs.length > 0 && !st.startedAt) st.startedAt = runs[0].startedAt;
  if (runs.length === 0) st.startedAt = null;
}

function getThreadsCommentWorkerStateForAccount(accountId) {
  const active = threadsCommentRuns.get(accountId);
  if (active) return { ...active };
  const last = threadsCommentLastStateByAccount.get(accountId);
  if (last) return { ...last, running: false };
  return { running: false, accountId, mode: null, startedAt: null, lastResult: null, lastError: null };
}
let fbReloginContext = null;
let igReloginContext = null;
let chiakiReloginContext = null;

const PUBLIC_HTML = path.join(ROOT_DIR, 'public', 'index.html');
const DEFAULT_PORT = 3456;

const channelStates = {
  shopee: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null },
  threads: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null },
  facebook: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null },
  instagram: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null },
  youtube: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null },
  threadsComment: { running: false, mode: null, startedAt: null, lastResult: null, lastError: null }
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

let isPickingFolder = false;
let shopeeLoginContext = null;

let mochiFanpageProfileOpening = false;
let mochiFanpageProfileContext = null;

async function openMochiFanpageProfileBrowser() {
  if (getMochiFanpageStatus().running) {
    throw new Error('Đang chạy lên lịch Fanpage Facebook. Vui lòng đợi hoặc bấm dừng trước khi mở Profile Fanpage-FB.');
  }
  if (getMochiScheduleStatus().running || getMochiWorkerStatus().running) {
    throw new Error('Đang chạy đăng/lên lịch Facebook Group (dùng chung profile Chrome FB). Vui lòng đợi xong rồi mở Profile Fanpage-FB.');
  }
  if (getMochiScanStatus().running) {
    throw new Error('Đang chạy quét shop 1688. Vui lòng đợi hoặc bấm dừng trước khi mở Profile Fanpage-FB.');
  }
  if (mochiFanpageProfileOpening) {
    return { ok: true, message: 'Đang mở cửa sổ Chrome Profile Fanpage-FB...' };
  }
  if (mochiFanpageProfileContext) {
    try {
      const pages = mochiFanpageProfileContext.pages();
      if (pages.length > 0 && !pages[0].isClosed()) {
        await pages[0].bringToFront().catch(() => {});
        return { ok: true, message: 'Cửa sổ Chrome Profile Fanpage-FB đang mở sẵn.' };
      }
    } catch (_) {}
    mochiFanpageProfileContext = null;
  }

  const lockCheck = isChromeProfileLockedByProcess(MOCHI_PROFILE_FB_DIR);
  if (lockCheck && lockCheck.locked) {
    throw new Error(`Profile Chrome Facebook (dùng chung Group-FB & Fanpage-FB) đang được mở bởi tiến trình khác (PID: ${(lockCheck.pids || []).join(', ')}). Vui lòng đóng cửa sổ Chrome Facebook Mochi đang mở trước.`);
  }
  await cleanupOrphanProfileLocks(MOCHI_PROFILE_FB_DIR);

  mochiFanpageProfileOpening = true;
  try {
    const config = await loadMochiConfig();
    let targetUrl = 'https://business.facebook.com/';
    try {
      targetUrl = buildFanpageComposerUrl(config);
    } catch (_) {
      targetUrl = 'https://business.facebook.com/';
    }
    const launchOpts = {
      channel: 'chrome',
      headless: false,
      viewport: null,
      args: ['--disable-blink-features=AutomationControlled']
    };
    let ctx;
    try {
      ctx = await chromium.launchPersistentContext(MOCHI_PROFILE_FB_DIR, launchOpts);
    } catch (err) {
      if (isChromeChannelMissingError(err)) {
        const fbOpts = { ...launchOpts };
        delete fbOpts.channel;
        ctx = await chromium.launchPersistentContext(MOCHI_PROFILE_FB_DIR, fbOpts);
      } else {
        throw err;
      }
    }
    mochiFanpageProfileContext = ctx;
    ctx.on('close', () => {
      if (mochiFanpageProfileContext === ctx) mochiFanpageProfileContext = null;
    });
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
    return {
      ok: true,
      profileDir: MOCHI_PROFILE_FB_DIR,
      targetUrl,
      message: `Đã mở Profile Fanpage-FB (${targetUrl}). Hãy thao tác/đăng nhập rồi đóng cửa sổ trước khi chạy lên lịch.`
    };
  } finally {
    mochiFanpageProfileOpening = false;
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

function getRunningChannelsList() {
  const labels = {
    shopee: 'Shopee Video',
    threads: 'Threads',
    facebook: 'Facebook Reels',
    instagram: 'Instagram',
    youtube: 'YouTube Shorts',
    threadsComment: 'Threads Auto-Comment'
  };
  const list = [];
  for (const [key, label] of Object.entries(labels)) {
    const st = channelStates[key];
    if (st && st.running) {
      const ts = typeof st.startedAt === 'number' ? st.startedAt : (st.startedAt ? new Date(st.startedAt).getTime() : 0);
      list.push({ key, label, startedAt: Number.isNaN(ts) ? 0 : ts });
    }
  }
  if (chiakiRunning) {
    list.push({ key: 'chiaki', label: 'Chiaki Video', startedAt: chiakiStartedAt || 0 });
  }
  list.sort((a, b) => a.startedAt - b.startedAt);
  return list;
}

    if (req.method === 'GET' && urlPath === '/api/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadCampaignConfig(),
        readQueue(),
        listRecentScreenshots()
      ]);
      sendJson(res, 200, { campaign, queue, workerState: channelStates.shopee, shopeeRunning: channelStates.shopee.running, channelStates, runningChannels: getRunningChannelsList(), liveStatus: getShopeeLiveStatus(), screenshots });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/browse-folders') {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const reqPath = (reqUrl.searchParams.get('path') || '').trim();
      const videoExts = new Set(['.mp4', '.mov', '.mkv', '.webm', '.m4v', '.avi']);
      const skipNames = new Set(['$recycle.bin', 'system volume information', 'recovery', '$winreagent']);

      const getRoots = () => {
        if (process.platform === 'win32') {
          const roots = [];
          for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
            const drv = letter + ':\\';
            try {
              if (fsSync.existsSync(drv)) roots.push(drv);
            } catch (_) {}
          }
          return roots;
        }
        return ['/'];
      };

      const countVideosInDir = (dirPath) => {
        try {
          const entries = fsSync.readdirSync(dirPath, { withFileTypes: true });
          let count = 0;
          for (const e of entries) {
            if (e.isFile() && videoExts.has(path.extname(e.name).toLowerCase())) {
              count += 1;
            }
          }
          return count;
        } catch (_) {
          return 0;
        }
      };

      const roots = getRoots();
      if (!reqPath) {
        const folders = roots.map((r) => ({ name: r, path: r, videoCount: countVideosInDir(r) }));
        sendJson(res, 200, { ok: true, currentPath: '', parentPath: null, roots, folders });
        return;
      }

      const resolved = path.resolve(reqPath);
      if (!fsSync.existsSync(resolved) || !fsSync.statSync(resolved).isDirectory()) {
        sendJson(res, 400, { ok: false, error: 'Thư mục không tồn tại: ' + resolved });
        return;
      }

      const parsed = path.parse(resolved);
      const isRoot = parsed.root.toLowerCase() === resolved.toLowerCase();
      const parentPath = isRoot ? '' : path.dirname(resolved);
      const entries = fsSync.readdirSync(resolved, { withFileTypes: true });
      const folders = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const lower = e.name.toLowerCase();
        if (e.name.startsWith('.') || skipNames.has(lower)) continue;
        const full = path.join(resolved, e.name);
        folders.push({ name: e.name, path: full, videoCount: countVideosInDir(full) });
      }
      folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
      sendJson(res, 200, { ok: true, currentPath: resolved, parentPath, roots, folders });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/pick-folder') {
      if (process.platform === 'win32') {
        sendJson(res, 400, { ok: false, code: 'USE_WEB_PICKER', error: 'Trên Windows vui lòng dùng Web Folder Picker.' });
        return;
      }
      if (isPickingFolder) {
        sendJson(res, 409, { ok: false, error: 'Đang mở hộp thoại chọn thư mục...' });
        return;
      }
      isPickingFolder = true;
      try {
        const body = await readJsonBody(req).catch(() => ({}));
        const defaultPath = typeof body.defaultPath === 'string' ? body.defaultPath.trim() : '';
        const promptText = typeof body.prompt === 'string' && body.prompt.trim()
          ? body.prompt.trim()
          : 'Chọn thư mục chứa media';

        let resolvedDefault = '';
        if (defaultPath) {
          const candidate = path.isAbsolute(defaultPath) ? defaultPath : path.resolve(ROOT_DIR, defaultPath);
          try {
            if (fsSync.existsSync(candidate) && fsSync.statSync(candidate).isDirectory()) {
              resolvedDefault = candidate;
            }
          } catch (_) {}
        }

        const appleScript = [
          'on run argv',
          '  set promptText to item 1 of argv',
          '  if (count of argv) > 1 then',
          '    set defaultDir to POSIX file (item 2 of argv)',
          '    set chosenFolder to choose folder with prompt promptText default location defaultDir',
          '  else',
          '    set chosenFolder to choose folder with prompt promptText',
          '  end if',
          '  return POSIX path of chosenFolder',
          'end run'
        ].join('\n');

        const osascriptArgs = resolvedDefault
          ? ['-e', appleScript, promptText, resolvedDefault]
          : ['-e', appleScript, promptText];

        const result = await new Promise((resolve) => {
          execFile('osascript', osascriptArgs, { timeout: 120000 }, (err, stdout, stderr) => {
            if (err) {
              const errMsg = `${stderr || ''} ${err.message || ''}`;
              if (/User canceled|-128/i.test(errMsg)) {
                resolve({ ok: false, canceled: true });
                return;
              }
              resolve({ ok: false, error: err.message || 'Không thể mở hộp thoại Finder' });
              return;
            }
            let picked = (stdout || '').trim();
            if (picked.length > 1 && picked.endsWith('/')) {
              picked = picked.slice(0, -1);
            }
            if (!picked) {
              resolve({ ok: false, canceled: true });
              return;
            }
            resolve({ ok: true, path: picked });
          });
        });

        if (result.ok) {
          sendJson(res, 200, { ok: true, path: result.path });
        } else if (result.canceled) {
          sendJson(res, 200, { ok: false, canceled: true });
        } else {
          sendJson(res, 500, { ok: false, error: result.error });
        }
      } finally {
        isPickingFolder = false;
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/open-login') {
      if (channelStates.shopee.running) {
        sendJson(res, 409, { error: 'Worker Shopee đang chạy. Vui lòng dừng worker trước khi mở trình duyệt đăng nhập.' });
        return;
      }
      if (shopeeLoginContext) {
        sendJson(res, 409, { error: 'Cửa sổ đăng nhập Shopee đang mở. Vui lòng đăng nhập và đóng cửa sổ Chrome đó trước.' });
        return;
      }
      try {
        const context = await launchShopeePersistentContext({ headless: false });
        shopeeLoginContext = context;
        context.on('close', () => {
          shopeeLoginContext = null;
        });

        const page = context.pages()[0] || (await context.newPage());
        await page
          .goto('https://banhang.shopee.vn/creator-center/video-upload/upload', {
            waitUntil: 'domcontentloaded',
            timeout: 45000
          })
          .catch(() => {});
        await page.bringToFront().catch(() => {});

        const resetRes = await resetFailedToPending();
        sendJson(res, 200, {
          ok: true,
          profileDir: 'chrome_profile_shopee',
          resetCount: resetRes.resetCount
        });
      } catch (err) {
        shopeeLoginContext = null;
        sendJson(res, 500, { error: err.message || 'Không thể mở trình duyệt đăng nhập Shopee' });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/reset-status') {
      if (channelStates.shopee.running) {
        sendJson(res, 409, { error: 'Worker Shopee đang chạy, không thể reset trạng thái.' });
        return;
      }
      const result = await resetFailedToPending();
      let deletedImages = 0;
      try {
        const files = await fs.readdir(LOGS_DIR);
        for (const f of files) {
          if (/^error-.*\.png$/i.test(f)) {
            await fs.unlink(path.join(LOGS_DIR, f)).catch(() => {});
            deletedImages += 1;
          }
        }
      } catch (_) {}
      sendJson(res, 200, { ok: true, resetCount: result.resetCount, deletedImages });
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
      const result = await reschedulePendingJobs({
        startTime: body.startTime,
        intervalMinutesMin: body.intervalMinutesMin,
        intervalMinutesMax: body.intervalMinutesMax,
        jitterMinutesMax: body.jitterMinutesMax
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/retry-failed') {
      const result = await resetFailedToPending();
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/run') {
      if (channelStates.shopee.running) {
        sendJson(res, 409, { error: 'Shopee Video dang chay mot phien. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req);
      const dryRun = Boolean(body.dryRun);
      const limit = Number(body.limit) > 0 ? Number(body.limit) : undefined;
      const st = channelStates.shopee;
      st.running = true;
      st.mode = dryRun ? 'DRY-RUN' : 'REAL';
      st.startedAt = new Date().toISOString();
      st.lastError = null;
      runShopeeQueue({ dryRun, limit })
        .then((result) => { st.lastResult = result; })
        .catch((err) => { st.lastError = err.message; })
        .finally(() => { st.running = false; });
      sendJson(res, 202, { ok: true, workerState: st });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopThreads(force);
      if (force) {
        channelStates.threads.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.threads.running,
        message: force
          ? 'Đã bắt buộc dừng Threads Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Threads Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads/relogin') {
      if (channelStates.threads.running || threadsCommentRuns.has('default')) {
        sendJson(res, 409, { error: 'Tác vụ Threads (đăng bài hoặc Auto-Comment) đang chạy. Vui lòng bấm Dừng trước khi đăng nhập lại.' });
        return;
      }
      if (threadsReloginContext) {
        try {
          const p = threadsReloginContext.pages()[0];
          if (p) await p.bringToFront();
          sendJson(res, 200, {
            ok: true,
            alreadyOpen: true,
            message: 'Cửa sổ đăng nhập Threads đang mở sẵn. Hãy đăng nhập xong rồi đóng cửa sổ đó.'
          });
          return;
        } catch (_) {
          threadsReloginContext = null;
        }
      }
      const cfg = await loadThreadsConfig().catch(() => ({}));
      const profilePath = path.join(ROOT_DIR, 'chrome_profile_threads');
      fsSync.mkdirSync(profilePath, { recursive: true });
      const targetUrl = (cfg.threadsUrl || 'https://www.threads.com/').trim();
      try {
        const ctx = await chromium.launchPersistentContext(profilePath, {
          channel: 'chrome',
          headless: false,
          viewport: null
        });
        threadsReloginContext = ctx;
        ctx.on('close', () => {
          threadsReloginContext = null;
          console.log('[threads:relogin] Da dong phien dang nhap lai Threads.');
        });
        const page = ctx.pages()[0] || (await ctx.newPage());
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
          console.error('[threads:relogin] goto loi:', e.message);
        });
        sendJson(res, 200, {
          ok: true,
          profilePath,
          url: targetUrl,
          message: 'Đã mở cửa sổ Chrome riêng (profile Threads). Hãy đăng nhập Threads trên cửa sổ này, xong đóng hoàn toàn cửa sổ đó rồi bấm chạy lại Threads.'
        });
      } catch (err) {
        threadsReloginContext = null;
        sendJson(res, 500, {
          error: 'Không mở được trình duyệt đăng nhập Threads (có thể profile đang bị tiến trình khác giữ khóa – hãy đóng các cửa sổ Chrome Threads cũ): ' + err.message
        });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadThreadsConfig(),
        readThreadsQueue(),
        listRecentScreenshots()
      ]);
      const threadsRunning = channelStates.threads.running;
      const threadsBusy = channelStates.threads.running || threadsCommentRuns.has('default');
      sendJson(res, 200, { campaign, queue, workerState: channelStates.threads, threadsRunning, threadsBusy, screenshots });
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
      if (channelStates.threads.running || channelStates.threadsComment.running) {
        sendJson(res, 409, { error: 'Đang có tiến trình Threads khác sử dụng chung Chrome Profile, vui lòng đợi chạy xong hoặc bấm Dừng.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = body.limit ? Number(body.limit) : undefined;
      const st = channelStates.threads;
      st.running = true;
      st.mode = dryRun ? 'THREADS DRY-RUN' : 'THREADS REAL';
      st.startedAt = new Date().toISOString();
      st.lastError = null;
      runThreadsQueue({ dryRun, limit })
        .then((result) => { st.lastResult = result; })
        .catch((err) => { st.lastError = err.message; })
        .finally(() => { st.running = false; });
      sendJson(res, 202, { ok: true, workerState: st });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopFacebook(force);
      if (force) {
        channelStates.facebook.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.facebook.running,
        message: force
          ? 'Đã bắt buộc dừng Facebook Reels Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Facebook Reels Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/facebook/relogin') {
      if (channelStates.facebook.running) {
        sendJson(res, 409, { error: 'Facebook Reels Worker đang chạy. Vui lòng dừng worker trước khi đăng nhập lại.' });
        return;
      }
      if (fbReloginContext) {
        try {
          const p = fbReloginContext.pages()[0];
          if (p) await p.bringToFront();
          sendJson(res, 200, {
            ok: true,
            alreadyOpen: true,
            message: 'Cửa sổ đăng nhập Facebook Reels đang mở sẵn. Hãy đăng nhập xong rồi đóng cửa sổ đó.'
          });
          return;
        } catch (_) {
          fbReloginContext = null;
        }
      }
      const cfg = await loadFacebookConfig().catch(() => ({}));
      const profilePath = path.join(ROOT_DIR, 'chrome_profile_facebook');
      fsSync.mkdirSync(profilePath, { recursive: true });
      const targetUrl = (cfg.facebookUrl || 'https://www.facebook.com/post/create').trim();
      try {
        const ctx = await chromium.launchPersistentContext(profilePath, {
          channel: 'chrome',
          headless: false,
          viewport: null
        });
        fbReloginContext = ctx;
        ctx.on('close', () => {
          fbReloginContext = null;
          console.log('[facebook:relogin] Da dong phien dang nhap lai Facebook Reels.');
        });
        const page = ctx.pages()[0] || (await ctx.newPage());
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
          console.error('[facebook:relogin] goto loi:', e.message);
        });
        sendJson(res, 200, {
          ok: true,
          profilePath,
          url: targetUrl,
          message: 'Đã mở cửa sổ Chrome riêng (profile Facebook Reels). Hãy đăng nhập xong, đóng hoàn toàn cửa sổ đó rồi bấm chạy lại.'
        });
      } catch (err) {
        fbReloginContext = null;
        sendJson(res, 500, {
          error: 'Không mở được trình duyệt đăng nhập Facebook Reels: ' + err.message
        });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/facebook/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadFacebookConfig(),
        readFacebookQueue(),
        listRecentScreenshots()
      ]);
      const fbRunning = channelStates.facebook.running;
      sendJson(res, 200, { campaign, queue, workerState: channelStates.facebook, fbRunning, screenshots });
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
      if (channelStates.facebook.running) {
        sendJson(res, 409, { error: 'Kenh FACEBOOK dang chay mot phien. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = body.limit ? Number(body.limit) : undefined;
      const st = channelStates.facebook;
      st.running = true;
      st.mode = dryRun ? 'FACEBOOK DRY-RUN' : 'FACEBOOK REAL';
      st.startedAt = new Date().toISOString();
      st.lastError = null;
      runFacebookQueue({ dryRun, limit })
        .then((result) => { st.lastResult = result; })
        .catch((err) => { st.lastError = err.message; })
        .finally(() => { st.running = false; });
      sendJson(res, 202, { ok: true, workerState: st });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopInstagram(force);
      if (force) {
        channelStates.instagram.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.instagram.running,
        message: force
          ? 'Đã bắt buộc dừng Instagram Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Instagram Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/instagram/relogin') {
      if (channelStates.instagram.running) {
        sendJson(res, 409, { error: 'Instagram Worker đang chạy. Vui lòng dừng worker trước khi đăng nhập lại.' });
        return;
      }
      if (igReloginContext) {
        try {
          const p = igReloginContext.pages()[0];
          if (p) await p.bringToFront();
          sendJson(res, 200, {
            ok: true,
            alreadyOpen: true,
            message: 'Cửa sổ đăng nhập Instagram đang mở sẵn. Hãy đăng nhập xong rồi đóng cửa sổ đó.'
          });
          return;
        } catch (_) {
          igReloginContext = null;
        }
      }
      const cfg = await loadInstagramConfig().catch(() => ({}));
      const profilePath = path.join(ROOT_DIR, 'chrome_profile_instagram');
      fsSync.mkdirSync(profilePath, { recursive: true });
      const targetUrl = (cfg.instagramUrl || 'https://www.instagram.com/').trim();
      try {
        const ctx = await chromium.launchPersistentContext(profilePath, {
          channel: 'chrome',
          headless: false,
          viewport: null
        });
        igReloginContext = ctx;
        ctx.on('close', () => {
          igReloginContext = null;
          console.log('[instagram:relogin] Da dong phien dang nhap lai Instagram.');
        });
        const page = ctx.pages()[0] || (await ctx.newPage());
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
          console.error('[instagram:relogin] goto loi:', e.message);
        });
        sendJson(res, 200, {
          ok: true,
          profilePath,
          url: targetUrl,
          message: 'Đã mở cửa sổ Chrome riêng (profile Instagram). Hãy đăng nhập xong, đóng hoàn toàn cửa sổ đó rồi bấm chạy lại.'
        });
      } catch (err) {
        igReloginContext = null;
        sendJson(res, 500, {
          error: 'Không mở được trình duyệt đăng nhập Instagram: ' + err.message
        });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/instagram/state') {
      const [campaign, queue, screenshots] = await Promise.all([
        loadInstagramConfig(),
        readInstagramQueue(),
        listRecentScreenshots()
      ]);
      const igRunning = channelStates.instagram.running;
      sendJson(res, 200, { campaign, queue, workerState: channelStates.instagram, igRunning, screenshots });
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
      if (channelStates.instagram.running) {
        sendJson(res, 409, { error: 'Kenh INSTAGRAM dang chay mot phien. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = body.limit ? Number(body.limit) : undefined;
      const st = channelStates.instagram;
      st.running = true;
      st.mode = dryRun ? 'INSTAGRAM DRY-RUN' : 'INSTAGRAM REAL';
      st.startedAt = new Date().toISOString();
      st.lastError = null;
      runInstagramQueue({ dryRun, limit })
        .then((result) => { st.lastResult = result; })
        .catch((err) => { st.lastError = err.message; })
        .finally(() => { st.running = false; });
      sendJson(res, 202, { ok: true, workerState: st });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'GET' && (urlPath === '/api/youtube/status' || urlPath === '/api/youtube/state')) {
      const [campaign, queue, screenshots] = await Promise.all([
        loadYoutubeConfig(),
        readYoutubeQueue(),
        listRecentScreenshots()
      ]);
      const youtubeRunning = channelStates.youtube.running;
      sendJson(res, 200, { campaign, queue, workerState: channelStates.youtube, youtubeRunning, screenshots });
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
      if (channelStates.youtube.running) {
        sendJson(res, 409, { error: 'Kenh YOUTUBE dang chay mot phien. Vui long cho hoan tat.' });
        return;
      }
      const body = await readJsonBody(req).catch(() => ({}));
      const dryRun = Boolean(body.dryRun);
      const limit = body.limit ? Number(body.limit) : undefined;
      const st = channelStates.youtube;
      st.running = true;
      st.mode = dryRun ? 'YOUTUBE DRY-RUN' : 'YOUTUBE REAL';
      st.startedAt = new Date().toISOString();
      st.lastError = null;
      runYoutubeQueue({ dryRun, limit })
        .then((result) => { st.lastResult = result; })
        .catch((err) => { st.lastError = err.message; })
        .finally(() => { st.running = false; });
      sendJson(res, 202, { ok: true, workerState: st });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/youtube/relogin') {
      if (channelStates.youtube.running) {
        sendJson(res, 409, { error: 'Kênh YouTube Shorts đang chạy. Hãy đợi chạy xong hoặc dừng trước khi đăng nhập lại.' });
        return;
      }
      try {
        console.log(`[youtube:relogin] Dang mo Chrome dang nhap lai YouTube Studio voi profile: ${YT_PROFILE_DIR}`);
        await runYoutubeLogin();
        sendJson(res, 200, {
          ok: true,
          profileDir: YT_PROFILE_DIR,
          message: 'Đã mở cửa sổ Google Chrome tới YouTube Studio. Hãy đăng nhập Google & chọn đúng kênh YouTube rồi quay lại chạy.'
        });
      } catch (err) {
        sendJson(res, 500, { error: `Không mở được Chrome YouTube (${YT_PROFILE_DIR}): ${err.message}` });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads-comment/accounts') {
      const accounts = await getCommentAccountsWithStats();
      const runningAccountIds = getThreadsCommentRunningAccountIds();
      sendJson(res, 200, {
        accounts,
        runningAccountId: runningAccountIds[0] || null,
        runningAccountIds,
        maxConcurrentAccounts: MAX_CONCURRENT_ACCOUNTS
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/accounts') {
      const body = await readJsonBody(req);
      try {
        const account = await createCommentAccount({
          label: body?.label,
          useSharedCampaign: body?.useSharedCampaign !== false
        });
        sendJson(res, 201, { ok: true, account });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return;
    }

    const tcAccMatch = urlPath.match(/^\/api\/threads-comment\/accounts\/([^/]+)$/);
    if (tcAccMatch) {
      const accId = decodeURIComponent(tcAccMatch[1]);
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        try {
          const account = await updateCommentAccount(accId, {
            label: body?.label,
            useSharedCampaign: typeof body?.useSharedCampaign === 'boolean' ? body.useSharedCampaign : undefined
          });
          sendJson(res, 200, { ok: true, account });
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
      if (req.method === 'DELETE') {
        const runningAccountIds = getThreadsCommentRunningAccountIds();
        try {
          const result = await deleteCommentAccount(accId, runningAccountIds);
          sendJson(res, 200, result);
        } catch (err) {
          sendJson(res, 400, { error: err.message });
        }
        return;
      }
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/relogin') {
      const body = await readJsonBody(req).catch(() => ({}));
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const accountId = (body?.accountId || reqUrl.searchParams.get('accountId') || 'default').trim() || 'default';
      let account;
      try {
        account = await getCommentAccountById(accountId);
      } catch (err) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      if (threadsCommentRuns.has(account.id)) {
        sendJson(res, 409, { error: `Tài khoản "${account.label}" đang chạy Auto-Comment. Vui lòng bấm Dừng trước khi đăng nhập lại.` });
        return;
      }
      if (account.profileDir === THREADS_DEFAULT_PROFILE_DIR && channelStates.threads.running) {
        sendJson(res, 409, { error: 'Tab Threads đăng bài đang sử dụng profile mặc định. Vui lòng bấm Dừng trước khi đăng nhập lại.' });
        return;
      }
      const existingCtx = threadsCommentReloginContexts.get(account.id);
      if (existingCtx) {
        try {
          const p = existingCtx.pages()[0];
          if (p) await p.bringToFront();
          sendJson(res, 200, {
            ok: true,
            alreadyOpen: true,
            account,
            message: `Cửa sổ đăng nhập cho "${account.label}" đang mở sẵn. Hãy đăng nhập xong rồi đóng cửa sổ đó.`
          });
          return;
        } catch (_) {
          threadsCommentReloginContexts.delete(account.id);
        }
      }
      const cfg = await loadCommentConfig(account.id).catch(() => ({}));
      fsSync.mkdirSync(account.profileDir, { recursive: true });
      const targetUrl = (cfg.threadsUrl || 'https://www.threads.com/').trim();
      try {
        const ctx = await chromium.launchPersistentContext(account.profileDir, {
          channel: 'chrome',
          headless: false,
          viewport: null
        });
        threadsCommentReloginContexts.set(account.id, ctx);
        ctx.on('close', () => {
          threadsCommentReloginContexts.delete(account.id);
          console.log(`[threads-comment:relogin] Da dong phien dang nhap lai (${account.id}).`);
        });
        const page = ctx.pages()[0] || (await ctx.newPage());
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch((e) => {
          console.error('[threads-comment:relogin] goto loi:', e.message);
        });
        sendJson(res, 200, {
          ok: true,
          account,
          profilePath: account.profileDir,
          url: targetUrl,
          message: `Đã mở cửa sổ Chrome riêng cho "${account.label}". Hãy đăng nhập Threads trên cửa sổ này, xong đóng hoàn toàn cửa sổ đó rồi bấm chạy lại.`
        });
      } catch (err) {
        threadsCommentReloginContexts.delete(account.id);
        sendJson(res, 500, {
          error: `Không mở được trình duyệt cho "${account.label}" (có thể profile đang bị giữ khóa): ${err.message}`
        });
      }
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/threads-comment/status') {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const reqAccId = (reqUrl.searchParams.get('accountId') || 'default').trim() || 'default';
      const accounts = await getCommentAccountsWithStats();
      const account = accounts.find((a) => a.id === reqAccId) || accounts[0];
      const [config, history, todayCount] = await Promise.all([
        loadCommentConfig(account.id),
        readCommentHistory(),
        countTodayComments(account.id)
      ]);
      const runningAccountIds = getThreadsCommentRunningAccountIds();
      const isThisAccountRunning = threadsCommentRuns.has(account.id);
      const anyThreadsCommentRunning = runningAccountIds.length > 0;
      const runningAccountId = runningAccountIds[0] || null;
      const atConcurrencyLimit = !isThisAccountRunning && runningAccountIds.length >= MAX_CONCURRENT_ACCOUNTS;
      const threadsBusy =
        isThisAccountRunning ||
        atConcurrencyLimit ||
        (channelStates.threads.running && account.profileDir === THREADS_DEFAULT_PROFILE_DIR);
      const geminiModels = Array.isArray(config?.aiModelsFallback) && config.aiModelsFallback.length > 0
        ? [...config.aiModelsFallback]
        : [...DEFAULT_GEMINI_MODELS_FALLBACK];
      sendJson(res, 200, {
        account,
        accounts,
        runningAccountId,
        runningAccountIds,
        maxConcurrentAccounts: MAX_CONCURRENT_ACCOUNTS,
        config,
        geminiModels,
        geminiModelStatus: getGeminiModelStatus(account.id),
        history,
        todayCount,
        threadsCommentRunning: isThisAccountRunning,
        anyThreadsCommentRunning,
        threadsBusy,
        progress: getCommentWorkerProgress(account.id),
        liveStatus: getCommentLiveStatus(account.id),
        workerState: getThreadsCommentWorkerStateForAccount(account.id)
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/config') {
      const body = await readJsonBody(req);
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const accountId = (reqUrl.searchParams.get('accountId') || body?.accountId || 'default').trim() || 'default';
      if (body && typeof body === 'object') delete body.accountId;
      if (Array.isArray(body?.commentTemplates)) {
        body.commentTemplates = body.commentTemplates.map((t) =>
          typeof t === 'string' ? { text: t, enabled: true, mediaList: [] } : { ...t, enabled: t?.enabled !== false }
        );
      }
      try {
        const updated = await saveCommentConfig(body, accountId);
        sendJson(res, 200, { ok: true, accountId, config: updated });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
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
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const accountIdFilter = reqUrl.searchParams.get('accountId');
      const history = await readCommentHistory(accountIdFilter);
      sendJson(res, 200, { history });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const rawAccId = (body?.accountId || reqUrl.searchParams.get('accountId') || '').trim();
      const stoppedIds = requestStopThreadsComment(rawAccId || null);
      sendJson(res, 200, {
        ok: true,
        accountId: rawAccId || null,
        stoppedAccountIds: stoppedIds,
        message: rawAccId ? `Đã gửi tín hiệu dừng khẩn cấp cho ${rawAccId}.` : 'Đã gửi tín hiệu dừng khẩn cấp.'
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/threads-comment/run') {
      const body = await readJsonBody(req).catch(() => ({}));
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      const accountId = (body?.accountId || reqUrl.searchParams.get('accountId') || 'default').trim() || 'default';
      let account;
      try {
        account = await getCommentAccountById(accountId);
      } catch (err) {
        sendJson(res, 404, { error: err.message });
        return;
      }
      if (threadsCommentRuns.has(account.id)) {
        sendJson(res, 409, { error: `Tài khoản "${account.label}" đang chạy Auto-Comment rồi.` });
        return;
      }
      if (threadsCommentReloginContexts.has(account.id)) {
        sendJson(res, 409, { error: `Tài khoản "${account.label}" đang mở cửa sổ Đăng nhập lại Threads. Hãy đóng cửa sổ đó trước khi chạy.` });
        return;
      }
      if (threadsCommentRuns.size >= MAX_CONCURRENT_ACCOUNTS) {
        sendJson(res, 409, { error: `Đã đạt giới hạn tối đa ${MAX_CONCURRENT_ACCOUNTS} tài khoản chạy song song. Hãy dừng bớt 1 tài khoản trước.` });
        return;
      }
      const normProfileDir = path.resolve(account.profileDir || THREADS_DEFAULT_PROFILE_DIR).toLowerCase();
      for (const activeRun of threadsCommentRuns.values()) {
        if (activeRun.profileDir === normProfileDir) {
          sendJson(res, 409, { error: `Tài khoản "${account.label}" dùng chung Chrome profile với "${activeRun.accountLabel}" đang chạy.` });
          return;
        }
      }
      if (channelStates.threads.running && account.profileDir === THREADS_DEFAULT_PROFILE_DIR) {
        sendJson(res, 409, { error: 'Tab Threads đăng bài đang sử dụng chung profile mặc định. Vui lòng đợi hoặc bấm Dừng trước.' });
        return;
      }
      const tcCfg = await loadCommentConfig(account.id);
      const enabledTemplates = (Array.isArray(tcCfg?.commentTemplates) ? tcCfg.commentTemplates : []).filter((t) => {
        if (!t) return false;
        if (typeof t === 'string') return t.trim().length > 0;
        if (t.enabled === false) return false;
        return String(t.text || '').trim().length > 0 || (Array.isArray(t.mediaList) && t.mediaList.length > 0);
      });
      if (enabledTemplates.length === 0) {
        sendJson(res, 400, { error: 'Chưa có mẫu comment nào được tích chọn xoay vòng. Vui lòng tích ít nhất 1 mẫu và lưu lại.' });
        return;
      }
      const dryRun = Boolean(body.dryRun);
      const limit = body.limit ? Number(body.limit) : undefined;
      const runState = {
        running: true,
        accountId: account.id,
        accountLabel: account.label,
        profileDir: normProfileDir,
        mode: dryRun ? `THREADS_COMMENT DRY-RUN (${account.label})` : `THREADS_COMMENT REAL (${account.label})`,
        startedAt: new Date().toISOString(),
        lastResult: null,
        lastError: null
      };
      threadsCommentRuns.set(account.id, runState);
      threadsCommentLastStateByAccount.set(account.id, runState);
      syncThreadsCommentChannelState();
      runThreadsAutoComment({ dryRun, limit, accountId: account.id })
        .then((result) => { runState.lastResult = result; })
        .catch((err) => { runState.lastError = err.message; })
        .finally(() => {
          runState.running = false;
          threadsCommentRuns.delete(account.id);
          threadsCommentLastStateByAccount.set(account.id, { ...runState, running: false });
          syncThreadsCommentChannelState();
        });
      sendJson(res, 202, {
        ok: true,
        workerState: runState,
        runningAccountIds: getThreadsCommentRunningAccountIds(),
        maxConcurrentAccounts: MAX_CONCURRENT_ACCOUNTS
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/shopee/stop') {
      const body = await readJsonBody(req).catch(() => ({}));
      const force = Boolean(body && body.force);
      await requestStopShopee(force);
      if (force) {
        channelStates.shopee.running = false;
      }
      sendJson(res, 200, {
        ok: true,
        force,
        running: channelStates.shopee.running,
        message: force
          ? 'Đã bắt buộc dừng Shopee Worker và giải phóng trạng thái.'
          : 'Đã gửi yêu cầu dừng Shopee Worker (chờ hoàn tất bước hiện tại).'
      });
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

    if (req.method === 'GET' && urlPath === '/api/chiaki/config') {
      const config = await loadChiakiConfig();
      sendJson(res, 200, { config, running: chiakiRunning, lastResult: chiakiLastResult, lastError: chiakiLastError });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/config') {
      const body = await readJsonBody(req);
      const config = await saveChiakiConfig(body || {});
      sendJson(res, 200, { ok: true, config });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/chiaki/status') {
      sendJson(res, 200, {
        ...getChiakiStatus(),
        running: chiakiRunning,
        lastResult: chiakiLastResult,
        lastError: chiakiLastError
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/chiaki/queue') {
      const queue = await readChiakiQueue();
      sendJson(res, 200, {
        queue,
        running: chiakiRunning,
        status: getChiakiStatus(),
        lastResult: chiakiLastResult,
        lastError: chiakiLastError
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/scan') {
      const body = await readJsonBody(req);
      if (body && typeof body.videoDir === 'string') {
        await saveChiakiConfig({ videoDir: body.videoDir });
      }
      const result = await buildOrSyncChiakiQueue(body || {});
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/reschedule') {
      const body = await readJsonBody(req);
      const queue = await rescheduleChiakiPendingJobs(body && body.intervalMinutes);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/update-queue') {
      const body = await readJsonBody(req);
      const queue = await updateChiakiQueueItems(body && body.items);
      sendJson(res, 200, { ok: true, queue });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/run') {
      if (chiakiRunning) {
        sendJson(res, 409, { error: 'Chiaki Worker đang chạy.' });
        return;
      }
      const body = await readJsonBody(req);
      const dryRun = Boolean(body && body.dryRun);
      chiakiRunning = true;
      chiakiStartedAt = Date.now();
      chiakiStopRequested = false;
      chiakiLastError = null;
      chiakiLastResult = null;
      runChiakiQueue({ dryRun, shouldStop: () => chiakiStopRequested })
        .then((result) => { chiakiLastResult = result; })
        .catch((err) => { chiakiLastError = err.message || String(err); })
        .finally(() => { chiakiRunning = false; chiakiStartedAt = null; });
      sendJson(res, 200, { ok: true, started: true, dryRun });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/stop') {
      chiakiStopRequested = true;
      sendJson(res, 200, { ok: true, stopping: true });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/open-login') {
      if (chiakiRunning) {
        sendJson(res, 409, { error: 'Chiaki Video Worker đang chạy. Vui lòng dừng worker trước khi đăng nhập lại.' });
        return;
      }
      try {
        const result = await openChiakiReloginSession();
        sendJson(res, 200, result);
      } catch (err) {
        const code = err && err.statusCode ? err.statusCode : 500;
        sendJson(res, code, {
          error: code === 409 ? err.message : 'Không mở được trình duyệt đăng nhập Chiaki Video: ' + err.message
        });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/reset-status') {
      const result = await resetChiakiFailedToPending({ includeStuckRunning: !chiakiRunning });
      const logsDir = path.join(ROOT_DIR, 'logs');
      try {
        const files = await fs.readdir(logsDir);
        for (const f of files) {
          if (f.startsWith('chiaki-error-') && f.endsWith('.png')) {
            await fs.unlink(path.join(logsDir, f)).catch(() => {});
          }
        }
      } catch (_) {}
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/chiaki/reset-failed') {
      if (chiakiRunning) {
        sendJson(res, 409, {
          error: 'Chiaki Video đang chạy, vui lòng bấm Dừng trước khi đưa video lỗi về PENDING.'
        });
        return;
      }
      const result = await resetChiakiFailedToPending({ includeStuckRunning: false });
      sendJson(res, 200, {
        ok: true,
        count: result.resetCount,
        resetCount: result.resetCount,
        items: result.queue
      });
      return;
    }

    // ==================== MOCHI-AUTO ROUTES ====================
    if (req.method === 'GET' && urlPath === '/api/mochi/state') {
      const config = await loadMochiConfig();
      const posts = await readMochiPosts();
      const mediaStats = await getMochiMediaStats(config.mediaDir);
      sendJson(res, 200, {
        ok: true,
        config: sanitizeConfigForUi(config),
        posts,
        worker: getMochiWorkerStatus(),
        scan: getMochiScanStatus(),
        schedule: getMochiScheduleStatus(),
        threadsSchedule: getMochiThreadsStatus(),
        fanpageSchedule: getMochiFanpageStatus(),
        geminiModels: DEFAULT_GEMINI_MODELS_FALLBACK,
        mediaStats
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/config') {
      const body = await readJsonBody(req);
      const saved = await saveMochiConfig(body);
      const mediaStats = await getMochiMediaStats(saved.mediaDir);
      sendJson(res, 200, {
        ok: true,
        config: sanitizeConfigForUi(saved),
        mediaStats
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/login-1688') {
      const result = await openMochiLoginBrowser('1688');
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/login-fb') {
      if (getMochiFanpageStatus().running) {
        sendJson(res, 409, { error: 'Đang chạy lên lịch Fanpage Facebook (dùng chung profile Chrome FB). Vui lòng đợi xong rồi mở Profile Group-FB.' });
        return;
      }
      if (getMochiScanStatus().running) {
        sendJson(res, 409, { error: 'Đang chạy quét shop 1688. Vui lòng đợi hoặc bấm dừng trước khi mở Profile Group-FB.' });
        return;
      }
      if (mochiFanpageProfileOpening || mochiFanpageProfileContext) {
        sendJson(res, 409, { error: 'Cửa sổ Profile Fanpage-FB đang mở (dùng chung chrome_profile_fb). Vui lòng đóng cửa sổ đó trước khi mở Profile Group-FB.' });
        return;
      }
      const result = await openMochiLoginBrowser('fb');
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/open-profile-fanpage') {
      const result = await openMochiFanpageProfileBrowser();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/login-threads') {
      const result = await openMochiThreadsLoginBrowser();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/upload-media') {
      const body = await readJsonBody(req);
      const saved = await saveMochiMediaBase64(body.fileName, body.dataBase64, body.mediaDir);
      sendJson(res, 200, { ok: true, ...saved });
      return;
    }

    if (req.method === 'GET' && urlPath.startsWith('/api/mochi/media/')) {
      const config = await loadMochiConfig();
      const rawName = decodeURIComponent(urlPath.slice('/api/mochi/media/'.length));
      const safeName = path.basename(rawName);
      const filePath = path.join(path.resolve(config.mediaDir), safeName);
      try {
        const buf = await fs.readFile(filePath);
        const ext = path.extname(safeName).toLowerCase();
        const mimeMap = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.bmp': 'image/bmp',
          '.jfif': 'image/jpeg'
        };
        res.writeHead(200, {
          'Content-Type': mimeMap[ext] || 'application/octet-stream',
          'Cache-Control': 'public, max-age=3600'
        });
        res.end(buf);
      } catch (err) {
        sendJson(res, 404, { error: 'Khong tim thay anh Mochi.' });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/cleanup-orphans') {
      const result = await cleanupOrphanMochiMedia();
      const mediaStats = await getMochiMediaStats(result.mediaDir);
      sendJson(res, 200, { ...result, mediaStats });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/ai-content') {
      const body = await readJsonBody(req);
      const result = await generateMochiAiContent(body);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/posts') {
      const body = await readJsonBody(req);
      const post = await upsertMochiPost(body);
      const posts = await readMochiPosts();
      sendJson(res, 200, { ok: true, post, posts });
      return;
    }

    if (req.method === 'DELETE' && urlPath.startsWith('/api/mochi/posts/')) {
      const postId = decodeURIComponent(urlPath.slice('/api/mochi/posts/'.length)).trim();
      const result = await deleteMochiPost(postId);
      if (!result.deleted) {
        sendJson(res, 404, { error: 'Khong tim thay bai dang Mochi de xoa.' });
        return;
      }
      const posts = await readMochiPosts();
      sendJson(res, 200, { ok: true, deleted: true, id: postId, posts });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/post-now') {
      const body = await readJsonBody(req);
      let targetPostId = String(body.postId || '').trim();
      if (!targetPostId && body.post && typeof body.post === 'object') {
        const saved = await upsertMochiPost({ ...body.post, status: 'PENDING' });
        targetPostId = saved.id;
      }
      if (!targetPostId) {
        sendJson(res, 400, { error: 'Thieu postId de dang len Group Facebook Mochi.' });
        return;
      }
      const result = await startMochiPostInBackground(targetPostId);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/mochi/scan-status') {
      sendJson(res, 200, { ok: true, scan: getMochiScanStatus() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/scan-1688') {
      const body = await readJsonBody(req);
      const result = await startMochiScan1688InBackground(body || {});
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/scan-stop') {
      const result = stopMochiScan1688();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/mochi/schedule-status') {
      sendJson(res, 200, { ok: true, schedule: getMochiScheduleStatus() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/schedule-config') {
      const body = await readJsonBody(req);
      try {
        const saved = await saveMochiConfig({
          scheduleDefaultTime: body.scheduleDefaultTime !== undefined ? body.scheduleDefaultTime : body.defaultPostTime,
          windowEndTime: body.windowEndTime !== undefined ? body.windowEndTime : body.scheduleWindowEndTime,
          scheduleMaxPerDay: body.scheduleMaxPerDay !== undefined ? body.scheduleMaxPerDay : body.maxPostsPerDay,
          scheduleIntervalMinutes: body.scheduleIntervalMinutes !== undefined ? body.scheduleIntervalMinutes : body.minGapMinutes,
          scheduleJitterMinutes: body.scheduleJitterMinutes !== undefined ? body.scheduleJitterMinutes : body.jitterMinutes
        });
        sendJson(res, 200, {
          ok: true,
          config: sanitizeConfigForUi(saved)
        });
      } catch (cfgErr) {
        sendJson(res, cfgErr.statusCode || 400, { error: cfgErr.message || 'Cấu hình lịch không hợp lệ.' });
      }
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/queue/push') {
      const body = await readJsonBody(req);
      const postIds = Array.isArray(body && body.postIds) ? body.postIds : [];
      if (!postIds.length) {
        sendJson(res, 400, { error: 'Vui lòng tích chọn ít nhất 1 bài để đẩy lên hàng chờ đăng bài.' });
        return;
      }
      const result = await pushMochiPostsToQueue(postIds, body || {});
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/queue/return-draft') {
      const body = await readJsonBody(req);
      const postId = String((body && body.postId) || '').trim();
      if (!postId) {
        sendJson(res, 400, { error: 'Thiếu postId để đưa bài về lại bảng nháp.' });
        return;
      }
      const result = await returnMochiPostToDraft(postId);
      if (!result.ok) {
        sendJson(res, 404, { error: 'Không tìm thấy bài đăng để bỏ khỏi hàng chờ.' });
        return;
      }
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/auto-schedule') {
      const body = await readJsonBody(req);
      const result = await autoScheduleMochiPosts(body || {});
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/schedule-batch') {
      const result = await startMochiScheduleBatchInBackground();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/schedule-stop') {
      const result = stopMochiScheduleBatch();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/mochi/threads-status') {
      sendJson(res, 200, { ok: true, threadsSchedule: getMochiThreadsStatus() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/threads-schedule-batch') {
      const result = await startMochiThreadsScheduleBatchInBackground();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/threads-schedule-stop') {
      const result = stopMochiThreadsScheduleBatch();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && urlPath === '/api/mochi/fanpage-status') {
      sendJson(res, 200, { ok: true, fanpageSchedule: getMochiFanpageStatus() });
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/fanpage-schedule-batch') {
      const result = await startMochiFanpageScheduleBatchInBackground();
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'POST' && urlPath === '/api/mochi/fanpage-schedule-stop') {
      const result = stopMochiFanpageScheduleBatch();
      sendJson(res, 200, result);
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
    const listenHost = process.env.HOST || (process.platform === 'win32' ? '0.0.0.0' : '127.0.0.1');
    server.listen(port, listenHost, () => {
      console.log(`[ui] Web Dashboard dang chay tai: http://${listenHost === '0.0.0.0' ? 'localhost' : listenHost}:${port} (bind ${listenHost})`);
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
