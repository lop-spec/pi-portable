import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';

const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.webmanifest': 'application/manifest+json' };
const inside = (root, file) => { const relative = path.relative(root, file); return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative); };

// Serve the CI-built page and its assets in the existing Electron protocol. No
// second web server, cached conversations, splash document or runtime bundler.
export function desktopAssets(packageRoot, archiveFile) {
  const roots = { static: path.resolve(packageRoot, '.next/static'), public: path.resolve(packageRoot, 'public') };
  const archive = fs.readFileSync(archiveFile);
  const archivePath = `/__pi_archive_ui.${createHash('sha1').update(archive).digest('hex').slice(0, 12)}.js`;
  const document = fs.readFileSync(path.join(packageRoot, '.next/server/app/index.html'), 'utf8')
    .replace(/<head\b[^>]*>/iu, head => `${head}<script src="${archivePath}" data-pi-session-archive-bootstrap="piweb-session-archive-v9"></script>`);
  return async request => {
    if (!['GET', 'HEAD'].includes(request.method)) return null;
    const url = new URL(request.url);
    if (url.pathname === '/' && !request.headers.has('rsc') && !url.searchParams.has('_rsc')) {
      return new Response(request.method === 'HEAD' ? null : document, { headers: { 'content-type': types['.html'], 'cache-control': 'no-store' } });
    }
    if (url.pathname === archivePath) return new Response(request.method === 'HEAD' ? null : archive, { headers: { 'content-type': types['.js'], 'cache-control': 'private, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' } });
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__pi_')) return null;
    let name;
    try { name = decodeURIComponent(url.pathname); } catch { return new Response(null, { status: 400 }); }
    if (/[\\\0:]/u.test(name) || name.split('/').some(part => part === '..' || part === '.')) return new Response(null, { status: 400 });
    const hashed = name.startsWith('/_next/static/');
    const root = hashed ? roots.static : roots.public;
    const file = path.resolve(root, '.' + (hashed ? name.slice('/_next/static'.length) : name));
    if (!inside(root, file)) return null;
    try {
      // A public-file junction must not expose files outside the packaged roots.
      const real = await fs.promises.realpath(file);
      if (!inside(await fs.promises.realpath(root), real)) return new Response(null, { status: 403 });
      const stat = await fs.promises.stat(real);
      if (!stat.isFile()) return null;
      return new Response(request.method === 'HEAD' ? null : Readable.toWeb(fs.createReadStream(real)), { headers: {
        'content-type': types[path.extname(real).toLowerCase()] || 'application/octet-stream',
        'content-length': String(stat.size), 'x-content-type-options': 'nosniff',
        'cache-control': hashed ? 'private, max-age=31536000, immutable' : 'no-cache',
      } });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    }
  };
}
