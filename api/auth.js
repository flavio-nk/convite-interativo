import { handler, query, readBody, send, httpError, newId, originOf } from './_lib/http.js';
import {
  currentUser, requireUser, publicUser, masterUser, checkMasterPassword, checkHash, sessionCookie, logoutCookie,
  passwordConfigured, isAdminUser, isClientUser, MASTER_ID, suggestUsername, createAccessToken,
  readAccessToken, dropAccessToken, checkPasswordRules, hashPassword, newVersion
} from './_lib/auth.js';
import { hget, hgetall, hset, storageMode } from './_lib/store.js';
import { emailReady, sendEmail } from './_lib/email.js';
import { saleConfig, priceLabel, providerInfo } from './_lib/pagamento.js';
import { clientIp, rateLimit, isLimited, clearLimit } from './_lib/guard.js';
import crypto from 'node:crypto';
import { uploadsMode } from './upload.js';

// Limites contra tentativa e erro de senhas: por usuário (8 erros em 15 min) e por IP (30 erros em 15 min)
const USER_MAX = 8, IP_MAX = 30, WINDOW = 15 * 60;
const LOCKED = 'Muitas tentativas de entrar.';
async function fail(login, ip) {
  await new Promise((r) => setTimeout(r, 400));
  await rateLimit('login:u:' + login, USER_MAX, WINDOW, LOCKED).catch(() => {});
  await rateLimit('login:ip:' + ip, IP_MAX, WINDOW, LOCKED).catch(() => {});
  throw httpError(401, 'Usuário ou senha incorretos.');
}

// ---------- cadastro pelo site e confirmação do e-mail ----------
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const CODE_MIN = 15, CODE_TRIES = 5;
const codeHash = (uid, code) => crypto.createHash('sha256').update('ci-codigo:' + uid + ':' + code).digest('hex');

async function sendCode(u) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const now = Date.now();
  const next = Object.assign({}, u, { code: { h: codeHash(u.id, code), exp: now + CODE_MIN * 60000, tries: 0, sentAt: now } });
  await hset('users', u.id, next);
  await sendEmail({
    to: u.email,
    subject: 'Seu código de confirmação: ' + code,
    text: 'Olá' + (u.name ? ', ' + String(u.name).split(/\s+/)[0] : '') + '!\n\nSeu código para confirmar o e-mail no Convite Interativo é:\n\n' + code +
      '\n\nEle vale por ' + CODE_MIN + ' minutos. Se você não criou uma conta, ignore este e-mail.'
  });
  return next;
}

async function siteInfo() {
  let cfg = { open: false, price: 0 };
  try { cfg = await saleConfig(); } catch (e) { /* banco indisponível: mostra fechado */ }
  const pay = providerInfo();
  return { open: cfg.open, price: cfg.price, priceLabel: priceLabel(cfg.price), emailReady: emailReady(), payReady: pay.ready, payMethods: pay.methods, paySimulated: pay.simulated };
}

