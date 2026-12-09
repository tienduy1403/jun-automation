const { buildOrSyncQueue, readQueue } = require('./queueManager');
const { runShopeeQueue } = require('./shopeeWorker');
const { startRecording } = require('./recordShopee');
const { runDomInspector } = require('./inspectShopeeDom');
const { startWebServer } = require('./webServer');
const { reconcileShopeeQueue } = require('./reconcileShopee');
const { runThreadsDomInspector } = require('./inspectThreadsDom');
const { runFacebookDomInspector } = require('./inspectFacebookDom');
const { buildOrSyncFacebookQueue, readFacebookQueue } = require('./facebookQueueManager');
const { runFacebookQueue } = require('./facebookWorker');
const { runInstagramDomInspector } = require('./inspectInstagramDom');
const { buildOrSyncInstagramQueue, readInstagramQueue } = require('./instagramQueueManager');
const { runInstagramQueue } = require('./instagramWorker');
const { buildOrSyncYoutubeQueue } = require('./youtubeQueueManager');
const { runYoutubeLogin, runYoutubeQueue } = require('./youtubeWorker');
const { runThreadsAutoComment } = require('./threadsCommentWorker');
const { buildOrSyncThreadsQueue, readThreadsQueue } = require('./threadsQueueManager');
const { runThreadsQueue } = require('./threadsWorker');

function printUsage() {
  console.log('Su dung: node src/index.js <lenh>');
  console.log('Cac lenh ho tro:');
  console.log('  scan    Quet input_videos/ va chia lich vao data/queue.json');
  console.log('  run          Chay cac job PENDING (--dry-run, --limit <n>)');
  console.log('  status       Xem thong ke tien do hang doi (PENDING, DONE, FAILED)');
  console.log('  record       Mo trinh duyet voi profile rieng va Playwright Inspector de ghi mau');
  console.log('  inspect-dom  Mo Chrome thuong (khong lag) va chup cau truc DOM qua Terminal');
  console.log('  ui           Mo Web Dashboard quan ly hang doi tai http://localhost:3456');
  console.log('  reconcile        Doi soat trang Quan ly Video Shopee va khoi phuc job DONE ao');
  console.log('  inspect-threads  Mo Chrome thuong voi profile Threads de chup cau truc DOM');
  console.log('  threads:scan     Quet mediaInputDir va chia lich vao data/threads-queue.json');
  console.log('  threads:run      Chay cac job Threads PENDING (--dry-run, --limit <n>)');
  console.log('  threads:status    Xem thong ke hang doi Threads');
  console.log('  inspect-facebook  Mo Chrome thuong voi profile Facebook de chup cau truc DOM');
  console.log('  facebook:scan     Quet mediaInputDir va chia lich vao data/facebook-queue.json');
  console.log('  facebook:run      Chay cac job Facebook PENDING (--dry-run, --limit <n>)');
  console.log('  facebook:status    Xem thong ke hang doi Facebook');
  console.log('  inspect-instagram  Mo Chrome thuong voi profile Instagram de chup cau truc DOM');
  console.log('  instagram:scan     Quet mediaInputDir va chia lich vao data/instagram-queue.json');
  console.log('  instagram:run      Chay cac job Instagram PENDING (--dry-run, --limit <n>)');
  console.log('  instagram:status   Xem thong ke hang doi Instagram');
  console.log('  youtube:login      Mo Chrome voi profile YouTube de dang nhap YouTube Studio');
  console.log('  youtube:scan       Quet mediaInputDir va chia lich vao data/youtube-queue.json');
  console.log('  youtube:run        Chay cac job YouTube PENDING (--dry-run, --limit <n>)');
  console.log('  threads:comment    Di comment dao Threads (--dry-run, --limit <n>)');
}

async function handleScan() {
  const { queue, addedCount, totalCount } = await buildOrSyncQueue();
  console.log(`[scan] Da them ${addedCount} video moi. Tong so job trong hang doi: ${totalCount}.`);

  if (queue.length === 0) {
    console.log('[scan] Thu muc input_videos/ chua co file .mp4 hoac .mov nao.');
    return;
  }

  const summary = queue.map((job, idx) => ({
    '#': idx + 1,
    file: job.fileName,
    status: job.status,
    scheduledAt: job.scheduledAt,
    products: Array.isArray(job.fixedProducts) ? job.fixedProducts.join(', ') : ''
  }));
  console.table(summary);
}

async function handleStatus() {
  const queue = await readQueue();
  const counts = {
    PENDING: 0,
    DONE: 0,
    FAILED: 0
  };

  for (const job of queue) {
    if (Object.prototype.hasOwnProperty.call(counts, job.status)) {
      counts[job.status] += 1;
    } else {
      counts[job.status] = (counts[job.status] || 0) + 1;
    }
  }

  console.log(`[status] Tong so job: ${queue.length}`);
  console.log(`  PENDING : ${counts.PENDING}`);
  console.log(`  DONE    : ${counts.DONE}`);
  console.log(`  FAILED  : ${counts.FAILED}`);
}

