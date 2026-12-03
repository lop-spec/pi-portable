import { BrowserWindow, WebContentsView, shell } from 'electron';
import { installDesktopLinks } from './links.mjs';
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
  let view, target, pending, launchFolder, handled, shown = false;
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
    // Electron throws if unhandle() is called before this partition has a handler.
    if (handled !== session) session.protocol.handle('https', async request => {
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
    handled = session;
    const links = { origin: FREEHAND_ORIGIN, openExternal, onError: () => {}, openLocal };
    async function openLocal(url) {
      const preview = new BrowserWindow({ parent: win, show: false,
        webPreferences: { session, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, devTools: false, plugins: true } });
      installDesktopLinks(preview.webContents, links);
      try { await preview.loadURL(url); if (!preview.isDestroyed()) preview.show(); }
      catch (error) { if (!preview.isDestroyed()) preview.destroy(); throw error; }
    }
    installDesktopLinks(contents, links);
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
