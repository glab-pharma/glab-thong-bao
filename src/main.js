// Glab Thông báo (Windows + Mac). App chỉ để báo, web vẫn dùng trên mạng.
// Mỗi 30 giây hỏi "hộp thư thông báo" của người dùng (core.api_push_inbox) và tự hiện ô thông báo riêng + tiếng chuông,
// không đi qua phần thông báo của Windows/Mac, nên máy tắt thông báo / Không làm phiền vẫn hiện.
// Chỉ dùng khoá publishable (công khai). Phiên đăng nhập mã hoá bằng safeStorage (DPAPI trên Windows, Keychain trên Mac).
const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, safeStorage, shell, screen, powerMonitor } = require("electron");
const path = require("path");
const fs = require("fs");

const SUPA = "https://synxyzbxpwvnjcbstcgq.supabase.co";
const KEY = "sb_publishable_cRcWikaTHZLa2tWimuQwDA_z0MOWvW8";
const SITE = "https://glab.glabb.workers.dev";
const POLL_MS = 30000;          // chưa có kết nối tức thì: hỏi 30 giây/lần
const POLL_LIVE_MS = 180000;    // đang có kết nối tức thì: chỉ hỏi dự phòng 3 phút/lần
const isMac = process.platform === "darwin";

if (!app.requestSingleInstanceLock()) { app.quit(); }

let tray = null, loginWin = null, timer = null, busy = false;
let sess = { access: null, refresh: null, exp: 0, email: "", uid: null };
let rt = null, rtChannel = null, rtLive = false, again = false;
let status = "Đang kết nối…";
let seen = new Set();
let firstTick = true;
let settings = { sound: true, autostart: true };

const dir = () => app.getPath("userData");
const file = (n) => path.join(dir(), n);

// ---------- lưu trữ ----------
function readJson(n, d) { try { return JSON.parse(fs.readFileSync(file(n), "utf8")); } catch { return d; } }
function writeJson(n, v) { try { fs.mkdirSync(dir(), { recursive: true }); fs.writeFileSync(file(n), JSON.stringify(v)); } catch {} }
function saveSession() {
  try {
    const raw = JSON.stringify({ refresh: sess.refresh, email: sess.email, uid: sess.uid });
    const buf = safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(raw) : null;
    if (buf) fs.writeFileSync(file("phien.dat"), buf);
  } catch {}
}
function loadSession() {
  try {
    const raw = safeStorage.decryptString(fs.readFileSync(file("phien.dat")));
    const s = JSON.parse(raw); sess.refresh = s.refresh || null; sess.email = s.email || ""; sess.uid = s.uid || null;
    return !!sess.refresh;
  } catch { return false; }
}
function clearSession() {
  stopRealtime();
  sess = { access: null, refresh: null, exp: 0, email: sess.email, uid: null };
  try { fs.unlinkSync(file("phien.dat")); } catch {}
  seen = new Set(); writeJson("da-xem.json", []);
}
function saveSeen() { writeJson("da-xem.json", [...seen].slice(-400)); }

