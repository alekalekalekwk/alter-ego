import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } from "electron";

const RES = process.resourcesPath;
const HOME = homedir();
let server = null;
let origin = null;
let win = null;
let quitting = false;
let log = "";

if (!app.requestSingleInstanceLock()) app.quit();
else app.whenReady().then(start);

app.on("second-instance", show);
app.on("activate", show);
// Nutup jendela nggak matiin app, jadi task tetap jalan. Keluar pakai Cmd+Q.
app.on("window-all-closed", () => {});

async function start() {
  Menu.setApplicationMenu(menu());
  try {
    origin = `http://127.0.0.1:${await startServer()}`;
    show();
  } catch (e) {
    dialog.showErrorBox("Duo Studio nggak bisa dibuka", `${e.message}`);
    quitting = true;
    app.quit();
  }
}

/** Server jalan di proses sendiri pakai Node bawaan Electron, di port acak yang cuma bisa diakses Mac ini. */
function startServer() {
  const env = {
    ...process.env,
    // App yang dibuka dari Finder nggak dapet PATH dari Terminal, padahal Codex dipasang di sini.
    PATH: [join(HOME, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", process.env.PATH ?? "/usr/bin:/bin"].join(":"),
    ELECTRON_RUN_AS_NODE: "1",
    // Gambar iCloud yang lama keunduh jangan sampai nahan pembacaan file lain.
    UV_THREADPOOL_SIZE: "16",
    PORT: "0",
    DUO_WEB: join(RES, "web"),
    DUO_CLAUDE_BIN: join(RES, "claude"),
    DUO_WORKSPACE: process.env.DUO_WORKSPACE ?? join(HOME, "DuoStudio/workspace"),
    DUO_DATA: process.env.DUO_DATA ?? join(HOME, "DuoStudio/data"),
  };
  return new Promise((resolve, reject) => {
    server = spawn(process.execPath, [join(RES, "server.mjs")], { env, stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const keep = (d) => (log = (log + d).slice(-4000));
    server.stdout.on("data", keep);
    server.stderr.on("data", keep);
    server.on("message", (m) => resolve(m.port));
    server.on("error", reject);
    server.on("exit", () => {
      const why = log.match(/^Error: (.+)$/m)?.[1] ?? (log.trim().slice(-600) || "Server berhenti sendiri.");
      reject(new Error(why));
      if (origin && !quitting) {
        dialog.showErrorBox("Duo Studio berhenti", `${why}\n\nBuka lagi app-nya. Task yang tadi jalan bisa dilanjutin.`);
        quitting = true;
        app.quit();
      }
    });
  });
}

function show() {
  if (!origin) return;
  if (win) {
    if (win.isMinimized()) win.restore();
    return win.show();
  }
  win = new BrowserWindow({
    width: 1280, height: 860, minWidth: 420, minHeight: 560,
    title: "Duo Studio", titleBarStyle: "hiddenInset", backgroundColor: nativeTheme.shouldUseDarkColors ? "#191C1E" : "#F8F9F6",
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: join(import.meta.dirname, "preload.cjs") },
  });
  const { webContents } = win;
  // Jendela app cuma buat Duo Studio. Link ke situs lain dibuka di browser biasa.
  const outside = (url) => {
    if (/^https?:/.test(url)) void shell.openExternal(url);
  };
  webContents.setWindowOpenHandler(({ url }) => {
    if (["images", "media"].some((d) => url.startsWith(`${origin}/${d}/`))) return { action: "allow" };
    outside(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (e) => {
    if (new URL(e.url).origin === origin) return;
    e.preventDefault();
    outside(e.url);
  });
  webContents.session.setPermissionRequestHandler((_, permission, done) => done(["notifications", "clipboard-sanitized-write"].includes(permission)));
  webContents.on("context-menu", (_, p) => {
    if (p.isEditable) Menu.buildFromTemplate([{ role: "undo" }, { type: "separator" }, { role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" }]).popup({ window: win });
    else if (p.selectionText.trim()) Menu.buildFromTemplate([{ role: "copy" }]).popup({ window: win });
  });
  win.on("page-title-updated", (_, title) => app.dock?.setBadge(title.match(/^\((\d+)\)/)?.[1] ?? ""));
  win.on("closed", () => (win = null));
  void win.loadURL(origin);
}

/** Menu klik kanan bawaan macOS. Halaman cuma ngirim tulisan, dan dikasih tahu nomor yang dipilih. */
ipcMain.handle("menu", (e, labels) => {
  if (!origin || e.senderFrame?.origin !== origin || !Array.isArray(labels)) return -1;
  return new Promise((done) => {
    const items = labels.slice(0, 12).map((label, i) => ({ label: String(label).slice(0, 60), click: () => done(i) }));
    Menu.buildFromTemplate(items).popup({ window: win, callback: () => setTimeout(done, 50, -1) });
  });
});

/** Pemilih folder bawaan macOS. Halaman cuma dapet lokasinya, izinnya tetap dicatat server. */
ipcMain.handle("folder", async (e, from) => {
  if (!origin || e.senderFrame?.origin !== origin) return null;
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ["openDirectory"], buttonLabel: "Pilih folder", message: "Pilih folder proyek yang mau dibuka buat Duo Studio",
    ...(typeof from === "string" && from.startsWith("/") && { defaultPath: from.slice(0, 2000) }),
  });
  return canceled ? null : filePaths[0];
});

app.on("before-quit", (e) => {
  if (quitting) return;
  e.preventDefault();
  void quit();
});

async function quit() {
  const state = origin ? await fetch(`${origin}/api/state`).then((r) => r.json()).catch(() => null) : null;
  if (state?.activeTaskId || state?.chats?.length) {
    const { response } = await dialog.showMessageBox({
      type: "question", message: "AI-nya masih kerja. Tetap keluar?",
      detail: "Task-nya berhenti di tahap ini, dan bisa dilanjutin waktu app dibuka lagi.",
      buttons: ["Batal", "Keluar"], defaultId: 0, cancelId: 0,
    });
    if (response === 0) return;
  }
  quitting = true;
  if (server && server.exitCode === null) {
    const gone = new Promise((r) => server.once("exit", r));
    server.kill("SIGTERM");
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3000))]);
  }
  app.quit();
}

function menu() {
  return Menu.buildFromTemplate([
    { role: "appMenu" },
    {
      label: "File",
      submenu: [
        { label: "Buka folder project", click: () => void shell.openPath(process.env.DUO_WORKSPACE ?? join(HOME, "DuoStudio/workspace")) },
        { type: "separator" },
        { role: "close" },
      ],
    },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]);
}
