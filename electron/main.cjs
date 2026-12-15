const {
  app,
  autoUpdater: nativeAutoUpdater,
  BrowserWindow,
  Menu,
  dialog,
  ipcMain,
  shell
} = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const crypto = require('crypto');
const net = require('net');
const http = require('http');
const windowStateKeeper = require('electron-window-state');
const { buildAppMenu } = require('./menu.cjs');
const { createTray, destroyTray } = require('./tray.cjs');
const { initAutoUpdater, stopAutoUpdater, cancelUpdateInstall } = require('./updater.cjs');
const { PROTOCOL_SCHEME, parseOpenDeepLink, findDeepLinkArg } = require('./deep-link.cjs');
const { isHarTarget, loadHarTarget } = require('./har-deep-link.cjs');
const {
  getProtocolRegistrationWarning,
  registerDefaultProtocolClient
} = require('./protocol-registration.cjs');
const { isAllowedRendererUrl, isSafeExternalUrl } = require('./security.cjs');
const {
  resolveBundledNodeExecutable,
  resolveBundledServerScript
} = require('./asar-path.cjs');
const { resolveDesktopMcpExecutable } = require('./mcp-launch.cjs');
const { createServerLogLifecycle } = require('./server-log.cjs');
const { terminateServerStartupProcess, waitForServer } = require('./server-readiness.cjs');
const { shutdownServerProcess } = require('./server-shutdown.cjs');
const {
  CLOSE_WINDOW_BEHAVIORS,
  DEFAULT_CLOSE_WINDOW_BEHAVIOR,
  DesktopPreferences
} = require('./desktop-preferences.cjs');
const { prepareRendererForQuit, runQuitCleanup } = require('./quit-cleanup.cjs');
const { createUpdateInstallPreparation } = require('./update-install-preparation.cjs');
const { installUnloadConfirmation } = require('./unload-confirmation.cjs');
const { installWindowToTray, showTrayWindow } = require('./window-to-tray.cjs');

let mainWindow = null;
let mainWindowReadyToShow = false;
let showMainWindowWhenReady = false;
let serverProcess = null;
let updateInstallPrepared = false;
let updateInstallQuitStarted = false;
let apiPort = null;
let isShuttingDown = false;
let serverReady = false;
let quitCleanupComplete = false;
let quitCleanupPromise = null;
let relaunchRequested = false;
let desktopPreferences = null;
let deepLinkProcessing = Promise.resolve();
const pendingDeepLinks = [];
const authToken = crypto.randomBytes(32).toString('hex');
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
}

function getCloseWindowBehavior() {
  return desktopPreferences?.getCloseWindowBehavior() || DEFAULT_CLOSE_WINDOW_BEHAVIOR;
}

function openExternalWithNativeError(url) {
  return shell.openExternal(url).catch(error => {
    const parent = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    return dialog.showMessageBox(parent, {
      type: 'error',
      title: 'Unable to Open Link',
      message: 'HTTP FreeKit could not open the link in your browser.',
      detail: error?.message || String(error)
    }).catch(() => {});
  });
}

/**
 * Find a free TCP port by temporarily binding to port 0. Ports from failed
 * startup attempts are excluded so collision recovery always tries a new one.
 */
async function findFreePort(excludedPorts = new Set()) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const discoveredPort = srv.address().port;
        srv.close(error => error ? reject(error) : resolve(discoveredPort));
      });
      srv.on('error', reject);
    });
    if (!excludedPorts.has(port)) return port;
  }
  throw new Error('Could not allocate a new API port after repeated attempts');
}

/**
 * Spawn the HTTP FreeKit server as a child process.
 */
