import { WebContentsView, shell } from 'electron';
import { FREEHAND_CONTROL, FREEHAND_ORIGIN, bootstrapFreehandScript, forwardFreehand, freehandFolder, samePiControl, startFreehand } from './freehand-runtime.mjs';

const owns = value => { try { return new URL(value).origin === FREEHAND_ORIGIN; } catch { return false; } };
const boot = '/_piweb/start';
const bootPage = '<!doctype html><html><head><meta charset="utf-8"><title>Freehand</title></head><body></body></html>';
const reply = (status, data) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const topBar = 42;

// Freehand is a separate top-level view, not an iframe in the Pi renderer.
// It uses the official web workbench + daemon. Nothing serialises its turns
// into Pi messages or converts its tool calls into Pi tools.
export function createFreehandView(win, piOrigin, { start = startFreehand, folder = freehandFolder, openExternal = url => shell.openExternal(url) } = {}) {
  let view, target, pending, launchFolder, shown = false;
  function resize() {
    if (!view || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    view.setBounds({ x: 0, y: topBar, width, height: Math.max(0, height - topBar) });
  }
  win.on('resize', resize);
  win.once('closed', () => { if (view && !view.webContents.isDestroyed()) view.webContents.close(); });
  function prepare() {
    if (view && !view.webContents.isDestroyed()) return;
    view = new WebContentsView({ webPreferences: { partition: 'persist:piweb-freehand',
      sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false } });
    const contents = view.webContents;
    const session = contents.session;
    session.setPermissionRequestHandler((_source, permission, done) => done(permission === 'clipboard-sanitized-write'));
    session.setPermissionCheckHandler((_source, permission) => permission === 'clipboard-sanitized-write');
    void session.protocol.unhandle('https');
    session.protocol.handle('https', async request => {
      if (!owns(request.url)) {
        // Preserve upstream's external favicon images, not external documents in this view.
        const url = new URL(request.url);
        if (request.method === 'GET' && request.headers.get('sec-fetch-dest') === 'image'
          && (url.hostname === 'www.google.com' || url.hostname.endsWith('.gstatic.com'))) {
          return session.fetch(request, { bypassCustomProtocolHandlers: true });
        }
        return new Response(null, { status: 403 });
      }
      if (!target) return reply(503, { error: 'Freehand 未启动' });
      const route = new URL(request.url).pathname;
      if (route === boot) return new Response(bootPage, { headers: { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'none'; frame-ancestors 'none'", 'cache-control': 'no-store' } });
      try { return await forwardFreehand(request, target); }
      catch { return reply(502, { error: 'Freehand 本机服务未响应' }); }
    });
    contents.on('will-navigate', event => { if (!owns(event.url)) event.preventDefault(); });
    contents.setWindowOpenHandler(({ url }) => {
      if (owns(url)) return { action: 'allow', overrideBrowserWindowOptions: { parent: win, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } } };
      try {
        const safe = new URL(url);
        if (['http:', 'https:'].includes(safe.protocol) && !safe.username && !safe.password) void Promise.resolve(openExternal(url)).catch(() => {});
      } catch { /* invalid or non-HTTP link */ }
      return { action: 'deny' };
    });
    view.setVisible(false);
    resize();
    win.contentView.addChildView(view);
  }
  async function open(cwd, fresh) {
    if (pending) return pending;
    const promise = (async () => {
      const previousPort = target?.port;
      // Start the real packaged CLI, and resolve the project with WSL's own rules.
      target = await start();
      launchFolder = fresh ? await folder(cwd) : null;
      if (win.isDestroyed()) return;
      prepare();
      if (fresh) {
        await view.webContents.loadURL(FREEHAND_ORIGIN + boot);
        await view.webContents.executeJavaScript(bootstrapFreehandScript(launchFolder));
      }
      if (fresh || !view.webContents.getURL() || previousPort !== target.port) await view.webContents.loadURL(FREEHAND_ORIGIN + '/');
      if (!shown || !view) return;
      resize();
      view.setVisible(true);
      if (win.isFocused()) view.webContents.focus();
    })();
    pending = promise;
    try { return await promise; }
    finally { if (pending === promise) pending = undefined; }
  }
  return async request => {
    if (!samePiControl(request, piOrigin)) return reply(403, { error: '仅 Pi Web 桌面会话可以切换 Agent' });
    let data;
    try { data = await request.json(); } catch { return reply(400, { error: 'Agent 切换请求无效' }); }
    if (data?.action === 'close') {
      shown = false;
      view?.setVisible(false);
      if (win.isFocused()) win.webContents.focus();
      return reply(200, { open: false });
    }
    if (data?.action !== 'open') return reply(400, { error: 'Agent 切换请求无效' });
    shown = true;
    try { await open(data.cwd ?? null, data.fresh === true); return reply(200, { open: shown }); }
    catch (error) { return reply(503, { error: error instanceof Error ? error.message : 'Freehand 未启动' }); }
  };
}

export { FREEHAND_CONTROL };
