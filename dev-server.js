// Servidor local: entrega o site compilado (dist) e as funções de /api,
// do mesmo jeito que o Vercel faz. Uso: npm run build && npm run serve
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PORT || 3000);
const DIST = path.resolve('dist');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json' };
const cache = {};
// mesmos cabeçalhos de segurança do Vercel (vercel.json)
const SEC = (JSON.parse(fs.readFileSync('vercel.json', 'utf8')).headers || [])[0];

http.createServer(async (req, res) => {
  if (SEC) for (const h of SEC.headers) if (h.key !== 'Strict-Transport-Security') res.setHeader(h.key, h.value);
  const u = new URL(req.url, 'http://localhost');
  // link do convidado: a página sai com a prévia do link (Open Graph), como no Vercel (vercel.json)
  if (/^\/c\//.test(u.pathname)) {
    req.url = '/api/og?p=' + encodeURIComponent(decodeURIComponent(u.pathname.slice(3)));
    u.pathname = '/api/og';
  }
  const m = u.pathname.match(/^\/api\/([a-z-]+)$/);
  if (m) {
    const file = path.resolve('api', m[1] + '.js');
    if (!fs.existsSync(file)) { res.statusCode = 404; return res.end('{}'); }
    cache[file] = cache[file] || (await import(pathToFileURL(file).href)).default;
    return cache[file](req, res);
  }
  let p = path.join(DIST, decodeURIComponent(u.pathname));
  if (!p.startsWith(DIST) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) p = path.join(DIST, 'index.html');
  res.setHeader('Content-Type', TYPES[path.extname(p)] || 'application/octet-stream');
  fs.createReadStream(p).pipe(res);
}).listen(PORT, () => console.log('Convite Interativo em http://localhost:' + PORT + ' (senha local: convite)'));