async function startServer() {
  const logsDir = app.getPath('logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const logPath = path.join(logsDir, 'server.log');
  // Server files are in app.asar.unpacked (via asarUnpack config)
  const serverScript = resolveBundledServerScript(__dirname);
  const serverExecutable = resolveBundledNodeExecutable(__dirname);
  const attemptedPorts = new Set();
  const maxAttempts = 3;
  let serverLog = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let proc = null;
    let processStartupComplete = false;
    let rejectProcessStartup;
    const processStartupFailure = new Promise((_, reject) => {
      rejectProcessStartup = reject;
    });
    processStartupFailure.catch(() => {});

    try {
      apiPort = await findFreePort(attemptedPorts);
      attemptedPorts.add(apiPort);
      const initialMessage = `\n--- Server starting at ${new Date().toISOString()} (port ${apiPort}) ---\n`;
      if (!serverLog) {
        serverLog = createServerLogLifecycle({ logPath, initialMessage });
        await serverLog.ready;
      } else {
        // Keep one serialized destination across port-collision retries. This
        // preserves every attempt without overlapping file rotations.
        await serverLog.writeAndWait(initialMessage);
      }

      const serverEnvironment = {
        ...process.env,
        API_PORT: String(apiPort),
        AUTH_TOKEN: authToken,
        ELECTRON: '1',
        HTTP_FREEKIT_MCP_EXECUTABLE: resolveDesktopMcpExecutable({ isPackaged: app.isPackaged }),
        HTTP_FREEKIT_MCP_PACKAGED_APP: app.isPackaged ? '1' : '0',
        HTTP_FREEKIT_MCP_REMOUNTING_APP: app.isPackaged && process.platform === 'linux' && process.env.APPIMAGE ? '1' : '0',
        HTTP_FREEKIT_MCP_DESCRIPTOR_PATH: path.join(app.getPath('userData'), 'mcp-runtime.json')
      };
      delete serverEnvironment.ELECTRON_RUN_AS_NODE;
      proc = spawn(serverExecutable, [serverScript], {
        env: serverEnvironment,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        cwd: path.dirname(serverScript)
      });
      serverProcess = proc;
      serverLog.attachProcess(proc);

      proc.on('error', (err) => {
        serverLog.write(`--- Server error: ${err.message} ---\n`);
        if (!processStartupComplete) rejectProcessStartup(err);
        else console.error('[Electron] Server process error:', err.message);
      });

      proc.on('exit', (code, signal) => {
        const msg = `Server exited (code=${code}, signal=${signal})`;
        serverLog.write(`--- ${msg} at ${new Date().toISOString()} ---\n`);
        const wasCurrentServer = serverProcess === proc;
        if (wasCurrentServer) {
          serverProcess = null;
          serverReady = false;
        }

        // If the current server exits unexpectedly, notify and quit.
        if (wasCurrentServer && !isShuttingDown && mainWindow) {
          dialog.showErrorBox(
            'HTTP FreeKit',
            'The server process has unexpectedly exited. The application will now close.'
          );
          app.quit();
        }
      });

      await Promise.race([
        waitForServer(apiPort, proc),
        serverLog.startupFailure,
        processStartupFailure
      ]);
      processStartupComplete = true;
      serverLog.completeStartup();
      serverReady = true;
      return;
    } catch (error) {
      const processStopped = await terminateServerStartupProcess(proc);
      if (processStopped && serverProcess === proc) serverProcess = null;
      if (processStopped && proc) serverLog?.detachProcess(proc);
      serverReady = false;

      const apiPortCollision = error?.code === 'EADDRINUSE' && error?.apiPort === apiPort;
      if (apiPortCollision && processStopped && attempt < maxAttempts) continue;
      serverLog?.close();
      if (serverLog) await serverLog.closed;
      throw error;
    }
  }
}

function registerProtocolHandler() {
  return registerDefaultProtocolClient({
    app,
    scheme: PROTOCOL_SCHEME,
    defaultApp: process.defaultApp,
    execPath: process.execPath,
    argv: process.argv,
    resolvePath: path.resolve
  });
}

function reportProtocolRegistrationFailure(result) {
  if (result.registered) return;
  const warning = getProtocolRegistrationWarning(result, PROTOCOL_SCHEME);
  console.warn(`[Electron] ${warning.message} ${warning.detail.replace(/\s+/g, ' ')}`);
  try {
    Promise.resolve(dialog.showMessageBox(mainWindow, warning)).catch(error => {
      console.warn('[Electron] Could not display protocol registration warning:', error.message);
    });
  } catch (error) {
    console.warn('[Electron] Could not display protocol registration warning:', error.message);
  }
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (!mainWindowReadyToShow) {
    showMainWindowWhenReady = true;
    return;
  }
  showMainWindowWhenReady = false;
  showTrayWindow(mainWindow);
}

