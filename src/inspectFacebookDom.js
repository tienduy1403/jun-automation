const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString } = require('./queueManager');

const FACEBOOK_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_facebook');
const FACEBOOK_URL = 'https://www.facebook.com/';
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const FACEBOOK_SNAPSHOT_FILE = path.join(LOGS_DIR, 'facebook-dom-snapshot.json');

/**
 * Launch normal Chrome persistent context for Facebook (./chrome_profile_facebook).
 */
async function launchFacebookPersistentContext() {
  fs.mkdirSync(FACEBOOK_PROFILE_DIR, { recursive: true });
  const options = { headless: false, viewport: null };
  try {
    return await chromium.launchPersistentContext(FACEBOOK_PROFILE_DIR, {
      ...options,
      channel: 'chrome'
    });
  } catch {
    return await chromium.launchPersistentContext(FACEBOOK_PROFILE_DIR, options);
  }
}

/**
 * Extract interactive DOM elements from Facebook (composer, file inputs, schedule controls, dialogs).
 */
function extractFacebookFrameDom() {
  const clean = (s, max = 120) => {
    if (!s) return '';
    const t = String(s).replace(/\s+/g, ' ').trim();
    return t.length > max ? `${t.slice(0, max)}...` : t;
  };
  const isVis = (el) => {
    if (!el || !el.isConnected) return false;
    const st = window.getComputedStyle(el);
    if (!st || st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const inputs = Array.from(document.querySelectorAll('input, select')).map((el) => ({
    tag: el.tagName.toLowerCase(),
    type: el.getAttribute('type') || null,
    accept: el.getAttribute('accept') || null,
    multiple: el.hasAttribute('multiple'),
    placeholder: el.getAttribute('placeholder') || null,
    ariaLabel: el.getAttribute('aria-label') || null,
    value: el.value ? clean(el.value, 60) : '',
    visible: isVis(el)
  }));

  const textboxes = Array.from(
    document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')
  ).map((el) => ({
    tag: el.tagName.toLowerCase(),
    role: el.getAttribute('role') || null,
    ariaLabel: el.getAttribute('aria-label') || null,
    placeholder: el.getAttribute('placeholder') || el.getAttribute('aria-placeholder') || null,
    visible: isVis(el)
  }));

  const controls = Array.from(
    document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="radio"], [role="switch"], [role="checkbox"]')
  )
    .filter((el) => isVis(el))
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || 'button',
      text: clean(el.innerText || el.textContent, 80),
      ariaLabel: el.getAttribute('aria-label') || null,
      ariaChecked: el.getAttribute('aria-checked') || null,
      disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true'
    }))
    .filter((c) => c.text || c.ariaLabel);

  const dialogs = Array.from(document.querySelectorAll('[role="dialog"], [role="menu"]'))
    .filter((el) => isVis(el))
    .map((el) => {
      const clone = el.cloneNode(true);
      clone.querySelectorAll('script, style, svg, path').forEach((n) => n.remove());
      return {
        role: el.getAttribute('role'),
        ariaLabel: el.getAttribute('aria-label') || null,
        htmlSnippet: clean(clone.outerHTML, 4000)
      };
    });

  return {
    frameUrl: window.location.href,
    inputs,
    textboxes,
    controls,
    dialogs
  };
}

/**
 * Open Chrome with ./chrome_profile_facebook and capture multi-step DOM snapshots to logs/facebook-dom-snapshot.json.
 */
async function runFacebookDomInspector() {
  console.log(`[inspect-facebook] Dang mo Chrome voi profile rieng: ${FACEBOOK_PROFILE_DIR}`);
  console.log(`[inspect-facebook] URL muc tieu: ${FACEBOOK_URL}`);

  const context = await launchFacebookPersistentContext();
  const snapshots = [];
  let stepCounter = 0;
  let browserClosed = false;

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = (promptText) =>
    new Promise((resolve) => {
      if (browserClosed) return resolve(null);
      const onClose = () => resolve(null);
      rl.once('close', onClose);
      rl.question(promptText, (ans) => {
        rl.removeListener('close', onClose);
        resolve(ans);
      });
    });

  context.on('close', () => {
    browserClosed = true;
    rl.close();
  });

  console.log('\n=== HUONG DAN CHUP DOM FACEBOOK (CHE DO CHUYEN NGHIEP) ===');
  console.log('1. Dang nhap Facebook va vao Trang ca nhan (Professional Mode).');
  console.log('2. Thao tac tung buoc: mo khung tao bai -> chon anh/video -> bam Tiep -> mo Len lich (Schedule) -> chon Ngay/Gio.');
  console.log('3. O moi buoc, quay lai Terminal nhan Enter (hoac nhap ten buoc) de chup DOM.');
  console.log('4. Go "q" (hoac Ctrl+C) de luu logs/facebook-dom-snapshot.json va thoat.\n');

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(FACEBOOK_URL, { waitUntil: 'domcontentloaded' });

    while (!browserClosed) {
      const input = await ask(`[Facebook Buoc ${stepCounter + 1}] Nhan Enter de chup DOM | Go "q" de luu & thoat: `);
      if (browserClosed || input === null) break;
      const trimmed = input.trim();
      if (['q', 'quit', 'done', 'exit'].includes(trimmed.toLowerCase())) break;

      stepCounter += 1;
      const label = trimmed || `Facebook Buoc ${stepCounter}`;
      const pages = context.pages();
      const activePage = pages[pages.length - 1];
      const data = await activePage.evaluate(extractFacebookFrameDom);

      snapshots.push({
        step: stepCounter,
        label,
        capturedAt: toLocalISOString(new Date()),
        url: activePage.url(),
        title: await activePage.title().catch(() => ''),
        ...data
      });

      console.log(
        `[inspect-facebook] Da chup "${label}" -> ${data.inputs.length} inputs, ${data.textboxes.length} textboxes, ${data.controls.length} controls, ${data.dialogs.length} dialogs.`
      );
    }
  } finally {
    rl.close();
    await fsp.mkdir(LOGS_DIR, { recursive: true });
    await fsp.writeFile(FACEBOOK_SNAPSHOT_FILE, JSON.stringify(snapshots, null, 2) + '\n', 'utf8');
    console.log(`[inspect-facebook] Da luu ${snapshots.length} snapshot vao: ${FACEBOOK_SNAPSHOT_FILE}`);
    await context.close().catch(() => {});
  }
}

if (require.main === module) {
  runFacebookDomInspector().catch((err) => {
    console.error(`[inspect-facebook] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  FACEBOOK_PROFILE_DIR,
  FACEBOOK_SNAPSHOT_FILE,
  launchFacebookPersistentContext,
  runFacebookDomInspector
};
