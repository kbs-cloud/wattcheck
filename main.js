/**
 * Electron main process for WattCheck.
 * Embeds the local Node.js proxy server on an ephemeral localhost port,
 * stores user data in Electron's writable userData directory,
 * and opens the dashboard in a native desktop window.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, shell } = require('electron');
const { startServer } = require('./server');

let mainWindow = null;
let serverHandle = null;

// Keep Windows taskbar grouping separate from other Electron apps.
app.setAppUserModelId('cloud.kbs.wattcheck');

/** Copies an existing repo-local data.json into userData once if present. */
function migrateLegacyData(userDataDir) {
  const targetPath = path.join(userDataDir, 'data.json');
  const legacyPath = path.join(__dirname, 'data.json');
  try {
    if (!fs.existsSync(targetPath) && fs.existsSync(legacyPath)) {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.copyFileSync(legacyPath, targetPath);
    }
  } catch (err) {
    console.error('Could not migrate legacy data.json:', err.message);
  }
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    try {
      const userDataDir = app.getPath('userData');
      migrateLegacyData(userDataDir);

      serverHandle = await startServer(0, { dataDir: userDataDir });
      mainWindow = new BrowserWindow({
        width: 1260,
        height: 860,
        minWidth: 920,
        minHeight: 640,
        backgroundColor: '#0f172a',
        title: 'WattCheck',
        icon: path.join(__dirname, 'icon.ico'),
        autoHideMenuBar: true,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
        },
      });

      mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//.test(url)) {
          shell.openExternal(url);
        }
        return { action: 'deny' };
      });

      mainWindow.on('closed', () => {
        mainWindow = null;
      });

      await mainWindow.loadURL(serverHandle.url);
    } catch (err) {
      console.error('Failed to start WattCheck:', err);
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    if (serverHandle && serverHandle.server) {
      serverHandle.server.close();
      serverHandle = null;
    }
    app.quit();
  });
}
