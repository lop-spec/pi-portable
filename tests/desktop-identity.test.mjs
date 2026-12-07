import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DESKTOP_APP_ID, desktopIdentity, desktopShortcutOptions, applyWindowIdentity, loadDesktopIcon } from '../src/desktop/identity.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const identity = desktopIdentity(root, 'C:/Profiles/Pi Web', 'C:/Program Files/Electron/electron.exe');

test('one bundled icon and stable Windows identity survive renderer changes', () => {
  assert.equal(identity.icon, path.join(root, 'assets', 'pi-web.ico'));
  const ico = fs.readFileSync(identity.icon);
  assert.equal(ico.readUInt32LE(0), 0x00010000);
  assert.ok(ico.readUInt16LE(4) > 0);
  assert.equal(identity.details.appId, DESKTOP_APP_ID);
  assert.equal(identity.details.appIconPath, identity.icon);
  assert.equal(identity.details.appIconIndex, 0);
  assert.equal(identity.details.relaunchDisplayName, 'Pi Web');
  assert.equal(identity.details.relaunchCommand, `"C:/Program Files/Electron/electron.exe" "${path.join(root, 'src', 'desktop')}" "--desktop-profile=C:/Profiles/Pi Web"`);
});

test('shortcut identity matches taskbar and preserves quoted paths', () => {
  const options = desktopShortcutOptions(root, 'C:/Profiles/Pi Web', 'C:/Program Files/Electron/electron.exe');
  assert.equal(options.appUserModelId, identity.details.appId);
  assert.equal(options.icon, identity.icon);
  assert.equal(options.iconIndex, 0);
  assert.equal(options.cwd, root);
  assert.equal(`"${options.target}" ${options.args}`, identity.details.relaunchCommand);
});

test('both main and preview windows carry the identity before they are shown', () => {
  const main = fs.readFileSync(path.join(root, 'src/desktop/main.mjs'), 'utf8');
  assert.equal((main.match(/new BrowserWindow\(/g) || []).length, 2);
  assert.equal((main.match(/icon: identity.icon/g) || []).length, 2);
  assert.match(main, /app\.setAppUserModelId\(DESKTOP_APP_ID\)/);
  assert.ok(main.indexOf('app.setAppUserModelId') < main.indexOf('app.whenReady'));
  assert.ok(main.indexOf('applyWindowIdentity(win, identity)') < main.indexOf("win.once('ready-to-show'"));
  assert.ok(main.indexOf('applyWindowIdentity(preview, identity)') < main.indexOf('await preview.loadURL'));
  assert.match(main, /new Tray\(identity.icon\)/);
  assert.doesNotMatch(main, /favicon\.ico\.body/);
  const calls = [];
  const window = { setAppDetails: details => calls.push(details) };
  applyWindowIdentity(window, identity, 'win32');
  assert.deepEqual(calls, [identity.details]);
  applyWindowIdentity(window, identity, 'linux');
  assert.equal(calls.length, 1);
});

test('missing or undecodable icon cannot silently become a blank taskbar button', () => {
  assert.throws(() => loadDesktopIcon({ createFromPath: () => ({ isEmpty: () => true }) }, identity), /missing or invalid/);
  const image = { isEmpty: () => false };
  assert.equal(loadDesktopIcon({ createFromPath: file => { assert.equal(file, identity.icon); return image; } }, identity), image);
});
