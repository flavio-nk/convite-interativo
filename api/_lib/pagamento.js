// Cobranças da liberação dos convites.
// O cliente nunca diz à plataforma que pagou: quem diz é o provedor de pagamento, e mesmo assim
// a plataforma consulta a cobrança no provedor e confere situação, valor e referência antes de liberar.
//
// Provedores:
//   - "simulado": só fora do Vercel (desenvolvimento e testes). Imita um Pix: a cobrança fica pendente
//     até alguém pedir "simular pagamento" nesta máquina.
//   - Mercado Pago: escolhido, ainda não configurado. Quando for, entra aqui com as mesmas três
//     funções (criar, consultar e conferir o aviso), e nada mais muda.
//
// Dados: "cobrancas" (id → cobrança) e "cobranca-convite" (convite → última cobrança, para as listas).
import crypto from 'node:crypto';
import { hget, hset, hgetall } from './store.js';
import { httpError, newId } from './http.js';
import { grantLicense, suspendLicense, getLicense } from './licencas.js';
import { sendEmail } from './email.js';

export const PIX_MINUTES = 30;
const KEY = 'cobrancas';
const BY_INVITE = 'cobranca-convite';

// ---------- configuração da venda (preço e se o cadastro pelo site está aberto) ----------
export async function saleConfig() {
  const c = (await hget('config', 'venda')) || {};
  return { open: c.open === true, price: Number.isInteger(c.price) && c.price > 0 ? c.price : 0, updatedAt: c.updatedAt || null };
}

export function priceLabel(cents) {
  if (!cents) return '';
  return 'R$ ' + (cents / 100).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

// ---------- provedor simulado (só local) ----------
const SIM = 'pagamento-simulado';
const simulado = {
  name: 'simulado',
  label: 'Simulado (só neste computador)',
  methods: ['pix'],
  async create(ch) {
    const providerId = 'sim_' + crypto.randomBytes(8).toString('hex');
    await hset(SIM, providerId, { status: 'pending', amount: ch.amount, ref: ch.id, createdAt: new Date().toISOString() });
    // "copia e cola" de mentira, no formato de um Pix (o QR code é desenhado a partir dele)
    const copiaCola = '00020126580014br.gov.bcb.pix0136' + providerId + '5204000053039865406' + (ch.amount / 100).toFixed(2) + '5802BR5925CONVITE INTERATIVO SIMUL6009SAO PAULO62070503***6304ABCD';
    return { providerId, pix: { copiaCola } };
  },
  async status(providerId) {
    const r = await hget(SIM, providerId);
    if (!r) return null;
    return { status: r.status, amount: r.amount, ref: r.ref, paidAt: r.paidAt || null };
  },
  async set(providerId, status) {
    const r = await hget(SIM, providerId);
    if (!r) throw httpError(404, 'Cobrança simulada não encontrada.');
    await hset(SIM, providerId, Object.assign({}, r, { status, paidAt: status === 'approved' ? new Date().toISOString() : r.paidAt || null }));
  }
};

export function provider() {
  // Mercado Pago: entra aqui quando for configurado (variáveis MP_ACCESS_TOKEN e MP_WEBHOOK_SECRET)
  if (!process.env.VERCEL && process.env.PAGAMENTO_SIMULADO !== '0') return simulado;
  return null;
}

export function providerInfo() {
  const p = provider();
  return { ready: !!p, name: p ? p.name : null, label: p ? p.label : null, methods: p ? p.methods : [], simulated: !!(p && p.name === 'simulado') };
}

export function isSimulated() {
  const p = provider();
  return !!(p && p.name === 'simulado');
}

// ---------- cobranças ----------
export async function getCharge(id) { return hget(KEY, id); }
export async function allCharges() { return hgetall(KEY); }
export async function latestFor(inviteId) {
  const ref = await hget(BY_INVITE, inviteId);
  return ref ? hget(KEY, ref.id) : null;
}

async function saveCharge(ch) {
  await hset(KEY, ch.id, ch);
  await hset(BY_INVITE, ch.inviteId, { id: ch.id, status: ch.status, expiresAt: ch.expiresAt, method: ch.method });
}

export function isOpen(ch) {
  return !!ch && ch.status === 'pendente' && Date.parse(ch.expiresAt) > Date.now();
}

// Cria a cobrança (ou devolve a que ainda está valendo). O preço vem só da configuração do servidor.
export async function createCharge(inv, user, method) {
  const p = provider();
  if (!p) throw httpError(503, 'O pagamento online ainda não está disponível.');
  if (!p.methods.includes(method)) throw httpError(400, 'Forma de pagamento indisponível.');
  const cfg = await saleConfig();
  if (!cfg.price) throw httpError(503, 'O preço do convite ainda não foi definido.');
  const open = await latestFor(inv.id);
  if (isOpen(open) && open.method === method && open.amount === cfg.price) return open;
  const now = Date.now();
  const ch = {
    id: 'cb_' + newId(14),
    inviteId: inv.id, ownerId: user.id,
    amount: cfg.price, currency: 'BRL', method,
    provider: p.name, providerId: null,
    status: 'pendente',
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + PIX_MINUTES * 60000).toISOString(),
    paidAt: null, lastCheck: null,
    history: [{ at: new Date(now).toISOString(), what: 'criada' }]
  };
  const made = await p.create(ch, user, inv);
  ch.providerId = made.providerId;
  ch.pix = made.pix || null;
  await saveCharge(ch);
  return ch;
}