export default handler(async (req, res) => {
  const action = query(req).get('action') || 'me';
  if (action === 'me') {
    let user = null;
    try { user = await currentUser(req); } catch (e) { user = null; }
    return send(res, 200, {
      user: publicUser(user),
      admin: isAdminUser(user),
      client: isClientUser(user),
      logged: !!user,
      passwordConfigured: passwordConfigured(),
      storage: storageMode,
      uploads: uploadsMode(),
      site: await siteInfo()
    });
  }
  if (req.method !== 'POST') throw httpError(405, 'Método não permitido.');
  if (action === 'login') {
    const body = await readBody(req);
    const login = String(body.username || '').trim().toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    if (!login || !password) throw httpError(400, 'Informe usuário e senha.');
    if (login.length > 160 || password.length > 200) throw httpError(400, 'Usuário ou senha inválidos.');
    const ip = clientIp(req);
    if ((await isLimited('login:u:' + login, USER_MAX)) || (await isLimited('login:ip:' + ip, IP_MAX))) {
      throw httpError(429, LOCKED + ' Aguarde 15 minutos e tente de novo.');
    }
    if (login === MASTER_ID) {
      if (!passwordConfigured()) throw httpError(503, 'Senha principal não configurada. No Vercel, crie a variável ADMIN_PASSWORD.');
      if (!checkMasterPassword(password)) await fail(login, ip);
      await clearLimit('login:u:' + login);
      return send(res, 200, { user: publicUser(masterUser()) }, { 'Set-Cookie': sessionCookie(req, masterUser()) });
    }
    const all = Object.values(await hgetall('users'));
    const u = all.find((x) => String(x.username).toLowerCase() === login || (x.email && String(x.email).toLowerCase() === login));
    // sem usuário, calcula um hash mesmo assim: o tempo de resposta não revela quais usuários existem
    if (!u) { crypto.scryptSync(password, 'x'.repeat(32), 64); await fail(login, ip); }
    if (!checkHash(password, u.pwSalt, u.pwHash)) await fail(login, ip);
    await clearLimit('login:u:' + login);
    if (u.active === false) throw httpError(403, 'Este usuário está inativo. Fale com um administrador.');
    await hset('users', u.id, Object.assign({}, u, { lastLogin: new Date().toISOString() }));
    return send(res, 200, { user: publicUser(u) }, { 'Set-Cookie': sessionCookie(req, u) });
  }
  // Link de acesso: confere o código e devolve o nome de quem vai criar a senha
  if (action === 'access' || action === 'setpw') {
    const body = await readBody(req);
    const ip = clientIp(req);
    if (await isLimited('access:ip:' + ip, 20)) throw httpError(429, 'Muitas tentativas. Aguarde 15 minutos e tente de novo.');
    const found = await readAccessToken(body.token);
    if (!found) {
      await rateLimit('access:ip:' + ip, 20, WINDOW, 'Muitas tentativas.').catch(() => {});
      throw httpError(404, 'Este link de acesso não vale mais: ele tem prazo e só pode ser usado uma vez. Peça um novo link a quem fez o seu convite, ou use "Esqueci minha senha" na tela de entrada.');
    }
    const u = found.user;
    if (action === 'access') {
      return send(res, 200, { name: u.name, username: u.username, role: publicUser(u).role, hasPassword: !!u.pwHash });
    }
    const password = typeof body.password === 'string' ? body.password : '';
    checkPasswordRules(password, u.username, u.email);
    const h = hashPassword(password);
    const now = new Date().toISOString();
    // senha nova: encerra outras sessões abertas e o link deixa de valer
    const next = Object.assign({}, u, { pwSalt: h.salt, pwHash: h.hash, ver: newVersion(), updatedAt: now, lastLogin: now });
    delete next.accessKey; delete next.accessExp;
    await hset('users', u.id, next);
    await dropAccessToken(found.key);
    await clearLimit('login:u:' + String(u.username).toLowerCase());
    return send(res, 200, { user: publicUser(next) }, { 'Set-Cookie': sessionCookie(req, next) });
  }
  // Cadastro pelo site: conta de cliente com e-mail e senha (o e-mail é confirmado por código)
  if (action === 'signup') {
    const body = await readBody(req);
    const cfg = await saleConfig();
    if (!cfg.open) throw httpError(403, 'O cadastro pelo site ainda não está aberto.');
    // campo escondido: só robôs preenchem
    if (body.website) throw httpError(400, 'Não foi possível criar a conta.');
    const ip = clientIp(req);
    await rateLimit('signup:ip:' + ip, 10, 60 * 60, 'Muitos cadastros feitos daqui.');
    const name = String(body.name || '').trim().slice(0, 120);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 160);
    const password = typeof body.password === 'string' ? body.password : '';
    if (!name) throw httpError(400, 'Informe o seu nome.');
    if (!EMAIL.test(email)) throw httpError(400, 'Informe um e-mail válido.');
    if (body.terms !== true) throw httpError(400, 'Para criar a conta, aceite os Termos de uso e a Política de privacidade.');
    const all = Object.values(await hgetall('users'));
    if (all.some((u) => String(u.email || '').toLowerCase() === email)) {
      throw httpError(409, 'Já existe uma conta com esse e-mail. Entre com ele ou use "Esqueci minha senha".');
    }
    const username = suggestUsername(email.split('@')[0].replace(/[._-]+/g, ' ') || name, all);
    checkPasswordRules(password, username, email);
    const h = hashPassword(password);
    const now = new Date().toISOString();
    let u = {
      id: newId(10), ver: newVersion(), name, email, phone: '', username, role: 'cliente', active: true,
      self: true, emailVerified: false, termsAt: now, pwSalt: h.salt, pwHash: h.hash,
      createdAt: now, updatedAt: now, lastLogin: now, createdBy: 'cadastro'
    };
    await hset('users', u.id, u);
    let codeSent = false;
    try { u = await sendCode(u); codeSent = true; } catch (e) { codeSent = false; }
    return send(res, 201, { user: publicUser(u), codeSent }, { 'Set-Cookie': sessionCookie(req, u) });
  }

  // Código de confirmação do e-mail: (re)envio e conferência
  if (action === 'sendcode' || action === 'verify') {
    const me = await requireUser(req);
    if (me.master) throw httpError(400, 'A conta principal não usa confirmação de e-mail.');
    const u = await hget('users', me.id);
    if (!u.email) throw httpError(400, 'Esta conta não tem e-mail.');
    if (u.emailVerified) return send(res, 200, { user: publicUser(u), verified: true });
    if (action === 'sendcode') {
      if (u.code && Date.now() - u.code.sentAt < 60000) throw httpError(429, 'Aguarde um minuto para pedir outro código.');
      await rateLimit('code:u:' + u.id, 6, 60 * 60, 'Muitos códigos pedidos.');
      await sendCode(u);
      return send(res, 200, { sent: true, email: u.email });
    }
    const body = await readBody(req);
    const code = String(body.code || '').replace(/\D/g, '');
    const c = u.code;
    if (!c || c.exp < Date.now() || c.tries >= CODE_TRIES) throw httpError(410, 'Este código venceu. Peça um novo.');
    if (code.length !== 6 || codeHash(u.id, code) !== c.h) {
      await hset('users', u.id, Object.assign({}, u, { code: Object.assign({}, c, { tries: c.tries + 1 }) }));
      throw httpError(400, c.tries + 1 >= CODE_TRIES ? 'Código incorreto. Peça um novo código.' : 'Código incorreto. Confira os 6 números.');
    }
    const next = Object.assign({}, u, { emailVerified: true, emailVerifiedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    delete next.code;
    await hset('users', u.id, next);
    return send(res, 200, { user: publicUser(next), verified: true });
  }

  // Esqueci minha senha: link para criar uma senha nova, por e-mail (vale 2 horas, uma vez)
  if (action === 'forgot') {
    if (!emailReady()) throw httpError(503, 'O envio de e-mails ainda não foi configurado.');
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase().slice(0, 160);
    if (!EMAIL.test(email)) throw httpError(400, 'Informe um e-mail válido.');
    const ip = clientIp(req);
    await rateLimit('forgot:ip:' + ip, 8, 15 * 60, 'Muitos pedidos feitos daqui.');
    const u = Object.values(await hgetall('users')).find((x) => String(x.email || '').toLowerCase() === email);
    // a resposta é a mesma com ou sem conta: não revela quais e-mails estão cadastrados
    if (u && u.active !== false && !(await isLimited('forgot:u:' + u.id, 3))) {
      await rateLimit('forgot:u:' + u.id, 3, 60 * 60, 'Muitos pedidos.').catch(() => {});
      const { token } = await createAccessToken(u, 'esqueci', 2);
      const link = originOf(req) + '/#/Acesso/' + token;
      await sendEmail({
        to: u.email,
        subject: 'Criar uma senha nova',
        text: 'Olá' + (u.name ? ', ' + String(u.name).split(/\s+/)[0] : '') + '!\n\nPara criar uma senha nova no Convite Interativo, abra o link abaixo:\n\n' + link +
          '\n\nO link vale por 2 horas e pode ser usado uma vez. Se você não pediu, ignore este e-mail: sua senha continua a mesma.'
      }).catch((e) => console.error(e));
    }
    return send(res, 200, { ok: true });
  }

  if (action === 'logout') {
    return send(res, 200, { user: null }, { 'Set-Cookie': logoutCookie() });
  }
  throw httpError(404, 'Ação desconhecida.');
});