function parseRunArgs(args) {
  const dryRun = args.includes('--dry-run');
  let limit;
  const limitIdx = args.indexOf('--limit');
  if (limitIdx !== -1 && args[limitIdx + 1]) {
    const parsed = Number(args[limitIdx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) {
      limit = parsed;
    }
  }
  return { dryRun, limit };
}

async function handleRun(args) {
  const options = parseRunArgs(args);
  const result = await runShopeeQueue(options);
  if (result.failed > 0 || result.circuitBroken) {
    process.exitCode = 1;
  }
}

async function main() {
  const command = process.argv[2];

  switch (command) {
    case 'scan':
      await handleScan();
      break;
    case 'run':
      await handleRun(process.argv.slice(3));
      break;
    case 'status':
      await handleStatus();
      break;
    case 'record':
      await startRecording();
      break;
    case 'inspect-dom':
      await runDomInspector();
      break;
    case 'ui':
      await startWebServer();
      break;
    case 'reconcile':
      await reconcileShopeeQueue();
      break;
    case 'inspect-threads':
      await runThreadsDomInspector();
      break;
    case 'inspect-facebook':
      await runFacebookDomInspector();
      break;
    case 'facebook:scan': {
      const res = await buildOrSyncFacebookQueue();
      console.log(`[facebook:scan] Da them ${res.addedCount} video moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'facebook:status': {
      const q = await readFacebookQueue();
      const c = { PENDING: 0, DONE: 0, FAILED: 0 };
      q.forEach((j) => { c[j.status] = (c[j.status] || 0) + 1; });
      console.log(`[facebook:status] Tong: ${q.length} | PENDING: ${c.PENDING} | DONE: ${c.DONE} | FAILED: ${c.FAILED}`);
      break;
    }
    case 'facebook:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runFacebookQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'inspect-instagram':
      await runInstagramDomInspector();
      break;
    case 'youtube:login':
      await runYoutubeLogin();
      break;
    case 'youtube:scan': {
      const res = await buildOrSyncYoutubeQueue();
      console.log(`[youtube:scan] Da them ${res.addedCount} video moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'youtube:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runYoutubeQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'instagram:scan': {
      const res = await buildOrSyncInstagramQueue();
      console.log(`[instagram:scan] Da them ${res.addedCount} file moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'instagram:status': {
      const q = await readInstagramQueue();
      const c = { PENDING: 0, DONE: 0, FAILED: 0 };
      q.forEach((j) => { c[j.status] = (c[j.status] || 0) + 1; });
      console.log(`[instagram:status] Tong: ${q.length} | PENDING: ${c.PENDING} | DONE: ${c.DONE} | FAILED: ${c.FAILED}`);
      break;
    }
    case 'instagram:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runInstagramQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:scan': {
      const res = await buildOrSyncThreadsQueue();
      console.log(`[threads:scan] Da them ${res.addedCount} file moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'threads:status': {
      const q = await readThreadsQueue();
      const c = { PENDING: 0, DONE: 0, FAILED: 0 };
      q.forEach((j) => { c[j.status] = (c[j.status] || 0) + 1; });
      console.log(`[threads:status] Tong: ${q.length} | PENDING: ${c.PENDING} | DONE: ${c.DONE} | FAILED: ${c.FAILED}`);
      break;
    }
    case 'threads:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'inspect-instagram':
      await runInstagramDomInspector();
      break;
    case 'youtube:login':
      await runYoutubeLogin();
      break;
    case 'youtube:scan': {
      const res = await buildOrSyncYoutubeQueue();
      console.log(`[youtube:scan] Da them ${res.addedCount} video moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'youtube:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runYoutubeQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'instagram:scan': {
      const res = await buildOrSyncInstagramQueue();
      console.log(`[instagram:scan] Da them ${res.addedCount} file moi. Tong: ${res.totalCount}.`);
      break;
    }
    case 'instagram:status': {
      const q = await readInstagramQueue();
      const c = { PENDING: 0, DONE: 0, FAILED: 0 };
      q.forEach((j) => { c[j.status] = (c[j.status] || 0) + 1; });
      console.log(`[instagram:status] Tong: ${q.length} | PENDING: ${c.PENDING} | DONE: ${c.DONE} | FAILED: ${c.FAILED}`);
      break;
    }
    case 'instagram:run': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runInstagramQueue(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    case 'threads:comment': {
      const opts = parseRunArgs(process.argv.slice(3));
      const res = await runThreadsAutoComment(opts);
      if (res.failed > 0 || res.circuitBroken) process.exitCode = 1;
      break;
    }
    default:
      printUsage();
      if (command && command !== '--help' && command !== '-h') {
        process.exitCode = 1;
      }
      break;
  }
}

main().catch((err) => {
  console.error(`[CLI] Loi nghiem trong: ${err.message}`);
  process.exit(1);
});
