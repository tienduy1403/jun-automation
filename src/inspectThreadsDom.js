const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { chromium } = require('playwright');
const { ROOT_DIR, toLocalISOString } = require('./queueManager');

const THREADS_PROFILE_DIR = path.join(ROOT_DIR, 'chrome_profile_threads');
const THREADS_URL = 'https://www.threads.net';
const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const THREADS_SNAPSHOT_FILE = path.join(LOGS_DIR, 'threads-dom-snapshot.json');

/**
 * Launch normal Chrome persistent context for Threads (./chrome_profile_threads).
 */
async function launchThreadsPersistentContext() {
  fs.mkdirSync(THREADS_PROFILE_DIR, { recursive: true });
  const options = { headless: false, viewport: null };
  try {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, {
      ...options,
      channel: 'chrome'
    });
  } catch {
    return await chromium.launchPersistentContext(THREADS_PROFILE_DIR, options);
  }
}

/**
 * Extract interactive DOM elements from Threads (composer, file inputs, menus, dialogs).
 */
function extractThreadsFrameDom() {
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

  const inputs = Array.from(document.querySelectorAll('input')).map((el) => ({
    type: el.getAttribute('type') || 'text',
    accept: el.getAttribute('accept') || null,
    multiple: el.hasAttribute('multiple'),
    placeholder: el.getAttribute('placeholder') || null,
    ariaLabel: el.getAttribute('aria-label') || null,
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
    document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="switch"], [role="checkbox"]')
  )
    .filter((el) => isVis(el))
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || 'button',
      text: clean(el.innerText || el.textContent, 80),
      ariaLabel: el.getAttribute('aria-label') || null,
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
 * Open Chrome with ./chrome_profile_threads and capture multi-step DOM snapshots to logs/threads-dom-snapshot.json.
 */
async function runThreadsDomInspector() {
  console.log(`[inspect-threads] Dang mo Chrome voi profile rieng: ${THREADS_PROFILE_DIR}`);
  console.log(`[inspect-threads] URL muc tieu: ${THREADS_URL}`);

  const context = await launchThreadsPersistentContext();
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

  console.log('\n=== HUONG DAN CHUP DOM THREADS ===');
  console.log('1. Dang nhap Threads, mo khung soan bai (New thread), tai thu 1 anh/video, mo menu (...) / Schedule.');
  console.log('2. Quay lai Terminal, nhan Enter (hoac nhap ten buoc) de chup DOM.');
  console.log('3. Go "done" (hoac Ctrl+C) de luu logs/threads-dom-snapshot.json va thoat.\n');

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(THREADS_URL, { waitUntil: 'domcontentloaded' });

    while (!browserClosed) {
      const input = await ask(`[Threads Buoc ${stepCounter + 1}] Nhan Enter de chup DOM | Go "done" de luu & thoat: `);
      if (browserClosed || input === null) break;
      const trimmed = input.trim();
      if (['done', 'exit', 'q'].includes(trimmed.toLowerCase())) break;

      stepCounter += 1;
      const label = trimmed || `Threads Buoc ${stepCounter}`;
      const pages = context.pages();
      const activePage = pages[pages.length - 1];
      const data = await activePage.evaluate(extractThreadsFrameDom);

      snapshots.push({
        step: stepCounter,
        label,
        capturedAt: toLocalISOString(new Date()),
        url: activePage.url(),
        title: await activePage.title().catch(() => ''),
        ...data
      });

      console.log(
        `[inspect-threads] Da chup "${label}" -> ${data.inputs.length} inputs, ${data.textboxes.length} textboxes, ${data.controls.length} controls, ${data.dialogs.length} dialogs.`
      );
    }
  } finally {
    rl.close();
    await fsp.mkdir(LOGS_DIR, { recursive: true });
    await fsp.writeFile(THREADS_SNAPSHOT_FILE, JSON.stringify(snapshots, null, 2) + '\n', 'utf8');
    console.log(`[inspect-threads] Da luu ${snapshots.length} snapshot vao: ${THREADS_SNAPSHOT_FILE}`);
    await context.close().catch(() => {});
  }
}

if (require.main === module) {
  runThreadsDomInspector().catch((err) => {
    console.error(`[inspect-threads] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  THREADS_PROFILE_DIR,
  THREADS_SNAPSHOT_FILE,
  runThreadsDomInspector
};
