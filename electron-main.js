"use strict";

const path = require("node:path");
const fs = require("node:fs");
const http = require("node:http");
const { spawn } = require("node:child_process");
const { app, BrowserWindow, Menu, dialog } = require("electron");

const PORT = Number(process.env.PORT || 8090);
const APP_URL = `http://127.0.0.1:${PORT}/index.html`;
const HEALTH_URL = `http://127.0.0.1:${PORT}/api/health`;
let serverChild = null;
let mainWin = null;

// Enforce single instance of the desktop application
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWin) {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.focus();
    }
  });
}

function checkServerHealth() {
  return new Promise((resolve) => {
    const req = http.get(HEALTH_URL, { timeout: 600 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function resolveDataDir() {
  // 1. If running as a portable .exe on Desktop, check sibling "RUBONA DESTINY HIGH" folder first
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (portableDir) {
    const siblingProject = path.join(portableDir, "RUBONA DESTINY HIGH");
    if (fs.existsSync(path.join(siblingProject, "rdhs-central.sqlite")) || fs.existsSync(path.join(siblingProject, "server.js"))) {
      try {
        fs.accessSync(siblingProject, fs.constants.W_OK);
        return siblingProject;
      } catch {
        // Fall through
      }
    }
    if (fs.existsSync(path.join(portableDir, "rdhs-central.sqlite"))) {
      return portableDir;
    }
  }

  // 2. Walk up parent directories (e.g. from dist\win-unpacked\resources\app) to share the root SQLite DB
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    if (fs.existsSync(path.join(dir, "rdhs-central.sqlite")) || fs.existsSync(path.join(dir, "server.js"))) {
      try {
        fs.accessSync(dir, fs.constants.W_OK);
        return dir;
      } catch {
        // Fall through if read-only
      }
    }
  }

  // 3. Fallback to persistent per-user AppData folder (always writable on any Windows PC)
  return app.getPath("userData");
}

async function ensureBackendServer() {
  if (await checkServerHealth()) return;

  const dataDir = resolveDataDir();
  process.env.PORT = String(PORT);
  process.env.RDHS_DATA_DIR = dataDir;

  // Try built-in node:sqlite first (Node 22.5+), otherwise spawn system Node 24
  try {
    require("node:sqlite");
    require(path.join(__dirname, "server.js"));
  } catch {
    const candidates = [
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Program Files (x86)\\nodejs\\node.exe",
      "node"
    ];
    const nodeExe = candidates.find((p) => p === "node" || fs.existsSync(p)) || "node";
    serverChild = spawn(nodeExe, [path.join(__dirname, "server.js")], {
      cwd: __dirname,
      env: { ...process.env, PORT: String(PORT), RDHS_DATA_DIR: dataDir },
      windowsHide: true,
      stdio: "ignore"
    });
  }

  for (let i = 0; i < 30; i++) {
    if (await checkServerHealth()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

function createWindow() {
  Menu.setApplicationMenu(null);

  const iconPath = fs.existsSync(path.join(__dirname, "icon-512.png"))
    ? path.join(__dirname, "icon-512.png")
    : path.join(__dirname, "favicon.ico");

  mainWin = new BrowserWindow({
    width: 1340,
    height: 860,
    minWidth: 380,
    minHeight: 600,
    title: "Rubona Destiny High School Mubende — School Management System",
    icon: iconPath,
    backgroundColor: "#0f1419",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: false
    }
  });

  // Keep desktop window view static (disable pinch-zoom scaling)
  mainWin.webContents.setVisualZoomLevelLimits(1, 1).catch(() => {});

  // Never open external browsers or new browser tabs/windows
  mainWin.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWin.webContents.on("will-navigate", (event, targetUrl) => {
    if (!targetUrl.startsWith(`http://127.0.0.1:${PORT}/`) && !targetUrl.startsWith(`http://localhost:${PORT}/`)) {
      event.preventDefault();
    }
  });

  mainWin.loadURL(APP_URL).catch(() => {
    // Offline fallback directly to bundled index.html
    mainWin.loadFile(path.join(__dirname, "index.html"));
  });

  mainWin.on("closed", () => {
    mainWin = null;
  });
}

app.whenReady().then(async () => {
  try {
    await ensureBackendServer();
  } catch (err) {
    dialog.showErrorBox("Server Notice", `Starting in offline local mode: ${err.message}`);
  }
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("before-quit", () => {
  if (serverChild && !serverChild.killed) {
    try {
      serverChild.kill();
    } catch {
      // Ignore cleanup error
    }
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
