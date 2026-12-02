// Prévia do link do convite (WhatsApp, Instagram, e-mail…): quem lê o link não roda JavaScript,
// então título, descrição e imagem precisam sair prontos do servidor (etiquetas Open Graph).
//   /c/<link>[/<código>]   → reescrito para /api/og?p=<link>[/<código>]: a página do site com as etiquetas
//   /api/og?img=<id>&v=<versão> → imagem 1200 × 630 (JPEG): foto do convite em destaque, nomes e data
//   /api/og?meta=<id>      → as mesmas informações em JSON (aba Compartilhar)
// Convite que o convidado ainda não pode ver (rascunho, sem liberação, encerrado): prévia genérica, sem dados.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import satori from 'satori';
import sharp from 'sharp';
import { issueSignedToken, presignUrl } from '@vercel/blob';
import { handler, query, send, httpError, originOf } from './_lib/http.js';
import { hget } from './_lib/store.js';
import { validId, rateLimit, clientIp } from './_lib/guard.js';
import { accessOf, isPublic } from './_lib/licencas.js';
import { blobAuth } from './upload.js';

const W = 1200, H = 630;
// muda quando o desenho da imagem muda (as imagens já guardadas pelos aplicativos são trocadas)
const DESENHO = 'b1';
const SITE = 'Convite Interativo';
const GENERIC_DESC = 'Toque para abrir o convite. É rápido e não precisa instalar nada.';
const FONT_DIR = path.join(process.cwd(), 'api', '_lib', 'og-fonts');
// fonte do título no convite → arquivo e peso (subconjunto latino)
const TITLE = {
  cormorant: 500, playfair: 600, bodoni: 500, dmserif: 400, italiana: 400, greatvibes: 400, caveat: 700, bricolage: 800,
  syne: 800, josefin: 700, jakarta: 800, cinzel: 600, pinyon: 400, fraunces: 600, abril: 400, unbounded: 700
};
const SCRIPT = { greatvibes: 1, pinyon: 1, caveat: 1 };

// ---------- dados do convite ----------
async function findInvite(idOrSlug) {
  if (!idOrSlug || !/^[A-Za-z0-9_-]{1,64}$/.test(idOrSlug)) return null;
  const inv = await hget('invites', idOrSlug);
  if (inv) return inv;
  const real = await hget('slugs', String(idOrSlug).toLowerCase());
  return real ? hget('invites', real) : null;
}

const MONTHS = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const WEEK = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
// data no horário de Brasília (-03:00, sem horário de verão)
function dateParts(iso) {
  const t = Date.parse(iso || '');
  if (!isFinite(t)) return null;
  const d = new Date(t - 3 * 3600000);
  const dd = d.getUTCDate(), mm = d.getUTCMonth(), yy = d.getUTCFullYear();
  return {
    dots: String(dd).padStart(2, '0') + ' . ' + String(mm + 1).padStart(2, '0') + ' . ' + yy,
    long: WEEK[d.getUTCDay()] + ', ' + dd + ' de ' + MONTHS[mm] + ' de ' + yy
  };
}

const PLACEHOLDER = /^(nome do local|título do evento|titulo do evento|escreva aqui.*)$/i;
function clean(s) { const v = String(s || '').replace(/\s+/g, ' ').trim(); return PLACEHOLDER.test(v) ? '' : v; }

// só arquivos enviados à própria plataforma (nunca um endereço qualquer: o servidor não busca links de fora)
const OWN = /^(\/api\/upload\?(file=[A-Za-z0-9_-]{8,40}|media=https%3A%2F%2F[a-z0-9]+\.(private|public)\.blob\.vercel-storage\.com%2Fconvites%2F[A-Za-z0-9._%-]+)|https:\/\/[a-z0-9]+\.public\.blob\.vercel-storage\.com\/convites\/[A-Za-z0-9._-]+)$/i;
function photoOf(inv) {
  const pages = inv.pages || [];
  const capa = pages[0] || {};
  const cands = [];
  for (const b of capa.blocks || []) if (b && b.type === 'foto' && b.fileUrl) cands.push(b.fileUrl);
  if (capa.bg && capa.bg.url) cands.push(capa.bg.url);
  if (inv.opening && inv.opening.photoUrl) cands.push(inv.opening.photoUrl);
  return cands.find((u) => OWN.test(String(u)) && String(u).length < 500) || '';
}

