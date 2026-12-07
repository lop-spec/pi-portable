import { app, BrowserWindow, dialog, Menu, shell, Tray, nativeImage, screen } from 'electron';
import { desktopAssets } from './static-assets.mjs';
import { publishGoalEndpoint } from './goal-execution.mjs';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopMutationOrigin, localFetch, waitForBackend } from './local-http.mjs';
import { installDesktopLinks } from './links.mjs';
import { goalFetch, isGoalUrl } from './goal-transport.mjs';
import { createFreehandView, FREEHAND_CONTROL } from './freehand-view.mjs';
import { DESKTOP_APP_ID, desktopIdentity, applyWindowIdentity, loadDesktopIcon } from './identity.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const smoke = process.argv.includes('--desktop-smoke');
const profileSwitch = process.argv.find(arg => arg.startsWith('--desktop-profile='))?.slice('--desktop-profile='.length);
const appHome = path.resolve(profileSwitch || process.env.PI_DESKTOP_PROFILE || path.join(app.getPath('appData'), 'PiWebDesktop'));
fs.mkdirSync(appHome, { recursive: true });
app.setPath('userData', appHome);
app.setName('Pi Web');
if (process.platform === 'win32') app.setAppUserModelId(DESKTOP_APP_ID);
const identity = desktopIdentity(root, appHome);
app.commandLine.appendSwitch('no-proxy-server'); // only the separate Codex worker uses the user's proxy
app.commandLine.appendSwitch('disable-background-networking');
let config;
try { config = JSON.parse(fs.readFileSync(path.join(appHome, 'desktop.json'), 'utf8').replace(/^\uFEFF/u, '')); }
catch (error) {
  if (!smoke) dialog.showErrorBox('Pi Web', '桌面版配置无法读取：' + path.join(appHome, 'desktop.json'));
  throw error;
}
const { data, packageRoot, node, accountHomes, egress = 10808 } = config;
const freehand = config.freehand === true;
for (const dir of [data, packageRoot, node, ...[accountHomes].filter(Boolean)]) if (!path.isAbsolute(dir) || !fs.existsSync(dir)) throw new Error('Pi Web 桌面版配置路径不存在');
if (!Number.isInteger(egress) || egress < 1 || egress > 65535) throw new Error('代理配置无效');
const origin = 'https://piweb.invalid';
const allowedUrl = value => { try { return new URL(value).origin === origin; } catch { return false; } };
const pipe = `\\\\.\\pipe\\piweb-desktop-${randomBytes(24).toString('hex')}`;
const secret = randomBytes(32).toString('hex');
const goalKey = randomBytes(32).toString('hex');
const background = process.argv.includes('--desktop-background');
let showRequested = !background;
let worker, win, tray, unregisterGoalEndpoint, closing = false;
const windowFile = path.join(appHome, 'window.json');
let windowState = {};
try { windowState = JSON.parse(fs.readFileSync(windowFile, 'utf8')) ?? {}; } catch (error) { if (error.code !== 'ENOENT') console.error('Window preferences unavailable:', error.message); }
const showWindow = () => { showRequested = true; if (!win || win.isDestroyed()) return; if (win.isMinimized()) win.restore(); win.show(); win.focus(); };
function rememberWindow() {
  if (!win || win.isDestroyed() || smoke) return;
  try {
    const url = new URL(win.webContents.getURL() || origin);
    fs.writeFileSync(windowFile, JSON.stringify({ bounds: win.getNormalBounds(), maximized: win.isMaximized(), route: url.origin === origin && url.pathname === '/' ? url.pathname + url.search : '/' }));
  } catch (error) { audit('window preferences not saved: ' + error.message); }
}
const audit = (entry) => fs.appendFileSync(path.join(appHome, 'desktop.log'), `${new Date().toISOString()} ${entry}\n`);
async function startWorker() {
  const fd = fs.openSync(path.join(appHome, 'backend.log'), 'a');
  try {
    worker = spawn(node, [path.join(root, 'src', 'desktop', 'backend.mjs')], {
      windowsHide: true, cwd: root, stdio: ['ignore', fd, fd, 'ipc'],
    });
  } finally { fs.closeSync(fd); }
  const ready = new Promise((resolve, reject) => {
    const onMessage = event => {
      if (event?.type !== 'ready' && event?.type !== 'fatal') return;
      worker.off('message', onMessage);
      if (event.type === 'ready') resolve(event.pid);
      else reject(new Error(String(event.message || 'IPC 启动失败')));
    };
    worker.on('message', onMessage);
    worker.once('error', reject);
    worker.once('exit', code => {
      worker.off('message', onMessage);
      unregisterGoalEndpoint?.();
      if (closing) return;
      audit(`worker exit code=${code}`);
      reject(new Error(`Pi 内核退出（${code}）`));
      // Preserve the conversation and unsent draft; the user can explicitly
      // restart from the existing desktop controls instead of losing the UI.
      if (win && !win.isDestroyed() && win.isVisible() && !smoke) {
        void dialog.showMessageBox(win, { type: 'error', message: 'Pi 内核已退出', detail: '未发送内容仍保留在会话中。重新启动后再发送。', buttons: ['保留会话', '重新启动'], defaultId: 0 }).then(({ response }) => { if (response === 1) { app.relaunch(); app.quit(); } });
      }
    });
  });
  worker.send({ data, packageRoot, pipe, secret, goalKey, accountHomes, egress, appHome, freehand });
  return ready;
}
function shutdown() {
  if (closing) return;
  closing = true;
  unregisterGoalEndpoint?.();
  if (worker?.connected) worker.disconnect();
}
app.on('before-quit', () => { rememberWindow(); closing = true; });
app.on('will-quit', () => { unregisterGoalEndpoint?.(); if (worker?.connected) worker.disconnect(); });
app.on('window-all-closed', () => app.quit());
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_event, argv) => { if (!argv.includes('--desktop-background')) showWindow(); });
  void app.whenReady().then(async () => {
    loadDesktopIcon(nativeImage, identity);
    const ready = startWorker();
    void ready.catch(error => audit('backend unavailable: ' + error.message));
    const serveAsset = desktopAssets(packageRoot, path.join(root, 'src/piweb-archive-ui.js'));
    const saved = windowState.bounds;
    const bounds = saved && ['x','y','width','height'].every(key => Number.isFinite(saved[key])) && saved.width > 0 && saved.height > 0
      && screen.getAllDisplays().some(({ workArea: a }) => saved.x < a.x+a.width && saved.y < a.y+a.height && saved.x+saved.width > a.x && saved.y+saved.height > a.y) ? saved : {};
    Menu.setApplicationMenu(null); // remove the native File/Edit/View row, not the window title bar
    win = new BrowserWindow({ title: 'Pi Web', icon: identity.icon, width: 1160, height: 800, ...bounds, backgroundColor: '#17181c', show: false,
      webPreferences: { partition: 'persist:piweb', sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, ...(smoke ? { offscreen: true } : {}) } });
    applyWindowIdentity(win, identity);
    const freehandControl = freehand ? createFreehandView(win, origin) : null;
    const contents = win.webContents;
    const session = contents.session;
    // Discard only the obsolete PWA layer, never cookies, drafts or localStorage.
    await session.clearStorageData({ origin, storages: ['serviceworkers', 'cachestorage'] });
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowedUrl(details.url) && !isGoalUrl(details.url) && !/^(?:data|blob):/u.test(details.url) }));
    session.protocol.handle('https', async (request) => {
      if (isGoalUrl(request.url)) return goalFetch(request);
      if (!allowedUrl(request.url)) return new Response(null, { status: 403 });
      if (freehandControl && new URL(request.url).pathname === FREEHAND_CONTROL) return freehandControl(request);
      const extraHeaders = { 'x-pi-desktop-key': secret };
      const mutationOrigin = desktopMutationOrigin(request, origin);
      if (mutationOrigin) extraHeaders.origin = mutationOrigin;
      try {
        const asset = await serveAsset(request);
        if (asset) return asset;
        await waitForBackend(ready, request.signal);
        return await localFetch(request, undefined, { socketPath: pipe }, { extraHeaders });
      }
      catch { return new Response('本地 Pi 内核连接失败', { status: 502 }); }
    });
    const reportLinkError = error => {
      audit(`link open failed: ${error?.code || error?.name || 'error'}`);
      if (!smoke && !win.isDestroyed()) void dialog.showMessageBox(win, { type: 'warning', message: '无法打开链接', detail: '请检查系统默认浏览器或对应的查看程序。' });
    };
    const linkCheck = [];
    const openExternal = smoke ? async url => { linkCheck.push(url); } : url => shell.openExternal(url);
    const previews = new Set();
    const openLocal = async url => {
      const target = new URL(url);
      const pdf = /^\/api\/files\/.*\.pdf$/iu.test(target.pathname) && target.searchParams.get('type') === 'read';
      const preview = new BrowserWindow({ parent: win, title: 'Pi Web', icon: identity.icon, width: 1040, height: 760, show: false,
        webPreferences: { session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, plugins: pdf } });
      applyWindowIdentity(preview, identity);
      previews.add(preview);
      preview.once('closed', () => previews.delete(preview));
      installDesktopLinks(preview.webContents, { origin, openExternal, openLocal, onError: reportLinkError });
      try {
        await preview.loadURL(url);
        if (!smoke && !preview.isDestroyed()) preview.show();
      } catch (error) {
        if (!preview.isDestroyed()) preview.destroy();
        if (error.code !== 'ERR_ABORTED') throw error; // Chromium may hand off downloads instead of rendering
      }
    };
    installDesktopLinks(contents, { origin, openExternal, openLocal, onError: reportLinkError });
    win.once('ready-to-show', () => {
      audit(`ui-ready ms=${Math.round(performance.now())}`);
      if (!smoke && showRequested && !win.isDestroyed()) { if (windowState.maximized) win.maximize(); win.show(); }
    });
    if (!smoke) {
      tray = new Tray(identity.icon);
      tray.setToolTip('Pi Web');
      tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开会话', click: showWindow }, { label: '退出', click: () => app.quit() }]));
      tray.on('click', showWindow);
      win.on('close', event => { rememberWindow(); if (!closing) { event.preventDefault(); win.hide(); } });
    }
    const route = typeof windowState.route === 'string' && /^\/(?:\?|$)/u.test(windowState.route) ? windowState.route : '/';
    await win.loadURL(origin + route);
    const pid = await ready;
    if (!smoke) {
      try { unregisterGoalEndpoint = publishGoalEndpoint(appHome, pipe, goalKey); }
      catch (error) { audit(`goal execution endpoint failed: ${error.code || error.name}`); }
    }
    audit(`ready main=${process.pid} worker=${pid}${smoke ? ' smoke' : ''} ms=${Math.round(performance.now())}`);
    if (smoke && process.argv.includes('--desktop-file-menu-smoke')) {
      // Invalid inputs cannot open a GUI or change the clipboard; the backend's
      // validation status still tells us exactly which guard each request reached.
      const result = await contents.executeJavaScript(`(async () => {
        const post = async (body, referrerPolicy) => {
          const r = await fetch('/api/open-local-file', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), referrerPolicy,
          });
          return r.status;
        };
        return {
          ordinary: await post({}),
          withoutReferrer: await post({}, 'no-referrer'),
          actionValidation: await Promise.all(['file','path','copy_file'].map(action => post({action, path:'relative.md'}))),
        };
      })()`);
      audit(`file menu smoke ${JSON.stringify(result)}`);
      if (result.ordinary !== 400 || result.withoutReferrer !== 403 || result.actionValidation.some(status => status !== 400)) {
        throw new Error('desktop file menu: same-origin or path guard failed');
      }
      app.quit();
      return;
    }
    if (smoke && process.argv.includes('--desktop-auto-reset-smoke')) {
      if (!profileSwitch || accountHomes || egress !== 1) throw new Error('Use an isolated desktop smoke profile without account homes');
      const { smokeDesktopAutoReset } = await import('./auto-reset-smoke.mjs');
      audit(`auto-reset smoke ${JSON.stringify(await smokeDesktopAutoReset(contents, appHome))}`);
      app.quit();
      return;
    }
    if (smoke) {
      const result = await contents.executeJavaScript(`(async () => {
        const r = await fetch('/api/sessions');
        const p = await fetch('/api/projects');
        const q = await fetch('/__pi_account_usage', { cache: 'no-store' });
        const j = await r.json(), quota = await q.json();
        return { sessionsStatus:r.status, projectsStatus:p.status, json:typeof j === 'object', document:document.body?.innerText.length > 30, scripts:document.scripts.length,
          quotaStatus:q.status, quotaShape:Array.isArray(quota.accounts), quotaUi:window.__piAccountUsageUiVersion };
      })()`);
      const menuRemoved = Menu.getApplicationMenu() === null && !win.isMenuBarVisible();
      audit(`smoke ${JSON.stringify({ ...result, menuRemoved })}`);
      if (result.sessionsStatus !== 200 || result.projectsStatus !== 200 || !result.json || !result.document || result.scripts < 2 || !menuRemoved || result.quotaStatus !== 200 || !result.quotaShape || !result.quotaUi) throw new Error('desktop smoke: page, local API, quota or native menu failed');
      const { smokeDesktopLinks } = await import('./links-smoke.mjs');
      audit(`links smoke ${JSON.stringify(await smokeDesktopLinks(contents, origin, linkCheck, previews))}`);
      if (process.argv.includes('--desktop-goal-smoke')) {
        const { smokeDesktopGoal } = await import('./goal-smoke.mjs');
        audit(`goal smoke ${JSON.stringify(await smokeDesktopGoal(contents))}`);
      }
      app.quit();
    }
  }).catch(error => {
    audit(`failed ${error.message}`);
    if (!smoke && win && worker?.exitCode !== null) return;
    if (!smoke && !background) dialog.showErrorBox('Pi Web', error.message);
    shutdown();
    app.exit(1);
  });
}