// ---------- gọi Supabase ----------
class ApiError extends Error { constructor(code, msg) { super(msg); this.code = code; } }
async function post(url, body, bearer, profile) {
  const headers = { apikey: KEY, "Content-Type": "application/json" };
  if (bearer) headers.Authorization = "Bearer " + bearer;
  if (profile) headers["Content-Profile"] = profile;
  let r;
  try { r = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) }); }
  catch { throw new ApiError(0, "Không kết nối được mạng."); }
  const text = await r.text();
  if (!r.ok) throw new ApiError(r.status, text);
  return text ? JSON.parse(text) : null;
}
function takeSession(d) {
  sess.access = d.access_token; sess.refresh = d.refresh_token;
  sess.exp = Date.now() + (d.expires_in || 3600) * 1000;
  if (d.user && d.user.email) sess.email = d.user.email;
  if (d.user && d.user.id) sess.uid = d.user.id;
  saveSession();
  if (sess.uid && !rt) setTimeout(startRealtime, 0);
}
async function login(email, password) {
  try { takeSession(await post(SUPA + "/auth/v1/token?grant_type=password", { email, password })); }
  catch (e) {
    if (e.code === 400 || e.code === 401) throw new ApiError(e.code, "Sai email hoặc mật khẩu.");
    throw new ApiError(e.code, e.code === 0 ? e.message : "Chưa đăng nhập được, thử lại sau.");
  }
}
let refreshing = null; // gộp các lần làm mới phiên chạy cùng lúc (hỏi hộp thư + kết nối tức thì)
function refreshNow() {
  if (!sess.refresh) return Promise.resolve(false);
  if (!refreshing) refreshing = (async () => {
    try { takeSession(await post(SUPA + "/auth/v1/token?grant_type=refresh_token", { refresh_token: sess.refresh })); return true; }
    catch (e) { if (e.code === 400 || e.code === 401) { clearSession(); return false; } throw e; }
    finally { refreshing = null; }
  })();
  return refreshing;
}
async function ensureAccess() {
  if (!sess.access || Date.now() > sess.exp - 60000) { if (!(await refreshNow())) throw new ApiError(401, "need-login"); }
  return sess.access;
}
async function rpc(fn, p) {
  await ensureAccess();
  try { return await post(SUPA + "/rest/v1/rpc/" + fn, { p }, sess.access, "core"); }
  catch (e) {
    if (e.code === 401 && (await refreshNow())) return post(SUPA + "/rest/v1/rpc/" + fn, { p }, sess.access, "core");
    throw e;
  }
}

// ---------- ô thông báo riêng ----------
const popups = [];
const POP_W = 380, POP_H = 118, GAP = 10, MARGIN = 14;
function layout() {
  const wa = screen.getPrimaryDisplay().workArea;
  // Windows: góc phải dưới (cạnh đồng hồ). Mac: góc phải trên (giống thông báo Mac).
  let y = isMac ? wa.y + MARGIN : wa.y + wa.height - MARGIN;
  for (let i = popups.length - 1; i >= 0; i--) {
    const w = popups[i]; if (w.isDestroyed()) continue;
    if (!isMac) y -= POP_H;
    w.setBounds({ x: wa.x + wa.width - POP_W - MARGIN, y, width: POP_W, height: POP_H });
    y = isMac ? y + POP_H + GAP : y - GAP;
  }
}
function showPopup(item) {
  while (popups.length >= 4) { const old = popups.shift(); if (!old.isDestroyed()) old.close(); }
  const w = new BrowserWindow({
    width: POP_W, height: POP_H, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
    fullscreenable: false, skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false, transparent: false,
    backgroundColor: "#FFFDF9", hasShadow: true,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false, autoplayPolicy: "no-user-gesture-required" },
  });
  w.setAlwaysOnTop(true, "screen-saver");
  if (isMac) w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  const sticky = /^rem-/.test(item.tag || "") || item.kind === "reminder";
  const data = { title: item.title || "Glab", body: item.body || "", url: item.url || "/", sticky, sound: settings.sound };
  w.loadFile(path.join(__dirname, "popup.html"), { hash: encodeURIComponent(JSON.stringify(data)) });
  w.once("ready-to-show", () => w.showInactive());
  w.on("closed", () => { const i = popups.indexOf(w); if (i >= 0) popups.splice(i, 1); layout(); });
  popups.push(w); layout();
}
function openSite(url) {
  const p = typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : "/";
  shell.openExternal(SITE + p);
}
ipcMain.on("popup-open", (e, url) => { openSite(url); const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });
ipcMain.on("popup-close", (e) => { const w = BrowserWindow.fromWebContents(e.sender); if (w) w.close(); });

