const { app, BrowserWindow, nativeImage, shell } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const root = path.resolve(__dirname, '../..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'piweb-icon-electron-'));
app.setPath('userData', profile);
app.setAppUserModelId('lop-spec.PiWebDesktop');
app.whenReady().then(async () => {
  const { desktopIdentity, desktopShortcutOptions, applyWindowIdentity, loadDesktopIcon } = await import(pathToFileURL(path.join(root, 'src/desktop/identity.mjs')));
  const identity = desktopIdentity(root, profile);
  const image = loadDesktopIcon(nativeImage, identity);
  assert.ok(image.getSize().width > 0);
  const main = new BrowserWindow({ show: false, icon: identity.icon });
  const preview = new BrowserWindow({ parent: main, show: false, icon: identity.icon });
  for (const window of [main, preview]) {
    applyWindowIdentity(window, identity);
    const handle = window.getNativeWindowHandle().readBigUInt64LE().toString();
    // HWND queries dispatch messages to Electron; keep its main thread free.
    const { stdout } = await run('python', [path.join(root, 'tests/desktop-identity-native.py'), handle, identity.icon], { windowsHide: true, encoding: 'utf8' });
    assert.match(stdout, /native-identity PASS/);
  }
  const shortcut = path.join(profile, 'Pi Web.lnk');
  const options = desktopShortcutOptions(root, profile);
  assert.ok(shell.writeShortcutLink(shortcut, 'create', { ...options, icon: process.execPath, appUserModelId: 'old.blank.identity' }));
  assert.ok(shell.writeShortcutLink(shortcut, 'update', options));
  const readback = shell.readShortcutLink(shortcut);
  for (const key of ['target', 'cwd', 'args', 'icon', 'iconIndex', 'appUserModelId']) assert.equal(readback[key], options[key], key);
  main.destroy();
  console.log('desktop identity Electron PASS: native main + preview icons, taskbar metadata, shortcut update/readback');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
