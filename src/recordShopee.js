const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { ROOT_DIR, loadCampaignConfig } = require('./queueManager');

const PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_shopee');
const DEFAULT_SHOPEE_URL = 'https://banhang.shopee.vn';

/**
 * Launch a persistent browser context using ./chrome_profile_shopee.
 * Prefers system Chrome (channel: 'chrome') and falls back to Playwright Chromium.
 */
async function launchShopeePersistentContext({ headless = false } = {}) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });

  const launchOptions = {
    headless,
    viewport: null
  };

  try {
    return await chromium.launchPersistentContext(PROFILE_DIR, {
      ...launchOptions,
      channel: 'chrome'
    });
  } catch (chromeErr) {
    const msg = chromeErr && chromeErr.message ? chromeErr.message : String(chromeErr);
    if (/Singleton|in use|lock/i.test(msg)) {
      throw new Error(
        `Profile ${PROFILE_DIR} dang bi khoa boi mot tien trinh trinh duyet khac. Vui long dong trinh duyet do roi thu lai. Chi tiet: ${msg}`
      );
    }

    // Fallback to bundled Chromium if system Chrome is unavailable
    try {
      return await chromium.launchPersistentContext(PROFILE_DIR, launchOptions);
    } catch (chromiumErr) {
      const cMsg = chromiumErr && chromiumErr.message ? chromiumErr.message : String(chromiumErr);
      if (/Singleton|in use|lock/i.test(cMsg)) {
        throw new Error(
          `Profile ${PROFILE_DIR} dang bi khoa boi mot tien trinh trinh duyet khac. Vui long dong trinh duyet do roi thu lai. Chi tiet: ${cMsg}`
        );
      }
      throw new Error(
        `Khong the khoi chay trinh duyet voi profile ${PROFILE_DIR}. Chrome loi: ${msg} | Chromium loi: ${cMsg}`
      );
    }
  }
}

/**
 * Open Playwright Inspector with persistent profile so the user can log in
 * to Shopee and record upload/schedule actions.
 */
async function startRecording() {
  const campaign = await loadCampaignConfig();
  const targetUrl =
    campaign.shopeeUploadUrl && campaign.shopeeUploadUrl.trim()
      ? campaign.shopeeUploadUrl.trim()
      : DEFAULT_SHOPEE_URL;

  console.log(`[record] Dang mo trinh duyet voi profile tach biet: ${PROFILE_DIR}`);
  console.log(`[record] URL muc tieu: ${targetUrl}`);
  console.log('[record] Hay dang nhap Shopee va bam nut Record trong Playwright Inspector de ghi mau.');

  const context = await launchShopeePersistentContext({ headless: false });

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });
    await page.pause();

    // Keep alive until user closes the browser window
    await new Promise((resolve) => {
      context.on('close', resolve);
    });
  } finally {
    await context.close().catch(() => {});
  }
}

if (require.main === module) {
  startRecording().catch((err) => {
    console.error(`[record] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  PROFILE_DIR,
  DEFAULT_SHOPEE_URL,
  launchShopeePersistentContext,
  startRecording
};
