const fs = require('fs/promises');
const {
  QUEUE_FILE,
  loadCampaignConfig,
  readQueue,
  toLocalISOString
} = require('./queueManager');
const { launchShopeePersistentContext } = require('./recordShopee');

const DEFAULT_VIDEO_LIST_URL = 'https://banhang.shopee.vn/creator-center/video-upload/list';

/**
 * Format ISO timestamp in Vietnam timezone (+07:00) as "HH:mm DD-MM-YYYY".
 */
function toVnScheduleKey(isoStr) {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return null;
  const vn = new Date(d.getTime() + 7 * 60 * 60 * 1000);
  const hh = String(vn.getUTCHours()).padStart(2, '0');
  const min = String(vn.getUTCMinutes()).padStart(2, '0');
  const dd = String(vn.getUTCDate()).padStart(2, '0');
  const mm = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = vn.getUTCFullYear();
  return `${hh}:${min} ${dd}-${mm}-${yyyy}`;
}

/**
 * Extract "HH:mm DD-MM-YYYY" from a table row text.
 */
function extractScheduleKeyFromRow(text) {
  if (!text) return null;
  const m1 = text.match(/(\d{2}:\d{2})\s+(\d{2}-\d{2}-\d{4})/);
  if (m1) return `${m1[1]} ${m1[2]}`;
  const m2 = text.match(/(\d{2}-\d{2}-\d{4})\s+(\d{2}:\d{2})/);
  if (m2) return `${m2[2]} ${m2[1]}`;
  return null;
}

/**
 * Open Shopee Creator Center Video Management page, collect all "Đã lên lịch"
 * timestamps, and revert any false-DONE jobs in data/queue.json back to PENDING.
 */
async function reconcileShopeeQueue() {
  const campaign = await loadCampaignConfig();
  const listUrl =
    campaign.shopeeUploadUrl && campaign.shopeeUploadUrl.includes('/video-upload/upload')
      ? campaign.shopeeUploadUrl.replace('/video-upload/upload', '/video-upload/list')
      : DEFAULT_VIDEO_LIST_URL;

  console.log(`[reconcile] Dang mo trang Quan ly Video: ${listUrl}`);
  const context = await launchShopeePersistentContext({ headless: false });
  const shopeeScheduledKeys = [];

  try {
    const page = await context.newPage();
    await page.goto(listUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3000);

    const currentUrl = page.url();
    if (/signin|login|passport\.shopee/i.test(currentUrl)) {
      throw new Error(`CHUA_DANG_NHAP: Trinh duyet bi chuyen huong toi ${currentUrl}`);
    }

    // Quet cac trang (toi da 10 trang)
    for (let pageNum = 1; pageNum <= 10; pageNum += 1) {
      await page.waitForTimeout(1500);
      const rowsText = await page.evaluate(() => {
        const rows = Array.from(document.querySelectorAll('tr, [class*="table-row"], [class*="video-item"]'));
        return rows.map((r) => r.innerText || '');
      });

      for (const text of rowsText) {
        if (/Đã lên lịch/i.test(text)) {
          const key = extractScheduleKeyFromRow(text);
          if (key) {
            shopeeScheduledKeys.push(key);
          }
        }
      }

      const nextBtn = page
        .locator('button.eds-pager__btn-next:not([disabled]), [aria-label="Next"]:not([disabled])')
        .first();
      if ((await nextBtn.count()) > 0 && (await nextBtn.isEnabled().catch(() => false))) {
        await nextBtn.click();
      } else {
        break;
      }
    }
  } finally {
    await context.close().catch(() => {});
  }

  console.log(`[reconcile] Tim thay ${shopeeScheduledKeys.length} video "Da len lich" tren Shopee:`, shopeeScheduledKeys);

  const queue = await readQueue();
  const availableKeys = [...shopeeScheduledKeys];
  const confirmedDone = [];
  const revertedToPending = [];
  const nowIso = toLocalISOString(new Date());

  const nextQueue = queue.map((job) => {
    if (job.status !== 'DONE') {
      return job;
    }

    const jobKey = toVnScheduleKey(job.scheduledAt);
    const matchIdx = jobKey ? availableKeys.indexOf(jobKey) : -1;

    if (matchIdx !== -1) {
      availableKeys.splice(matchIdx, 1);
      confirmedDone.push(job.id);
      return job;
    }

    revertedToPending.push(job.id);
    return {
      ...job,
      status: 'PENDING',
      archivedAt: null,
      error: 'KHOI_PHUC_TU_DONE_AO: Khong tim thay video "Da len lich" tren Shopee',
      updatedAt: nowIso
    };
  });

  await fs.writeFile(QUEUE_FILE, JSON.stringify(nextQueue, null, 2) + '\n', 'utf8');

  console.log(`[reconcile] Ket qua doi soat:`);
  console.log(`  - Video "Da len lich" tren Shopee : ${shopeeScheduledKeys.length}`);
  console.log(`  - Job xac nhan DONE that         : ${confirmedDone.length}`);
  console.log(`  - Job khoi phuc DONE -> PENDING  : ${revertedToPending.length}`, revertedToPending);

  return {
    shopeeCount: shopeeScheduledKeys.length,
    confirmedDone,
    revertedToPending
  };
}

if (require.main === module) {
  reconcileShopeeQueue().catch((err) => {
    console.error(`[reconcile] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  reconcileShopeeQueue
};