function infoOf(inv, acc) {
  const pub = !!(inv && acc && isPublic(inv, acc));
  if (!pub) return { pub: false, title: SITE, description: GENERIC_DESC, v: DESENHO + '-g' };
  const th = inv.theme || {};
  const su = inv.setup || {};
  const names = clean(su.names) || clean(inv.coverTitle) || clean(inv.title) || 'Convite';
  const mapa = (inv.pages || []).flatMap((p) => (p && p.blocks) || []).find((b) => b && b.type === 'mapa');
  const place = clean(mapa && mapa.text) || clean(su.place);
  const dp = dateParts(inv.eventDate);
  const title = clean(inv.title) || names;
  const description = [dp ? dp.long : '', place].filter(Boolean).join(' · ');
  const data = {
    names, kicker: clean(inv.kicker), dots: dp ? dp.dots : '', place,
    bg: th.bg || '#2A211A', fg: th.fg || '#FBF8F2', accent: th.accent || '#E3D3B5',
    fontKey: TITLE[th.fontKey] ? th.fontKey : 'cormorant', photo: photoOf(inv)
  };
  const v = DESENHO + '-' + crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex').slice(0, 12);
  return { pub: true, title, description: (description ? description + '. ' : '') + 'Toque para abrir o convite.', data, v };
}

// ---------- imagem ----------
const fontCache = {};
function font(file) {
  if (!fontCache[file]) fontCache[file] = fs.readFileSync(path.join(FONT_DIR, file + '.woff'));
  return fontCache[file];
}

