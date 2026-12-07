const fs = require('fs/promises');
const path = require('path');
const readline = require('readline');
const { ROOT_DIR, loadCampaignConfig, toLocalISOString } = require('./queueManager');
const { launchShopeePersistentContext, DEFAULT_SHOPEE_URL } = require('./recordShopee');

const LOGS_DIR = path.join(ROOT_DIR, 'logs');
const SNAPSHOT_FILE = path.join(LOGS_DIR, 'shopee-dom-snapshot.json');
const MAX_JSON_BYTES = 480 * 1024; // Keep well under 500KB

/**
 * Function executed inside the browser frame context to extract clean,
 * lightweight interactive DOM metadata.
 */
function extractFrameDomSnapshot() {
  const MAX_TEXT = 120;
  const MAX_HTML = 6000;

  function cleanText(str, maxLen = MAX_TEXT) {
    if (!str) return '';
    const collapsed = String(str).replace(/\s+/g, ' ').trim();
    return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen)}...` : collapsed;
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const style = window.getComputedStyle(el);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  const MODAL_SELECTOR = [
    '[role="dialog"]',
    '[role="alertdialog"]',
    '[aria-modal="true"]',
    '.shopee-modal',
    '.eds-modal',
    '.eds-drawer',
    '.eds-popover',
    '[class*="modal"]',
    '[class*="drawer"]',
    '[class*="dialog"]'
  ].join(', ');

  function isInsideModal(el) {
    return Boolean(el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"], .shopee-modal, .eds-modal, .eds-drawer, .eds-popover'));
  }

  function buildSuggestedSelector(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role');
    const ariaLabel = cleanText(el.getAttribute('aria-label'), 60);
    const placeholder = cleanText(el.getAttribute('placeholder'), 60);
    const text = cleanText(el.innerText || el.textContent, 50);

    // Priority 1: role / text / placeholder
    if (role && text) {
      return `role=${role}[name="${text.replace(/"/g, '\\"')}"]`;
    }
    if (tag === 'button' && text) {
      return `role=button[name="${text.replace(/"/g, '\\"')}"]`;
    }
    if (ariaLabel) {
      return `${tag}[aria-label="${ariaLabel.replace(/"/g, '\\"')}"]`;
    }
    if (placeholder) {
      return `${tag}[placeholder="${placeholder.replace(/"/g, '\\"')}"]`;
    }
    if (el.id) {
      return `#${el.id}`;
    }
    const name = el.getAttribute('name');
    if (name) {
      return `${tag}[name="${name.replace(/"/g, '\\"')}"]`;
    }
    if (tag === 'input' && el.getAttribute('type')) {
      const type = el.getAttribute('type');
      const accept = el.getAttribute('accept');
      return accept ? `input[type="${type}"][accept="${accept}"]` : `input[type="${type}"]`;
    }
    // Fallback: CSS class
    const cls = typeof el.className === 'string'
      ? el.className.trim().split(/\s+/).filter(Boolean).slice(0, 3).join('.')
      : '';
    return cls ? `${tag}.${cls}` : tag;
  }

  function sanitizeHtmlSnippet(rootEl) {
    const clone = rootEl.cloneNode(true);
    clone.querySelectorAll('script, style, svg, path, noscript, link').forEach((node) => node.remove());
    const html = clone.outerHTML.replace(/\s+/g, ' ').trim();
    return html.length > MAX_HTML ? `${html.slice(0, MAX_HTML)}...` : html;
  }

  const inputs = Array.from(document.querySelectorAll('input')).map((el) => ({
    type: el.getAttribute('type') || 'text',
    multiple: el.hasAttribute('multiple'),
    accept: el.getAttribute('accept') || null,
    placeholder: el.getAttribute('placeholder') || null,
    name: el.getAttribute('name') || null,
    id: el.id || null,
    ariaLabel: el.getAttribute('aria-label') || null,
    className: typeof el.className === 'string' ? cleanText(el.className, 120) : '',
    visible: isVisible(el),
    suggestedSelector: buildSuggestedSelector(el)
  }));

  const textInputs = Array.from(
    document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""]')
  ).map((el) => {
    const parentText = el.parentElement ? cleanText(el.parentElement.innerText, 120) : '';
    return {
      tag: el.tagName.toLowerCase(),
      placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || null,
      ariaLabel: el.getAttribute('aria-label') || null,
      id: el.id || null,
      className: typeof el.className === 'string' ? cleanText(el.className, 120) : '',
      surroundingText: parentText,
      visible: isVisible(el),
      suggestedSelector: buildSuggestedSelector(el)
    };
  });

  const interactiveSelector = 'button, [role="button"], [role="switch"], [role="checkbox"], [role="combobox"], [role="tab"]';
  const buttonsAndControls = Array.from(document.querySelectorAll(interactiveSelector))
    .filter((el) => isVisible(el) || isInsideModal(el))
    .map((el) => ({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || (el.tagName.toLowerCase() === 'button' ? 'button' : null),
      text: cleanText(el.innerText || el.textContent, 80),
      ariaLabel: el.getAttribute('aria-label') || null,
      disabled: el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true',
      ariaChecked: el.getAttribute('aria-checked') || null,
      className: typeof el.className === 'string' ? cleanText(el.className, 120) : '',
      inModal: isInsideModal(el),
      suggestedSelector: buildSuggestedSelector(el)
    }));

  const seenModals = new Set();
  const modals = [];
  for (const el of document.querySelectorAll(MODAL_SELECTOR)) {
    if (!isVisible(el)) continue;
    if (seenModals.has(el)) continue;
    // Skip nested modal elements if an ancestor modal is already captured
    let hasModalAncestor = false;
    for (const captured of seenModals) {
      if (captured.contains(el)) {
        hasModalAncestor = true;
        break;
      }
    }
    if (hasModalAncestor) continue;
    seenModals.add(el);

    modals.push({
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || null,
      ariaLabel: el.getAttribute('aria-label') || null,
      className: typeof el.className === 'string' ? cleanText(el.className, 120) : '',
      htmlSnippet: sanitizeHtmlSnippet(el)
    });
  }

  return {
    frameUrl: window.location.href,
    inputs,
    textInputs,
    buttonsAndControls,
    modals
  };
}