// ---------- đăng nhập ----------
function showLogin() {
  stopPoll();
  if (loginWin && !loginWin.isDestroyed()) { loginWin.show(); loginWin.focus(); return; }
  loginWin = new BrowserWindow({
    width: 420, height: 540, useContentSize: true, resizable: false, maximizable: false, minimizable: true, fullscreenable: false,
    title: "Glab Thông báo", backgroundColor: "#FFFDF9", autoHideMenuBar: true, show: false, icon: iconImage(),
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false },
  });
  loginWin.setMenu(null);
  loginWin.loadFile(path.join(__dirname, "login.html"), { hash: encodeURIComponent(sess.email || "") });
  loginWin.once("ready-to-show", () => { loginWin.show(); if (isMac) app.focus({ steal: true }); });
  loginWin.on("closed", () => { loginWin = null; });
}
ipcMain.handle("login", async (_e, email, password) => {
  try {
    await login(String(email || "").trim(), String(password || ""));
    seen = new Set(); firstTick = true; writeJson("da-xem.json", []);
    setTimeout(() => {
      if (loginWin && !loginWin.isDestroyed()) loginWin.close();
      showPopup({ title: "Đã bật Glab Thông báo", body: "App tự chạy khi bật máy, biểu tượng nằm " + (isMac ? "trên thanh menu, góc phải trên." : "cạnh đồng hồ, góc phải dưới."), url: "/" });
    }, 200);
    startPoll();
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
});

// ---------- hỏi hộp thư ----------
function startPoll() { stopPoll(); timer = setInterval(tick, rtLive ? POLL_LIVE_MS : POLL_MS); tick(); if (sess.uid) startRealtime(); }
function stopPoll() { if (timer) clearInterval(timer); timer = null; }
function resetPollTimer() { if (!timer) return; clearInterval(timer); timer = setInterval(tick, rtLive ? POLL_LIVE_MS : POLL_MS); }

// ---------- kết nối tức thì (Supabase Realtime, kênh riêng 'inbox:<id người dùng>') ----------
// Máy chủ có tin mới thì gửi tín hiệu 'new', app hỏi hộp thư ngay. Mất kết nối thì vẫn còn hỏi định kỳ.
function startRealtime() {
  if (rt || !sess.uid || !sess.refresh) return;
  try {
    const { RealtimeClient } = require("@supabase/realtime-js");
    rt = new RealtimeClient(SUPA.replace(/^http/, "ws") + "/realtime/v1", {
      params: { apikey: KEY },
      transport: require("ws"),
      accessToken: async () => { try { return await ensureAccess(); } catch { return null; } },
      heartbeatIntervalMs: 25000,
    });
    rtChannel = rt.channel("inbox:" + sess.uid, { config: { private: true } });
    rtChannel.on("broadcast", { event: "new" }, () => tick());
    rtChannel.subscribe((st) => {
      const live = st === "SUBSCRIBED";
      if (live !== rtLive) { rtLive = live; resetPollTimer(); updateTray(); if (live) tick(); }
    });
  } catch { rt = null; rtChannel = null; }
}
function stopRealtime() {
  try { if (rtChannel) rtChannel.unsubscribe(); if (rt) rt.disconnect(); } catch {}
  rt = null; rtChannel = null; if (rtLive) { rtLive = false; resetPollTimer(); }
}

async function tick() {
  if (!sess.refresh) return;
  if (busy) { again = true; return; } // tín hiệu đến lúc đang hỏi: hỏi lại ngay sau đó
  busy = true;
  try {
    const items = (await rpc("api_push_inbox", { limit: 20 })) || [];
    status = rtLive ? "đang nhận thông báo (tức thì)" : "đang nhận thông báo";
    const fresh = items.filter((it) => it && it.id != null && !seen.has(String(it.id))).reverse(); // cũ trước, mới sau
    const cutoff = Date.now() - 3 * 3600 * 1000;
    const freshLogin = seen.size === 0 && firstTick;
    let shown = 0;
    for (const it of fresh) {
      seen.add(String(it.id));
      if (freshLogin) continue; // mới đăng nhập: tin cũ coi như đã xem
      // Lần hỏi đầu sau khi bật máy: chỉ hiện tin trong 3 giờ gần đây, tối đa 3 tin.
      if (firstTick && (new Date(it.created_at).getTime() < cutoff || shown >= 3)) continue;
      showPopup(it); shown++;
    }
    if (fresh.length) saveSeen();
    firstTick = false;
  } catch (e) {
    if (e.code === 401 && !sess.refresh) { status = "cần đăng nhập lại"; busy = false; showLogin(); return; }
    status = e.code === 0 ? "mất mạng, đang thử lại" : e.code === 404 ? "máy chủ chưa sẵn sàng" : "lỗi " + e.code + ", đang thử lại";
  } finally { busy = false; updateTray(); if (again) { again = false; setTimeout(tick, 300); } }
}

// ---------- biểu tượng + menu ----------
function iconImage() { return nativeImage.createFromPath(path.join(__dirname, "logo.png")); }
function updateTray() {
  if (!tray) return;
  tray.setToolTip("Glab Thông báo · " + status);
  const loggedIn = !!sess.refresh;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: loggedIn ? (sess.email || "Đã đăng nhập") + " · " + status : "Chưa đăng nhập", enabled: false },
    { type: "separator" },
    { label: "Mở Glab", click: () => openSite("/") },
    loggedIn
      ? { label: "Thử hiện thông báo", click: () => showPopup({ title: "Thông báo thử", body: "Máy này đã nhận được thông báo của Glab.", url: "/" }) }
      : { label: "Đăng nhập…", click: showLogin },
    { label: "Kiểm tra ngay", enabled: loggedIn, click: () => tick() },
    { type: "separator" },
    { label: "Tiếng chuông", type: "checkbox", checked: settings.sound, click: (m) => { settings.sound = m.checked; writeJson("cai-dat.json", settings); } },
    { label: "Tự chạy khi bật máy", type: "checkbox", checked: settings.autostart, click: (m) => { settings.autostart = m.checked; writeJson("cai-dat.json", settings); applyAutostart(); } },
    { label: "Phiên bản " + app.getVersion(), enabled: false },
    upd.mac
      ? { label: "⬇ Tải bản mới " + upd.mac, click: openMacDownload }
      : { label: upd.label, enabled: !upd.busy, click: () => checkUpdate(true) },
    { type: "separator" },
    { label: "Đăng xuất", enabled: loggedIn, click: () => { clearSession(); status = "chưa đăng nhập"; updateTray(); showLogin(); } },
    { label: "Thoát (tắt thông báo)", click: () => app.exit(0) },
  ]));
}
function applyAutostart() {
  if (!app.isPackaged) return;
  try { app.setLoginItemSettings({ openAtLogin: settings.autostart, openAsHidden: true }); } catch {}
}