function handleMainWindowReady(windowForReady, showOnReady) {
  if (mainWindow !== windowForReady || windowForReady.isDestroyed()) return;
  mainWindowReadyToShow = true;
  if (showMainWindowWhenReady) showMainWindow();
  else if (showOnReady) windowForReady.show();
}

function reportDeepLinkError(err, { revealWindow = false } = {}) {
  const message = err?.message || String(err);
  if (app.isReady()) {
    dialog.showErrorBox('HTTP FreeKit — Could Not Open Link', message);
  } else {
    console.error('[Deep Link]', message);
  }
  if (revealWindow) showMainWindow();
}

function requestOpenInProxiedChrome(url) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    const resolveOnce = value => settle(resolve, value);
    const rejectOnce = err => settle(reject, err);
    const body = JSON.stringify({ url });
    const req = http.request({
      hostname: '127.0.0.1',
      port: apiPort,
      path: '/api/interceptors/chrome/open',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      const chunks = [];
      let responseEnded = false;
      res.on('data', chunk => chunks.push(chunk));
      res.once('aborted', () => {
        rejectOnce(new Error('Server response was aborted before completion'));
      });
      res.once('error', rejectOnce);
      res.once('close', () => {
        if (!responseEnded) {
          rejectOnce(new Error('Server response closed before completion'));
        }
      });
      res.on('end', () => {
        responseEnded = true;
        if (!res.complete) {
          rejectOnce(new Error('Server response ended before completion'));
          return;
        }
        const responseText = Buffer.concat(chunks).toString('utf8');
        let response = {};
        try { response = responseText ? JSON.parse(responseText) : {}; } catch {}

        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolveOnce(response);
        } else {
          rejectOnce(new Error(response.error || `Server returned HTTP ${res.statusCode}`));
        }
      });
    });

    req.once('error', rejectOnce);
    req.setTimeout(15000, () => req.destroy(new Error('Timed out opening the link')));
    req.end(body);
  });
}

