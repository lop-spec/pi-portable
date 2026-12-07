// Run with the installed Electron executable; this entry creates no windows.
const { app, shell, nativeImage } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const temporaryProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'piweb-shortcut-repair-'));
app.setPath('userData', temporaryProfile);
app.whenReady().then(async () => {
  const { desktopIdentity, desktopShortcutOptions, loadDesktopIcon } = await import(pathToFileURL(path.join(root, 'src/desktop/identity.mjs')));
  const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8').replace(/^\uFEFF/u, ''));
  const { profile, shortcuts, output } = manifest;
  if (!path.isAbsolute(profile) || !Array.isArray(shortcuts) || !shortcuts.length || shortcuts.some(file => !path.isAbsolute(file) || !file.endsWith('.lnk'))) throw new Error('Explicit profile and shortcut paths are required');
  const config = JSON.parse(fs.readFileSync(path.join(profile, 'desktop.json'), 'utf8').replace(/^\uFEFF/u, ''));
  loadDesktopIcon(nativeImage, desktopIdentity(root, profile));
  const options = desktopShortcutOptions(root, profile);
  const bak = file => execFileSync(config.node, [path.join(root, 'tools/backup.mjs'), file], { windowsHide: true, stdio: 'pipe' });
  const receipts = [];
  for (const file of shortcuts) {
    const exists = fs.existsSync(file);
    if (exists) bak(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!shell.writeShortcutLink(file, exists ? 'update' : 'create', options)) throw new Error('Shortcut write failed: ' + file);
    const readback = shell.readShortcutLink(file);
    for (const key of ['target', 'cwd', 'args', 'icon', 'iconIndex', 'appUserModelId']) if (readback[key] !== options[key]) throw new Error('Shortcut readback mismatch: ' + key);
    receipts.push({ file, ...readback });
  }
  fs.writeFileSync(output, JSON.stringify({ root, shortcuts: receipts }, null, 2));
  app.exit(0);
}).catch(error => { console.error(error.message); app.exit(1); });
app.on('quit', () => fs.rmSync(temporaryProfile, { recursive: true, force: true }));