const STATUS_MAP = { approved: 'aprovada', pending: 'pendente', refunded: 'estornada', charged_back: 'estornada', cancelled: 'cancelada', rejected: 'recusada' };

// Consulta o provedor e aplica o resultado. É o único caminho que libera um convite pago.
export async function refreshCharge(ch, source) {
  const p = provider();
  if (!p || p.name !== ch.provider) return ch;
  const ps = await p.status(ch.providerId);
  const now = new Date().toISOString();
  let next = Object.assign({}, ch, { lastCheck: now });
  if (!ps) return next;
  // a cobrança do provedor precisa ser esta mesma (referência) e do mesmo valor
  if (ps.ref !== ch.id || ps.amount !== ch.amount) {
    next.status = 'divergente';
    next.history = (ch.history || []).concat([{ at: now, what: 'divergente', source }]).slice(-30);
    await saveCharge(next);
    return next;
  }
  let st = STATUS_MAP[ps.status] || ch.status;
  if (st === 'pendente' && Date.parse(ch.expiresAt) < Date.now()) st = 'expirada';
  if (st !== ch.status) {
    next.status = st;
    next.history = (ch.history || []).concat([{ at: now, what: st, source }]).slice(-30);
    if (st === 'aprovada') next.paidAt = ps.paidAt || now;
  }
  await saveCharge(next);
  const inv = await hget('invites', ch.inviteId);
  if (st === 'aprovada' && inv) {
    await grantLicense(inv, { kind: 'pagamento', by: 'pagamento', chargeId: ch.id, amount: ch.amount });
    if (ch.status !== 'aprovada') {
      // acabou de ser pago: o convite vai ao ar (depois, tirar do ar é escolha do cliente) e o recibo vai por e-mail
      if (inv.status !== 'publicado') await hset('invites', inv.id, Object.assign({}, inv, { status: 'publicado', updatedAt: now }));
      await sendReceipt(next, inv).catch((e) => console.error('Recibo não enviado:', e && e.message));
    }
  }
  if (st === 'estornada') {
    const lic = await getLicense(ch.inviteId);
    if (lic && lic.chargeId === ch.id && lic.status === 'ativa') await suspendLicense(ch.inviteId, 'Pagamento estornado ou contestado', 'pagamento');
  }
  return next;
}

async function sendReceipt(ch, inv) {
  const u = await hget('users', ch.ownerId);
  if (!u || !u.email) return;
  const when = new Date(ch.paidAt || Date.now()).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  await sendEmail({
    to: u.email,
    subject: 'Recibo: convite "' + (inv.title || 'Convite') + '" liberado',
    text: 'Olá' + (u.name ? ', ' + String(u.name).split(/\s+/)[0] : '') + '!\n\nRecebemos o seu pagamento e o convite "' + (inv.title || 'Convite') + '" está liberado.\n\n' +
      'Valor: ' + priceLabel(ch.amount) + '\nForma de pagamento: ' + (ch.method === 'pix' ? 'Pix' : 'Cartão de crédito') + '\nData: ' + when + '\nCódigo da cobrança: ' + ch.id +
      '\n\nVocê pode pedir o reembolso integral em até 7 dias. Obrigado!'
  });
}

// Simulação local: muda a cobrança no "provedor" e segue o mesmo caminho de um aviso real
export async function simulate(ch, result) {
  if (!isSimulated() || ch.provider !== 'simulado') throw httpError(404, 'Ação indisponível.');
  await simulado.set(ch.providerId, result === 'estornar' ? 'refunded' : 'approved');
  return refreshCharge(ch, 'simulacao');
}