async function requestImportHar(targetUrl) {
  const body = await loadHarTarget(targetUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (callback, value) => {
      if (settled) return;
      settled = true;
      callback(value);
    };
    const resolveOnce = value => settle(resolve, value);
    const rejectOnce = err => settle(reject, err);
    const req = http.request({
      hostname: '127.0.0.1',
      port: apiPort,
      path: '/api/traffic/import-har',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${authToken}`,
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }
    }, (res) => {
      const chunks = [];
      let responseEnded = false;
      res.on('data', chunk => chunks.push(chunk));
      res.once('aborted', () => {
        rejectOnce(new Error('Server response was aborted before completion'));
      });
      res.once('error', rejectOnce);
      res.once('close', () => {
        if (!responseEnded) rejectOnce(new Error('Server response closed before completion'));
      });
      res.on('end', () => {
        responseEnded = true;
        if (!res.complete) {
          rejectOnce(new Error('Server response ended before completion'));
          return;
        }
        const responseText = Buffer.concat(chunks).toString('utf8');
        let response = {};
        try { response = responseText ? JSON.parse(responseText) : {}; } catch {}

        if (res.statusCode >= 200 && res.statusCode < 300 && response.success === true) {
          resolveOnce(response);
        } else {
          rejectOnce(new Error(response.error || `HAR import returned HTTP ${res.statusCode}`));
        }
      });
    });

    req.once('error', rejectOnce);
    req.setTimeout(30000, () => req.destroy(new Error('Timed out importing HAR file')));
    req.end(body);
  });
}

function scheduleDeepLink(targetUrl, { revealWindowOnFailure = false } = {}) {
  deepLinkProcessing = deepLinkProcessing
    .then(() => {
      if (isHarTarget(targetUrl)) {
        showMainWindow();
        return requestImportHar(targetUrl);
      }
      return requestOpenInProxiedChrome(targetUrl);
    })
    .catch(err => reportDeepLinkError(err, { revealWindow: revealWindowOnFailure }));
}

function handleDeepLink(value, { revealWindowOnFailure = false } = {}) {
  let targetUrl;
  try {
    targetUrl = parseOpenDeepLink(value);
  } catch (err) {
    reportDeepLinkError(err, { revealWindow: revealWindowOnFailure });
    return;
  }

  if (!serverReady) {
    pendingDeepLinks.push(targetUrl);
    return;
  }
  scheduleDeepLink(targetUrl, { revealWindowOnFailure });
}

function flushPendingDeepLinks({ revealWindowOnFailure = false } = {}) {
  for (const targetUrl of pendingDeepLinks.splice(0)) {
    scheduleDeepLink(targetUrl, { revealWindowOnFailure });
  }
}

/**
 * Gracefully shut down the server process.
 * The child reports bounded cleanup progress and completion over IPC. The
 * desktop force-kills only when the current operation actually stalls.
 */
function shutdownServer() {
  if (!serverProcess) return Promise.resolve();

  isShuttingDown = true;
  return shutdownServerProcess({
    proc: serverProcess,
    apiPort,
    authToken
  });
}

const updateInstallPreparation = createUpdateInstallPreparation({
  prepareRenderer: () => prepareRendererForQuit(mainWindow),
  shutdownServer,
  restoreBackend: async () => {
    if (serverProcess) return;
    await startServer();
    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
    else await mainWindow.loadURL(`http://127.0.0.1:${apiPort}/?authToken=${authToken}`);
  },
  setBusy: busy => {
    isShuttingDown = busy;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(!busy);
  },
  onPrepared: prepared => {
    updateInstallPrepared = prepared;
    updateInstallQuitStarted = false;
  }
});

async function prepareUpdateInstall() {
  if (quitCleanupPromise || quitCleanupComplete) return false;
  return updateInstallPreparation.prepare();
}

function recoverUpdateInstall() {
  updateInstallPreparation.recover().catch(error => {
    console.error('[Electron] Update recovery failed:', error.message);
    dialog.showErrorBox('HTTP FreeKit — Update Recovery Failed', error.message);
  });
}

function restoreWindowAfterFailedQuit(error) {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else showMainWindow();
  // Menu callbacks capture their window, which quit cleanup may have destroyed.
  Menu.setApplicationMenu(buildAppMenu(mainWindow));
  // Quit cleanup already tears down these window-bound services. Recreate
  // them so the user can retry shutdown after addressing the cleanup error.
  destroyTray();
  createTray(mainWindow);
  initAutoUpdater(mainWindow, {
    validateSender,
    prepareForInstall: async () => prepareUpdateInstall(),
    onInstallPreparationFailed: () => recoverUpdateInstall()
  });
  dialog.showErrorBox(
    'HTTP FreeKit — Shutdown Incomplete',
    `Some managed interception state could not be restored. ` +
      `HTTP FreeKit is still running so you can retry Quit.\n\n${error?.message || String(error)}`
  );
}

function createWindow({ showOnReady = true } = {}) {
  const windowState = windowStateKeeper({
    defaultWidth: 1366,
    defaultHeight: 768
  });

  // Validate saved window state is on-screen
  const { screen } = require('electron');
  const displays = screen.getAllDisplays();
  const isOnScreen = displays.some(d => {
    const b = d.bounds;
    return windowState.x >= b.x && windowState.y >= b.y &&
           windowState.x < b.x + b.width && windowState.y < b.y + b.height;
  });
  if (!isOnScreen) {
    // Reset to center of primary display
    delete windowState.x;
    delete windowState.y;
  }

  // Load window icon from build directory
  let windowIcon;
  try {
    const { nativeImage } = require('electron');
    const iconPath = path.join(__dirname, '..', 'build', 'icon.png');
    windowIcon = nativeImage.createFromPath(iconPath);
    if (windowIcon.isEmpty()) windowIcon = undefined;
  } catch {}

  const useWaylandWindowControlsOverlay = process.platform === 'linux' && (
    Boolean(process.env.WAYLAND_DISPLAY) ||
    String(process.env.XDG_SESSION_TYPE || '').toLowerCase() === 'wayland'
  );

  mainWindow = new BrowserWindow({
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    minWidth: 700,
    minHeight: 600,
    show: false,
    title: 'HTTP FreeKit',
    icon: windowIcon,
    ...(useWaylandWindowControlsOverlay ? {
      // Wayland does not expose native minimized state/events. Use client-side
      // controls so the title bar remains available in that environment.
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#1e2028',
        symbolColor: '#ffffff',
        height: 38
      }
    } : {}),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Keep Chromium's native render/input host alive while the tray window
      // is hidden. Recreating that host after show() is unreliable on Windows
      // and can leave a painted window that receives no mouse or keyboard input.
      backgroundThrottling: false,
      preload: path.join(__dirname, 'preload.cjs')
    }
  });
  mainWindowReadyToShow = false;
  showMainWindowWhenReady = false;
  const windowForReady = mainWindow;

  windowState.manage(mainWindow);

  installUnloadConfirmation(mainWindow, {
    dialog,
    // Windows launches its installer before the native quit begins, so a
    // second prompt cannot offer a reliable retry. macOS can still cancel the
    // delayed Squirrel handoff and must release the pending install request.
    shouldAllowUnload: () => updateInstallQuitStarted && process.platform !== 'darwin',
    onUnloadCanceled: () => {
      if (updateInstallPrepared) cancelUpdateInstall();
    }
  });

  installWindowToTray(mainWindow, {
    // The first quit request is held by before-quit while renderer/server
    // cleanup runs. Only the final app.quit() may actually close the window.
    shouldAllowClose: () => quitCleanupComplete || updateInstallPrepared,
    shouldQuitOnClose: () => getCloseWindowBehavior() === CLOSE_WINDOW_BEHAVIORS.QUIT,
    onQuitRequested: () => app.quit()
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isAllowedRendererUrl(url, apiPort)) return;
    event.preventDefault();
    if (isSafeExternalUrl(url)) {
      openExternalWithNativeError(url);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedRendererUrl(url, apiPort)) {
      try {
        if (new URL(url).pathname === '/api/certificate') {
          mainWindow.webContents.downloadURL(url);
        }
      } catch {}
    } else if (isSafeExternalUrl(url)) {
      openExternalWithNativeError(url);
    }
    return { action: 'deny' };
  });

  mainWindow.once('ready-to-show', () => {
    handleMainWindowReady(windowForReady, showOnReady);
  });

  mainWindow.loadURL(`http://127.0.0.1:${apiPort}/?authToken=${authToken}`);

  mainWindow.on('closed', () => {
    mainWindow = null;
    mainWindowReadyToShow = false;
    showMainWindowWhenReady = false;
  });
}