app.on("second-instance", () => {
  if (!sess.refresh) showLogin();
  else showPopup({ title: "Glab Thông báo đang chạy", body: "Biểu tượng nằm " + (isMac ? "trên thanh menu, góc phải trên." : "cạnh đồng hồ, góc phải dưới (có thể nằm trong mũi tên ^)."), url: "/" });
});
app.on("window-all-closed", () => { /* vẫn chạy nền */ });

app.whenReady().then(() => {
  if (isMac && app.dock) app.dock.hide();
  if (process.platform === "win32") app.setAppUserModelId("vn.glab.thongbao");
  settings = Object.assign(settings, readJson("cai-dat.json", {}));
  seen = new Set((readJson("da-xem.json", []) || []).map(String));
  applyAutostart();

  const img = iconImage().resize({ width: isMac ? 18 : 16, height: isMac ? 18 : 16, quality: "best" });
  tray = new Tray(img);
  tray.setToolTip("Glab Thông báo");
  if (!isMac) tray.on("click", () => tray.popUpContextMenu());
  updateTray();

  if (loadSession()) startPoll(); else showLogin();
  if (!app.isPackaged && process.env.GLAB_DEMO) {
    showPopup({ title: "Lời mời họp: Họp giao ban tuần", body: "Thứ Sáu 26/12 · 09:00 tại Phòng họp tầng 3. Bấm để trả lời.", url: "/" });
    setTimeout(() => showPopup({ title: "Sắp họp: Ăn uống noel", body: "Bắt đầu lúc 11:00 (còn 15 phút).", tag: "rem-1", url: "/" }), 800);
  }
  powerMonitor.on("resume", () => setTimeout(tick, 5000));
  powerMonitor.on("unlock-screen", () => setTimeout(tick, 2000));

  // Tự kiểm tra bản mới sau 1 phút rồi 6 tiếng/lần; người dùng bấm "Kiểm tra cập nhật" thì kiểm ngay.
  if (app.isPackaged) { setTimeout(() => checkUpdate(false), 60000); setInterval(() => checkUpdate(false), 6 * 3600 * 1000); }
});

