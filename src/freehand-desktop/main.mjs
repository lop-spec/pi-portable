import { app, BrowserWindow, dialog, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopWindow } from '../desktop/desktop-window.mjs';
import { installDesktopLinks } from '../desktop/links.mjs';
import { forwardNative, origin, owns, startNative } from './runtime.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const runtime = path.resolve(directory, '../../runtime');
const smoke = process.argv.includes('--desktop-smoke');
const background = process.argv.includes('--desktop-background');
const profileArg = process.argv.find(a => a.startsWith('--desktop-profile='))?.split('=').slice(1).join('=');
const profile = path.resolve(profileArg || path.join(app.getPath('appData'), 'FreehandDesktop'));
const icon = path.join(runtime, 'freehand.ico');
app.setName('Freehand');
app.setAppUserModelId('lop-spec.FreehandDesktop');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.commandLine.appendSwitch('no-proxy-server');
app.commandLine.appendSwitch('disable-background-networking');
const audit = text => fs.appendFileSync(path.join(profile, 'desktop.log'), `${new Date().toISOString()} ${text}\n`);
let window, closing = false, showEarly = false;
app.on('before-quit', () => { closing = true; window?.remember(); });
app.on('window-all-closed', () => app.quit());

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', (_, args) => {
    if (!args.includes('--desktop-background')) { showEarly = true; window?.show(); }
  });
  void app.whenReady().then(async () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(profile, 'desktop.json'), 'utf8').replace(/^\uFEFF/u, ''));
    const piProfile = cfg.piProfile || path.join(app.getPath('appData'), 'PiWebDesktop');
    if (!path.isAbsolute(piProfile) || !path.isAbsolute(cfg.git) || !fs.existsSync(path.join(cfg.git, 'bin', 'bash.exe')) ||
        !fs.existsSync(path.join(cfg.git, 'cmd', 'git.exe'))) throw new Error('找不到 Git Bash 或 Pi Web 的本机配置');
    const endpoint = await startNative(path.join(runtime, 'python', 'python.exe'), path.join(runtime, 'desktop-start.py'),
      profile, piProfile, path.join(directory, 'model-worker.mjs'), cfg.git);
    window = createDesktopWindow({ title: 'Freehand', appHome: profile, origin, partition: 'persist:piweb-freehand',
      smoke, background: background && !showEarly, audit, icon, isClosing: () => closing, onQuit: () => app.quit() });
    const { win } = window;
    const contents = win.webContents;
    const ses = contents.session;
    ses.setPermissionRequestHandler((_, permission, reply) => reply(permission === 'clipboard-sanitized-write'));
    ses.setPermissionCheckHandler((_, permission) => permission === 'clipboard-sanitized-write');
    ses.protocol.handle('https', async request => {
      if (!owns(request.url)) {
        const { hostname } = new URL(request.url);
        if (request.method === 'GET' && request.headers.get('sec-fetch-dest') === 'image' &&
            (hostname === 'www.google.com' || hostname.endsWith('.gstatic.com'))) {
          return ses.fetch(request, { bypassCustomProtocolHandlers: true });
        }
        return new Response(null, { status: 403 });
      }
      try { return await forwardNative(request, endpoint); }
      catch { return new Response('Freehand 本机服务未响应', { status: 502 }); }
    });
    ses.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !/^(?:https|blob|data):/u.test(details.url) }));
    const links = { origin, openExternal: url => shell.openExternal(url), onError: error => audit(`link open failed: ${error?.code || error?.name || 'error'}`),
      async openLocal(url) {
        const preview = new BrowserWindow({ parent: win, title: 'Freehand', show: false, width: 1040, height: 760,
          webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, plugins: true } });
        installDesktopLinks(preview.webContents, links);
        try { await preview.loadURL(url); if (!smoke && !preview.isDestroyed()) preview.show(); }
        catch (error) { if (!preview.isDestroyed()) preview.destroy(); if (error.code !== 'ERR_ABORTED') throw error; }
      } };
    installDesktopLinks(contents, links);
    await win.loadURL(origin + window.route);
    audit(`ready main=${process.pid} native=${endpoint.version}${smoke ? ' smoke' : ''}`);
    if (smoke) {
      if (!profileArg) throw new Error('Use an isolated Freehand test profile');
      const { smokeWindow } = await import('./smoke.mjs');
      await smokeWindow(win, profile, audit);
      app.quit();
    }
  }).catch(error => {
    // The subprocess command line/stdout can contain a local token; never echo it.
    audit(`startup failed: ${error.code || error.name}`);
    if (!background && !smoke) dialog.showErrorBox('Freehand', '启动失败。请检查 Git Bash、Pi Web 模型配置和 Freehand 本机日志。');
    app.exit(1);
  });
}
