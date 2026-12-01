// Venda dos convites pelo site.
//   Configuração (administradores): cadastro aberto ou fechado e preço.        GET/PUT ?action=config
//   Liberação do convite (dono): cobrança, situação e "Já paguei".            POST ?action=charge | GET ?action=status | POST ?action=check
//   Aviso do provedor de pagamento (webhook): entra quando o Mercado Pago for configurado.
//   Simulação local (fora do Vercel): aprovar ou estornar uma cobrança de teste. POST ?action=simulate
//   Painel "Vendas" (administradores): liberações e cobranças; liberar sem cobrança, suspender, reativar.
import { handler, query, readBody, send, httpError } from './_lib/http.js';
import { requireUser, requireAdmin, canManage, ownerOf, MASTER_ID } from './_lib/auth.js';
import { hget, hset, hgetall } from './_lib/store.js';
import { validId, rateLimit } from './_lib/guard.js';
import { accessOf, grantLicense, suspendLicense, reactivateLicense, allLicenses } from './_lib/licencas.js';
import { saleConfig, priceLabel, providerInfo, createCharge, latestFor, refreshCharge, isOpen, simulate, allCharges, PIX_MINUTES } from './_lib/pagamento.js';
import { emailMode } from './_lib/email.js';
import { readiness } from './invites.js';

// o que a tela "Liberar" precisa saber sobre a cobrança (sem dados internos do provedor)
function chargeView(ch) {
  if (!ch) return null;
  return {
    id: ch.id, status: isOpen(ch) ? 'pendente' : (ch.status === 'pendente' ? 'expirada' : ch.status),
    amount: ch.amount, amountLabel: priceLabel(ch.amount), method: ch.method,
    createdAt: ch.createdAt, expiresAt: ch.expiresAt, paidAt: ch.paidAt || null,
    pix: ch.pix && isOpen(ch) ? { copiaCola: ch.pix.copiaCola } : null,
    simulated: ch.provider === 'simulado'
  };
}

async function ownInvite(req, id) {
  const user = await requireUser(req);
  if (!id) throw httpError(400, 'Informe o convite.');
  const inv = await hget('invites', id);
  if (!inv || !canManage(user, inv)) throw httpError(404, 'Convite não encontrado.');
  return { user, inv };
}

