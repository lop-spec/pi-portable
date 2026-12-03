import { BrowserWindow, Menu, nativeImage, screen, Tray } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

// Pi Web and Freehand share the window/tray behavior, but neither shares an
// Electron userData directory or shuts down the other one's runtime.
export function createDesktopWindow({ title, appHome, origin, partition, smoke, background, audit, icon, isClosing, onQuit }) {
  const windowFile = path.join(appHome, 'window.json');
  let saved = {}, tray;
  let showRequested = !background;
  try { saved = JSON.parse(fs.readFileSync(windowFile, 'utf8')) ?? {}; }
  catch (error) { if (error.code !== 'ENOENT') audit('window preferences unavailable: ' + error.message); }
  const b = saved.bounds;
  const bounds = b && ['x', 'y', 'width', 'height'].every(key => Number.isFinite(b[key])) && b.width > 0 && b.height > 0
    && screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x+a.width && b.y < a.y+a.height && b.x+b.width > a.x && b.y+b.height > a.y) ? b : {};
  Menu.setApplicationMenu(null);
  const win = new BrowserWindow({ title, width: 1160, height: 800, ...bounds, backgroundColor: '#17181c', show: false,
    ...(icon && { icon }), webPreferences: { partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, devTools: false, ...(smoke && { offscreen: true }) } });
  function remember() {
    if (win.isDestroyed() || smoke) return;
    try {
      const url = new URL(win.webContents.getURL() || origin);
      fs.writeFileSync(windowFile, JSON.stringify({ bounds: win.getNormalBounds(), maximized: win.isMaximized(),
        route: url.origin === origin && url.pathname === '/' ? url.pathname + url.search : '/' }));
    } catch (error) { audit('window preferences not saved: ' + error.message); }
  }
  function show() {
    showRequested = true;
    if (win.isDestroyed() || smoke) return;
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  }
  win.once('ready-to-show', () => {
    audit(`ui-ready ms=${Math.round(performance.now())}`);
    if (!smoke && showRequested && !win.isDestroyed()) { if (saved.maximized) win.maximize(); win.show(); }
  });
  if (!smoke) {
    tray = new Tray(nativeImage.createFromPath(icon));
    tray.setToolTip(title);
    tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开会话', click: show }, { label: '退出', click: onQuit }]));
    tray.on('click', show);
    win.on('close', event => { remember(); if (!isClosing()) { event.preventDefault(); win.hide(); } });
    win.once('closed', () => tray.destroy());
  }
  return { win, remember, show, route: typeof saved.route === 'string' && /^\/(?:\?|$)/u.test(saved.route) ? saved.route : '/' };
}
