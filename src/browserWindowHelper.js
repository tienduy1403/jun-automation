const attachedContexts = new WeakSet();

function getAutoMinimizeArgs(options = {}) {
  if (options.loginOnly === true || options.disableMinimize === true) {
    return [];
  }
  const baseArgs = ['--start-minimized', '--no-first-run', '--no-default-browser-check'];
  const existing = Array.isArray(options.existingArgs) ? options.existingArgs : [];
  return baseArgs.filter((flag) => !existing.includes(flag));
}

async function minimizeSinglePageWindow(context, page) {
  if (!context || !page || page.isClosed()) return;
  try {
    const cdp = await context.newCDPSession(page);
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget');
      if (windowId !== undefined) {
        await cdp.send('Browser.setWindowBounds', {
          windowId,
          bounds: { windowState: 'minimized' }
        });
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch (err) {
    console.warn(`[browserWindowHelper] Khong the thu nho cua so Chrome: ${err && err.message ? err.message : err}`);
  }
}

async function minimizeBrowserWindow(context, page, options = {}) {
  if (options.loginOnly === true || options.disableMinimize === true) {
    return;
  }
  if (!context || !page) {
    return;
  }

  if (!attachedContexts.has(context)) {
    attachedContexts.add(context);
    context.on('page', (newPage) => {
      setTimeout(() => {
        minimizeSinglePageWindow(context, newPage).catch(() => {});
      }, 150);
    });
  }

  await minimizeSinglePageWindow(context, page);
}

module.exports = {
  getAutoMinimizeArgs,
  minimizeBrowserWindow
};