async function photoBytes(url, req) {
  try {
    let m = /^\/api\/upload\?file=([A-Za-z0-9_-]{8,40})$/.exec(url);
    if (m) {
      const p = path.join(process.cwd(), '.data', 'uploads', m[1]);
      return fs.existsSync(p) ? fs.readFileSync(p) : null;
    }
    let target = url;
    m = /^\/api\/upload\?media=(.+)$/.exec(url);
    if (m) {
      const blob = decodeURIComponent(m[1]);
      const auth = blobAuth(req || { headers: {} });
      if (!auth) return null;
      const pathname = decodeURIComponent(new URL(blob).pathname.replace(/^\//, ''));
      const signed = await issueSignedToken(Object.assign({ pathname, operations: ['get'] }, auth));
      target = (await presignUrl(signed, { operation: 'get', pathname, access: 'private' })).presignedUrl;
    }
    const r = await fetch(target, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    return buf.length > 25 * 1024 * 1024 ? null : buf;
  } catch (e) {
    return null;
  }
}

function lum(hex) {
  const n = parseInt(String(hex || '#000000').slice(1), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}
function hexA(hex, a) {
  const n = parseInt(String(hex || '#000000').slice(1), 16);
  return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + a + ')';
}
const el = (type, style, children) => ({ type, props: { style, children } });
const LOCK = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>').toString('base64');

function pill(text, dark) {
  return {
    type: 'div',
    props: {
      style: { position: 'absolute', top: 36, left: 40, display: 'flex', alignItems: 'center', gap: 10, padding: '10px 20px 10px 16px', borderRadius: 999, background: dark, color: '#FFFFFF', fontFamily: 'UI', fontWeight: 600, fontSize: 22 },
      children: [{ type: 'img', props: { src: LOCK, width: 22, height: 22 } }, text]
    }
  };
}

// tamanho do nome: cabe em até duas linhas
function nameSize(names, key) {
  const n = Math.max(8, names.length);
  const base = SCRIPT[key] ? 132 : 104;
  return Math.max(52, Math.min(base, Math.round(base * (16 / Math.max(16, n)) * (n > 22 ? 1.35 : 1))));
}

// Opção B: foto do convite em destaque, nomes e data por cima (sem foto: as cores do tema)
function overlayTree(d, hasPhoto) {
  const onPhoto = hasPhoto || lum(d.bg) < 0.5;
  const text = hasPhoto ? '#FFFFFF' : d.fg;
  const kick = hasPhoto ? (lum(d.accent) < 0.55 ? '#F3E9DA' : d.accent) : d.accent;
  const line = [d.dots, d.place].filter(Boolean).join('  ·  ');
  const kids = [];
  if (!hasPhoto) {
    kids.push(el('div', { position: 'absolute', left: 0, top: 0, width: W, height: H, display: 'flex', backgroundImage: 'radial-gradient(circle at 50% 30%, ' + hexA(d.accent, 0.35) + ' 0%, ' + hexA(d.bg, 0) + ' 60%)' }, []));
    kids.push(el('div', { position: 'absolute', left: 18, top: 18, width: W - 36, height: H - 36, display: 'flex', border: '2px solid ' + hexA(d.fg, 0.25) }, []));
  } else {
    kids.push(el('div', { position: 'absolute', left: 0, top: 0, width: W, height: H, display: 'flex', backgroundImage: 'linear-gradient(180deg, rgba(20, 14, 10, 0) 30%, rgba(20, 14, 10, 0.55) 62%, rgba(20, 14, 10, 0.86) 100%)' }, []));
  }
  kids.push(pill('Convite digital', onPhoto ? 'rgba(20, 14, 10, 0.55)' : 'rgba(20, 14, 10, 0.72)'));
  const block = [];
  if (d.kicker) block.push(el('div', { display: 'flex', fontFamily: 'UI', fontWeight: 600, fontSize: 24, letterSpacing: 7, textTransform: 'uppercase', color: kick }, d.kicker));
  block.push(el('div', { display: 'flex', justifyContent: 'center', textAlign: 'center', fontFamily: 'Titulo', fontSize: nameSize(d.names, d.fontKey), lineHeight: 1.05, color: text, maxWidth: 1080 }, d.names));
  if (line) block.push(el('div', { display: 'flex', fontFamily: 'Data', fontWeight: 600, fontSize: 40, letterSpacing: 2, color: text }, line));
  const pos = hasPhoto ? { bottom: 52 } : { top: 0, bottom: 0 };
  kids.push(el('div', Object.assign({ position: 'absolute', left: 40, right: 40, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: hasPhoto ? 'flex-end' : 'center', gap: 12 }, pos), block));
  return el('div', { width: W, height: H, display: 'flex', position: 'relative' }, kids);
}

function genericTree() {
  return el('div', { width: W, height: H, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 22, background: '#17151F', color: '#FFFFFF' }, [
    el('div', { display: 'flex', fontFamily: 'UI', fontWeight: 600, fontSize: 24, letterSpacing: 7, textTransform: 'uppercase', color: '#C9BFFF' }, 'Você recebeu um convite'),
    el('div', { display: 'flex', fontFamily: 'Titulo', fontSize: 96, color: '#FFFFFF' }, SITE),
    {
      type: 'div',
      props: {
        style: { display: 'flex', alignItems: 'center', gap: 10, fontFamily: 'UI', fontWeight: 600, fontSize: 24, color: 'rgba(255, 255, 255, 0.82)' },
        children: [{ type: 'img', props: { src: LOCK, width: 22, height: 22 } }, 'Convite digital · abre no navegador, sem instalar nada']
      }
    }
  ]);
}

async function render(info, req) {
  const fonts = [
    { name: 'UI', data: font('ui-600'), weight: 600, style: 'normal' },
    { name: 'Data', data: font('cormorant-600'), weight: 600, style: 'normal' }
  ];
  if (!info.pub) {
    fonts.push({ name: 'Titulo', data: font('greatvibes'), weight: 400, style: 'normal' });
    const svg = await satori(genericTree(), { width: W, height: H, fonts });
    return sharp(Buffer.from(svg)).jpeg({ quality: 84, mozjpeg: true }).toBuffer();
  }
  const d = info.data;
  fonts.push({ name: 'Titulo', data: font(d.fontKey), weight: TITLE[d.fontKey], style: 'normal' });
  const bytes = d.photo ? await photoBytes(d.photo, req) : null;
  let base = null;
  if (bytes) {
    try { base = await sharp(bytes).rotate().resize(W, H, { fit: 'cover', position: 'attention' }).toBuffer(); } catch (e) { base = null; }
  }
  const svg = await satori(overlayTree(d, !!base), { width: W, height: H, fonts });
  const over = Buffer.from(svg);
  const img = base
    ? sharp(base).composite([{ input: over, top: 0, left: 0 }])
    : sharp({ create: { width: W, height: H, channels: 3, background: d.bg } }).composite([{ input: over, top: 0, left: 0 }]);
  return img.jpeg({ quality: 82, mozjpeg: true }).toBuffer();
}

// ---------- página ----------
let pageCache = null;
async function indexHtml(req) {
  if (pageCache && pageCache.at > Date.now() - 5 * 60000) return pageCache.html;
  let html = '';
  const local = path.join(process.cwd(), 'dist', 'index.html');
  if (fs.existsSync(local)) html = fs.readFileSync(local, 'utf8');
  else {
    const r = await fetch(originOf(req) + '/index.html', { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error('index.html ' + r.status);
    html = await r.text();
  }
  pageCache = { html, at: Date.now() };
  return html;
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function tags(info, imageUrl, pageUrl) {
  const t = esc(info.title), d = esc(info.description);
  return [
    '<title>' + t + '</title>',
    '<meta name="description" content="' + d + '">',
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="' + SITE + '">',
    '<meta property="og:locale" content="pt_BR">',
    '<meta property="og:title" content="' + t + '">',
    '<meta property="og:description" content="' + d + '">',
    '<meta property="og:url" content="' + esc(pageUrl) + '">',
    '<meta property="og:image" content="' + esc(imageUrl) + '">',
    '<meta property="og:image:type" content="image/jpeg">',
    '<meta property="og:image:width" content="' + W + '">',
    '<meta property="og:image:height" content="' + H + '">',
    '<meta property="og:image:alt" content="' + t + '">',
    '<meta name="twitter:card" content="summary_large_image">'
  ].join('\n');
}

function imageUrlOf(req, inv, info) {
  return originOf(req) + '/api/og?img=' + encodeURIComponent(inv ? inv.id : 'x') + '&v=' + info.v;
}

async function lookup(idOrSlug) {
  const inv = await findInvite(idOrSlug);
  const acc = inv ? await accessOf(inv) : null;
  return { inv, info: infoOf(inv, acc) };
}

async function page(req, res, p) {
  let html = '';
  try { html = await indexHtml(req); } catch (e) { console.error(e); throw httpError(502, 'Não foi possível abrir o convite agora.'); }
  try {
    const slug = String(p || '').split('/').filter(Boolean)[0] || '';
    const { inv, info } = await lookup(slug);
    const pageUrl = originOf(req) + '/c/' + String(p || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
    html = html.replace(/<title>[^<]*<\/title>/, tags(info, imageUrlOf(req, inv, info), pageUrl));
  } catch (e) {
    // sem as etiquetas, o convite continua abrindo normalmente
    console.error(e);
  }
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  // navegador sempre confere (a página aponta para os arquivos da versão atual do site); a borda do Vercel guarda 1 minuto
  res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
  res.setHeader('Vercel-CDN-Cache-Control', 'max-age=60');
  res.end(html);
}

export default handler(async (req, res) => {
  const q = query(req);
  if (req.method !== 'GET' && req.method !== 'HEAD') throw httpError(405, 'Método não permitido.');

  if (q.get('meta') != null) {
    const id = validId(q.get('meta'), 'Convite');
    const { inv, info } = await lookup(id);
    return send(res, 200, { public: info.pub, title: info.title, description: info.description, image: imageUrlOf(req, inv, info), host: String(req.headers['x-forwarded-host'] || req.headers.host || '') });
  }

  if (q.get('img') != null) {
    const id = validId(q.get('img'), 'Convite');
    const { inv, info } = await lookup(id);
    // versão antiga ou inventada: manda para a atual (as imagens ficam guardadas pela versão)
    if (q.get('v') !== info.v) {
      res.statusCode = 302;
      res.setHeader('Location', imageUrlOf(req, inv, info).replace(/^https?:\/\/[^/]+/, ''));
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
      return res.end();
    }
    await rateLimit('og:' + clientIp(req), 300, 3600, 'Muitas imagens geradas.');
    const jpg = await render(info, req);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Content-Length', jpg.length);
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=31536000, immutable');
    return res.end(req.method === 'HEAD' ? undefined : jpg);
  }

  // página do link (/c/<link>…): reescrita pelo Vercel (vercel.json) e pelo servidor local
  let p = q.get('p');
  if (p == null) {
    const m = /^\/c\/([^?#]*)/.exec(String(req.url || ''));
    p = m ? decodeURIComponent(m[1]) : '';
  }
  return page(req, res, p);
});