export default handler(async (req, res) => {
  const q = query(req);
  const action = q.get('action') || '';
  const inviteId = validId(q.get('invite'), 'Convite');

  // ---------- configuração ----------
  if (action === 'config' && req.method === 'GET') {
    await requireAdmin(req);
    const cfg = await saleConfig();
    return send(res, 200, Object.assign({}, cfg, { priceLabel: priceLabel(cfg.price), provider: providerInfo(), email: emailMode() }));
  }
  if (action === 'config' && req.method === 'PUT') {
    const me = await requireAdmin(req);
    const body = await readBody(req);
    const prev = (await hget('config', 'venda')) || {};
    const next = Object.assign({}, prev);
    if (body.open !== undefined) next.open = body.open === true;
    if (body.price !== undefined) {
      const cents = Math.round(Number(body.price));
      if (!Number.isFinite(cents) || cents < 100 || cents > 1000000) throw httpError(400, 'Informe um preço entre R$ 1,00 e R$ 10.000,00.');
      next.price = cents;
    }
    if (next.open && !next.price) throw httpError(400, 'Defina o preço antes de abrir o cadastro pelo site.');
    next.updatedAt = new Date().toISOString(); next.by = me.id;
    await hset('config', 'venda', next);
    const cfg = await saleConfig();
    return send(res, 200, Object.assign({}, cfg, { priceLabel: priceLabel(cfg.price), provider: providerInfo(), email: emailMode() }));
  }

  // ---------- liberação pelo dono do convite ----------
  if (action === 'status' && req.method === 'GET') {
    const { user, inv } = await ownInvite(req, inviteId);
    let ch = await latestFor(inv.id);
    // enquanto a tela espera o Pix, consulta o provedor de vez em quando (o aviso dele também libera)
    if (isOpen(ch) && (!ch.lastCheck || Date.now() - Date.parse(ch.lastCheck) > 15000)) ch = await refreshCharge(ch, 'consulta');
    const acc = await accessOf(await hget('invites', inv.id));
    const cfg = await saleConfig();
    const u = user.master ? null : await hget('users', user.id);
    return send(res, 200, {
      access: acc, charge: chargeView(ch), ready: readiness(inv, acc),
      price: cfg.price, priceLabel: priceLabel(cfg.price), pixMinutes: PIX_MINUTES,
      provider: providerInfo(), open: cfg.open,
      emailVerified: !!(u && u.emailVerified), email: u ? u.email || '' : '',
      owner: ownerOf(inv) === user.id
    });
  }

  if (action === 'charge' && req.method === 'POST') {
    const { user, inv } = await ownInvite(req, inviteId);
    // só o dono paga; a equipe libera sem cobrança pelo painel
    if (ownerOf(inv) !== user.id) throw httpError(403, 'Só o dono do convite pode fazer o pagamento.');
    const acc = await accessOf(inv);
    if (!acc.needs || acc.liberado) throw httpError(409, 'Este convite já está liberado.');
    if (acc.suspenso) throw httpError(403, 'A liberação deste convite foi suspensa. Fale com o suporte.');
    const cfg = await saleConfig();
    if (!cfg.open) throw httpError(403, 'A venda pelo site ainda não começou.');
    const u = await hget('users', user.id);
    if (!u || !u.emailVerified) throw httpError(403, 'Confirme o seu e-mail antes de pagar. É por ele que chegam o recibo e o acesso à conta.');
    if (!inv.eventDate) throw httpError(400, 'Informe a data do evento antes de liberar o convite.');
    await rateLimit('charge:u:' + user.id, 10, 60 * 60, 'Muitas cobranças criadas.');
    const body = await readBody(req);
    const ch = await createCharge(inv, user, body.method === 'cartao' ? 'cartao' : 'pix');
    return send(res, 201, { charge: chargeView(ch) });
  }

  if (action === 'check' && req.method === 'POST') {
    const { user, inv } = await ownInvite(req, inviteId);
    await rateLimit('check:u:' + user.id, 20, 10 * 60, 'Muitas consultas.');
    let ch = await latestFor(inv.id);
    if (ch) ch = await refreshCharge(ch, 'ja-paguei');
    return send(res, 200, { charge: chargeView(ch), access: await accessOf(await hget('invites', inv.id)) });
  }

  if (action === 'simulate' && req.method === 'POST') {
    if (process.env.VERCEL) throw httpError(404, 'Ação indisponível.');
    const { inv } = await ownInvite(req, inviteId);
    const ch = await latestFor(inv.id);
    if (!ch) throw httpError(404, 'Nenhuma cobrança para simular.');
    const body = await readBody(req);
    const next = await simulate(ch, body.result);
    return send(res, 200, { charge: chargeView(next), access: await accessOf(await hget('invites', inv.id)) });
  }

  if (action === 'webhook') {
    // Mercado Pago: conferir a assinatura do aviso (x-signature) e consultar o pagamento antes de aplicar.
    throw httpError(503, 'Pagamento online ainda não configurado.');
  }

  // ---------- painel dos administradores ----------
  const me = await requireAdmin(req);

  if (req.method === 'GET') {
    const lic = await allLicenses();
    const invites = await hgetall('invites');
    const users = await hgetall('users');
    const nameOf = (id) => (id === MASTER_ID ? 'Administrador principal' : (users[id] ? users[id].name : ''));
    const charges = Object.values(await allCharges()).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 200);
    const licencas = Object.values(lic).map((l) => {
      const inv = invites[l.inviteId];
      return {
        inviteId: l.inviteId, title: inv ? inv.title : '(convite excluído)', exists: !!inv,
        ownerId: l.ownerId, ownerName: nameOf(l.ownerId), ownerEmail: users[l.ownerId] ? users[l.ownerId].email || '' : '',
        kind: l.kind, status: l.status, at: l.at, by: l.by && l.by !== 'pagamento' && l.by !== 'migracao' ? nameOf(l.by) || l.by : l.by,
        amount: l.amount, amountLabel: l.amount ? priceLabel(l.amount) : '', eventDate: inv ? inv.eventDate || null : null,
        dateChanges: l.dateChanges || 0, reason: l.reason || ''
      };
    }).sort((a, b) => String(b.at).localeCompare(String(a.at)));
    // clientes com convites em preparo (para liberar sem cobrança)
    const pendentes = Object.values(invites).filter((inv) => users[ownerOf(inv)] && users[ownerOf(inv)].role === 'cliente' && !lic[inv.id])
      .map((inv) => ({ inviteId: inv.id, title: inv.title, ownerName: nameOf(ownerOf(inv)), ownerEmail: users[ownerOf(inv)].email || '', updatedAt: inv.updatedAt, eventDate: inv.eventDate || null }))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return send(res, 200, {
      licencas, pendentes,
      cobrancas: charges.map((c) => Object.assign(chargeView(c), { inviteId: c.inviteId, title: invites[c.inviteId] ? invites[c.inviteId].title : '(convite excluído)', ownerName: nameOf(c.ownerId), rawStatus: c.status }))
    });
  }

  if (req.method === 'POST' && (action === 'grant' || action === 'suspend' || action === 'reactivate')) {
    if (!inviteId) throw httpError(400, 'Informe o convite.');
    const inv = await hget('invites', inviteId);
    if (!inv) throw httpError(404, 'Convite não encontrado.');
    const body = await readBody(req);
    let rec;
    if (action === 'grant') {
      const acc = await accessOf(inv);
      if (!acc.needs) throw httpError(400, 'Este convite é da equipe e não precisa de liberação.');
      rec = await grantLicense(inv, { kind: 'cortesia', by: me.id, note: String(body.note || '').slice(0, 200) });
    } else if (action === 'suspend') {
      rec = await suspendLicense(inviteId, body.reason || 'Suspensa pelo administrador', me.id);
    } else {
      rec = await reactivateLicense(inviteId, me.id);
    }
    if (!rec) throw httpError(404, 'Este convite não tem liberação.');
    return send(res, 200, { licenca: rec, access: await accessOf(inv) });
  }

  throw httpError(405, 'Método não permitido.');
});

