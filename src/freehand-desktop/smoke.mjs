import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Isolated Electron profile only; no browser debugging port and no injected UI in normal use.
export async function smokeWindow(win, profile, audit) {
  const contents = win.webContents;
  const ready = await contents.executeJavaScript(`(async () => {
    const [a, b] = await Promise.all([fetch('/api/ping'), fetch('/api/settings')]);
    const ping = await a.json(), settings = await b.json();
    return { version:ping.version, composer:!!document.querySelector('#composer'), page:document.title,
      connection:settings.connection_name };
  })()`);
  assert.equal(ready.version, '0.1.1');
  assert.ok(ready.composer && /Freehand/u.test(ready.page));
  for (const [width, height] of [[1024, 768], [390, 844]]) {
    win.setContentSize(width, height);
    const bounds = await contents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      const rect = document.querySelector('#composer').getBoundingClientRect();
      resolve({viewport:innerWidth, scroll:document.documentElement.scrollWidth, composer:rect.width, right:rect.right});
    })))`);
    assert.equal(bounds.viewport, width);
    assert.ok(bounds.composer > 0 && bounds.scroll <= width + 1 && bounds.right <= width + 1, JSON.stringify(bounds));
    const shot = await contents.capturePage();
    fs.writeFileSync(path.join(profile, `window-${width}.png`), shot.toPNG());
    audit(`viewport ${width} ${JSON.stringify(bounds)}`);
  }
  audit(`PASS Freehand desktop window ${JSON.stringify(ready)}`);
}