// ---------------------------------------------------------------------------
// IPC handlers — invoked from the renderer via the preload contextBridge
// ---------------------------------------------------------------------------

/** Validate that the IPC call originates from the expected local server URL. */
function validateSender(event) {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    return false;
  }
  return isAllowedRendererUrl(event.senderFrame?.url, apiPort);
}

ipcMain.handle('get-desktop-version', (event) => {
  if (!validateSender(event)) return null;
  return app.getVersion();
});

ipcMain.handle('get-server-auth-token', (event) => {
  if (!validateSender(event)) return null;
  return authToken;
});

ipcMain.handle('get-device-info', (event) => {
  if (!validateSender(event)) return null;
  return {
    platform: process.platform,
    arch: process.arch,
    electronVersion: process.versions.electron,
    osVersion: process.getSystemVersion()
  };
});

ipcMain.handle('open-external-url', async (event, url) => {
  if (!validateSender(event) || !isSafeExternalUrl(url)) {
    return { success: false, error: 'The requested external URL is not allowed' };
  }
  try {
    await shell.openExternal(url);
    return { success: true };
  } catch (error) {
    return { success: false, error: error?.message || String(error) };
  }
});

ipcMain.handle('select-file-path', async (event, options) => {
  if (!validateSender(event)) return null;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: options.title || 'Select File',
    filters: options.filters || [],
    properties: ['openFile']
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('select-save-file-path', async (event, options) => {
  if (!validateSender(event)) return null;
  const result = await dialog.showSaveDialog(mainWindow, {
    title: options.title || 'Save File',
    defaultPath: options.defaultPath || undefined,
    filters: options.filters || []
  });
  if (result.canceled) return null;
  return result.filePath;
});

ipcMain.handle('open-context-menu', (event, items) => {
  if (!validateSender(event)) return null;
  const { Menu: ElectronMenu } = require('electron');
  return new Promise((resolve) => {
    const template = items.map((item) => {
      if (item.type === 'separator') return { type: 'separator' };
      return {
        label: item.label || '',
        enabled: item.enabled !== false,
        click: () => resolve(item.id || null)
      };
    });
    const menu = ElectronMenu.buildFromTemplate(template);
    menu.popup({
      window: mainWindow,
      callback: () => resolve(null) // menu dismissed without selection
    });
  });
});

ipcMain.handle('restart-app', (event) => {
  if (!validateSender(event)) return;
  relaunchRequested = true;
  app.quit();
});

ipcMain.handle('get-close-window-behavior', (event) => {
  if (!validateSender(event)) return null;
  return getCloseWindowBehavior();
});

ipcMain.handle('set-close-window-behavior', (event, behavior) => {
  if (!validateSender(event) || !desktopPreferences) return null;
  return desktopPreferences.setCloseWindowBehavior(behavior);
});

if (hasSingleInstanceLock) app.on('second-instance', (_event, argv) => {
  const deepLink = findDeepLinkArg(argv);
  if (deepLink) {
    handleDeepLink(deepLink);
  } else {
    showMainWindow();
  }
});

if (hasSingleInstanceLock) app.on('open-url', (event, url) => {
  event.preventDefault();
  handleDeepLink(url);
});

if (hasSingleInstanceLock) nativeAutoUpdater.on('before-quit-for-update', () => {
  // electron-updater can wait for Squirrel.Mac after the renderer accepts the
  // preflight. Only skip duplicate preparation once the native updater has
  // actually started its quit sequence, never during that waiting period.
  updateInstallQuitStarted = updateInstallPrepared;
});

if (hasSingleInstanceLock) app.on('before-quit', (event) => {
  if (quitCleanupComplete) return;
  event.preventDefault();
  if (updateInstallPreparation.busy) return;
  if (quitCleanupPromise) return;

  const windowForQuit = mainWindow;
  quitCleanupPromise = runQuitCleanup({
    mainWindow: windowForQuit,
    prepare: updateInstallPrepared ? async () => true : undefined,
    onPrepared: () => { isShuttingDown = true; },
    relaunch: relaunchRequested ? () => app.relaunch() : null,
    stopAutoUpdater,
    destroyTray,
    shutdownServer
  }).then(shouldQuit => {
    quitCleanupPromise = null;
    if (shouldQuit) {
      quitCleanupComplete = true;
      app.quit();
      return;
    }
    isShuttingDown = false;
    relaunchRequested = false;
    showMainWindow();
  }).catch(err => {
    quitCleanupPromise = null;
    isShuttingDown = false;
    relaunchRequested = false;
    if (updateInstallPrepared) cancelUpdateInstall();
    updateInstallPrepared = false;
    updateInstallQuitStarted = false;
    console.error('[Electron] Quit cleanup failed:', err.message);
    restoreWindowAfterFailedQuit(err);
  });
});

if (hasSingleInstanceLock) app.whenReady().then(async () => {
  try {
    desktopPreferences = new DesktopPreferences(app.getPath('userData'));
    const protocolRegistration = registerProtocolHandler();
    await startServer();

    const startupDeepLink = findDeepLinkArg(process.argv);
    const launchedFromDeepLink = !!startupDeepLink || pendingDeepLinks.length > 0;
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow({ showOnReady: !launchedFromDeepLink });
    }
    reportProtocolRegistrationFailure(protocolRegistration);
    if (startupDeepLink) {
      handleDeepLink(startupDeepLink, { revealWindowOnFailure: launchedFromDeepLink });
    }
    flushPendingDeepLinks({ revealWindowOnFailure: launchedFromDeepLink });

    // Set up application menu
    const appMenu = buildAppMenu(mainWindow);
    Menu.setApplicationMenu(appMenu);

    // Set up system tray
    createTray(mainWindow);

    // Set up auto-updater
    initAutoUpdater(mainWindow, {
      validateSender,
      prepareForInstall: async () => prepareUpdateInstall(),
      onInstallPreparationFailed: () => recoverUpdateInstall()
    });
  } catch (err) {
    dialog.showErrorBox('HTTP FreeKit — Startup Error', err.message);
    app.quit();
  }
});

if (hasSingleInstanceLock) app.on('window-all-closed', () => {
  app.quit();
});

if (hasSingleInstanceLock) app.on('activate', () => {
  // Port allocation precedes readiness. Startup owns the first window until then.
  if (!serverReady || isShuttingDown) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  } else {
    showMainWindow();
  }
});