/**
 * Capture DOM snapshot across the active page and its frames.
 */
async function capturePageSnapshot(context, stepIndex, stepLabel) {
  const pages = context.pages();
  const activePage = pages[pages.length - 1];
  if (!activePage || activePage.isClosed()) {
    throw new Error('Khong tim thay tab trinh duyet nao dang mo.');
  }

  const url = activePage.url();
  const title = await activePage.title().catch(() => '');
  const framesData = [];

  for (const frame of activePage.frames()) {
    const frameUrl = frame.url();
    if (!frameUrl || frameUrl === 'about:blank') continue;
    try {
      const data = await frame.evaluate(extractFrameDomSnapshot);
      framesData.push({
        isMainFrame: frame === activePage.mainFrame(),
        frameName: frame.name() || null,
        ...data
      });
    } catch (err) {
      framesData.push({
        isMainFrame: frame === activePage.mainFrame(),
        frameUrl,
        error: `Khong the doc DOM frame: ${err.message}`
      });
    }
  }

  return {
    step: stepIndex,
    label: stepLabel,
    capturedAt: toLocalISOString(new Date()),
    url,
    title,
    frames: framesData
  };
}

/**
 * Serialize snapshots to logs/shopee-dom-snapshot.json, enforcing < 500KB limit.
 */
async function saveSnapshots(snapshots) {
  await fs.mkdir(LOGS_DIR, { recursive: true });
  let json = JSON.stringify(snapshots, null, 2) + '\n';

  if (Buffer.byteLength(json, 'utf8') > MAX_JSON_BYTES) {
    // Trim modal htmlSnippets if total payload exceeds safety cap
    const trimmed = snapshots.map((snap) => ({
      ...snap,
      frames: (snap.frames || []).map((f) => ({
        ...f,
        modals: (f.modals || []).map((m) => ({
          ...m,
          htmlSnippet: m.htmlSnippet ? `${m.htmlSnippet.slice(0, 1500)}... [truncated]` : ''
        }))
      }))
    }));
    json = JSON.stringify(trimmed, null, 2) + '\n';
  }

  await fs.writeFile(SNAPSHOT_FILE, json, 'utf8');
  return SNAPSHOT_FILE;
}