// ---------- cập nhật ----------
// Windows: electron-updater tự tải từ GitHub Releases rồi cài lại, mở lại app.
// Mac: không có chứng chỉ Apple nên không tự cài được → báo có bản mới, bấm là tải file .dmg đúng loại chip.
const REL = "https://github.com/glab-pharma/glab-thong-bao/releases/latest/download/";
const UPD_LABEL = "Kiểm tra cập nhật";
let upd = { label: UPD_LABEL, busy: false, mac: null, manual: false };
let updater = null;
function setUpd(patch) { Object.assign(upd, patch); updateTray(); }
function newer(a, b) { // a > b ?
  const x = String(a).replace(/^v/, "").split(".").map(Number), y = String(b).split(".").map(Number);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
function openMacDownload() { shell.openExternal(REL + "GlabThongBao-Mac-" + (process.arch === "arm64" ? "arm64" : "x64") + ".dmg"); }
function updInfo(title, body) { showPopup({ title, body, url: "/" }); }

function getUpdater() {
  if (updater) return updater;
  const { autoUpdater } = require("electron-updater");
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("update-available", (i) => {
    setUpd({ busy: true, label: "Đang tải bản " + i.version + "…" });
    if (upd.manual) updInfo("Có bản mới " + i.version, "Đang tải về. Xong app sẽ tự cài và mở lại (vài giây).");
  });
  autoUpdater.on("download-progress", (p) => setUpd({ label: "Đang tải bản mới " + Math.round(p.percent || 0) + "%" }));
  autoUpdater.on("update-not-available", () => {
    setUpd({ busy: false, label: UPD_LABEL });
    if (upd.manual) updInfo("Đang dùng bản mới nhất", "Phiên bản " + app.getVersion() + ".");
  });
  autoUpdater.on("update-downloaded", () => { setUpd({ label: "Đang cài bản mới…" }); setTimeout(() => autoUpdater.quitAndInstall(true, true), 2000); });
  autoUpdater.on("error", () => {
    setUpd({ busy: false, label: UPD_LABEL });
    if (upd.manual) updInfo("Chưa kiểm tra được cập nhật", "Kiểm tra mạng rồi bấm lại \"Kiểm tra cập nhật\".");
  });
  return (updater = autoUpdater);
}

async function checkUpdate(manual) {
  if (upd.busy) return;
  upd.manual = manual;
  if (!app.isPackaged) { if (manual) updInfo("Bản chạy thử", "Chỉ bản cài đặt mới kiểm tra cập nhật được."); return; }
  if (!isMac) {
    try { setUpd({ busy: true, label: "Đang kiểm tra…" }); await getUpdater().checkForUpdates(); }
    catch { setUpd({ busy: false, label: UPD_LABEL }); if (manual) updInfo("Chưa kiểm tra được cập nhật", "Kiểm tra mạng rồi bấm lại."); }
    return;
  }
  setUpd({ busy: true, label: "Đang kiểm tra…" });
  try {
    const r = await fetch("https://api.github.com/repos/glab-pharma/glab-thong-bao/releases/latest", { headers: { Accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(String(r.status));
    const v = String((await r.json()).tag_name || "").replace(/^v/, "");
    if (v && newer(v, app.getVersion())) {
      setUpd({ busy: false, label: UPD_LABEL, mac: v });
      updInfo("Có bản mới " + v, manual ? "Đang tải file cài. Mở file vừa tải, kéo Glab Thông báo vào Applications (chọn Thay thế)."
        : "Bấm biểu tượng Glab trên thanh menu → \"Tải bản mới\".");
      if (manual) openMacDownload();
    } else {
      setUpd({ busy: false, label: UPD_LABEL, mac: null });
      if (manual) updInfo("Đang dùng bản mới nhất", "Phiên bản " + app.getVersion() + ".");
    }
  } catch {
    setUpd({ busy: false, label: UPD_LABEL });
    if (manual) updInfo("Chưa kiểm tra được cập nhật", "Kiểm tra mạng rồi bấm lại.");
  }
}