/**
 * Open normal persistent Chrome (without Playwright Inspector / page.pause)
 * and let the user press Enter in Terminal to capture multi-step DOM snapshots.
 */
async function runDomInspector() {
  const campaign = await loadCampaignConfig();
  const targetUrl =
    campaign.shopeeUploadUrl && campaign.shopeeUploadUrl.trim()
      ? campaign.shopeeUploadUrl.trim()
      : DEFAULT_SHOPEE_URL;

  console.log('[inspect-dom] Dang mo Chrome thuong (khong dung Playwright Inspector)...');
  console.log(`[inspect-dom] URL muc tieu: ${targetUrl}`);

  const context = await launchShopeePersistentContext({ headless: false });
  const snapshots = [];
  let stepCounter = 0;

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  const ask = (promptText) =>
    new Promise((resolve) => {
      if (browserClosed) {
        resolve(null);
        return;
      }
      const onClose = () => resolve(null);
      rl.once('close', onClose);
      rl.question(promptText, (answer) => {
        rl.removeListener('close', onClose);
        resolve(answer);
      });
    });

  console.log('\n=== HUONG DAN CHUP DOM SHOPEE ===');
  console.log('1. Thao tac muot ma tren cua so Chrome toi man hinh can lay mau');
  console.log('   (VD: Buoc 1 trang chon video; Buoc 2 sau khi upload & bat hen gio; Buoc 3 popup Them san pham).');
  console.log('2. Quay lai Terminal, nhap ten buoc (hoac bam Enter) de chup snapshot DOM.');
  console.log('3. Go "done" (hoac Ctrl+C) de luu file logs/shopee-dom-snapshot.json va thoat.\n');

  let browserClosed = false;
  context.on('close', () => {
    browserClosed = true;
    rl.close();
  });

  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(targetUrl, { waitUntil: 'domcontentloaded' });

    while (!browserClosed) {
      let input;
      try {
        input = await ask(`[Buoc ${stepCounter + 1}] Nhan Enter (hoac nhap ten buoc) de chup DOM | Go "done" de luu & thoat: `);
      } catch {
        // readline closed (e.g., Ctrl+C / EOF / browser closed)
        break;
      }

      if (browserClosed || input === null) break;

      const trimmed = input.trim();
      if (trimmed.toLowerCase() === 'done' || trimmed.toLowerCase() === 'exit' || trimmed.toLowerCase() === 'q') {
        break;
      }

      stepCounter += 1;
      const label = trimmed || `Buoc ${stepCounter}`;

      try {
        const snapshot = await capturePageSnapshot(context, stepCounter, label);
        snapshots.push(snapshot);
        const totalInputs = snapshot.frames.reduce((sum, f) => sum + (f.inputs ? f.inputs.length : 0), 0);
        const totalButtons = snapshot.frames.reduce(
          (sum, f) => sum + (f.buttonsAndControls ? f.buttonsAndControls.length : 0),
          0
        );
        const totalModals = snapshot.frames.reduce((sum, f) => sum + (f.modals ? f.modals.length : 0), 0);
        console.log(
          `[inspect-dom] Da chup "${label}" (${snapshot.url}) -> ${totalInputs} inputs, ${totalButtons} buttons/controls, ${totalModals} modals.`
        );
      } catch (err) {
        console.error(`[inspect-dom] Loi khi chup snapshot: ${err.message}`);
      }
    }
  } finally {
    rl.close();
    const savedPath = await saveSnapshots(snapshots);
    console.log(`[inspect-dom] Da luu ${snapshots.length} snapshot vao: ${savedPath}`);
    await context.close().catch(() => {});
  }
}

if (require.main === module) {
  runDomInspector().catch((err) => {
    console.error(`[inspect-dom] Loi: ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  SNAPSHOT_FILE,
  runDomInspector,
  capturePageSnapshot
};
