// Liberação dos convites (o que o cliente compra).
// - Convites de administradores e usuários da equipe não precisam de liberação.
// - Convites na conta de um cliente só ficam acessíveis aos convidados (link, respostas, convites
//   individuais, link curto) com uma liberação ativa no hash "licencas" (convite → registro).
// - Só o servidor grava esse hash: pagamento confirmado com o provedor, liberação manual de um
//   administrador, convite entregue pela equipe ou migração dos convites que já existiam.
// - O convite liberado encerra ENCERRA_DIAS dias depois da data do evento: sai do ar e fica só na conta.
import { hget, hset, hgetall, hlen } from './store.js';
import { MASTER_ID, ownerOf } from './auth.js';
import { httpError } from './http.js';

export const KEY = 'licencas';
export const ENCERRA_DIAS = 90;
// convites em preparo (sem liberação) que uma conta de cliente pode ter ao mesmo tempo
export const MAX_DRAFTS = 3;

const DAY = 86400000;

// papel do dono do convite (a conta principal é administradora)
async function ownerRole(inv, users) {
  const id = ownerOf(inv);
  if (id === MASTER_ID) return 'admin';
  const u = users ? users[id] : await hget('users', id);
  return u && (u.role === 'admin' || u.role === 'cliente') ? u.role : 'user';
}

// ---------- migração: convites de clientes que já existiam (entregues pela equipe) ficam liberados ----------
// A marca da migração fica no próprio hash (campo "__migracao"): restaurar uma cópia antiga, sem
// liberações, apaga a marca e a migração roda de novo. A memória só evita reler a marca a cada chamada.
const FLAG = '__migracao';
let checkedAt = 0;
export async function ensureMigrated() {
  if (Date.now() - checkedAt < 60000) return;
  if (await hget(KEY, FLAG)) { checkedAt = Date.now(); return; }
  const users = await hgetall('users');
  const lic = await hgetall(KEY);
  const now = new Date().toISOString();
  for (const inv of Object.values(await hgetall('invites'))) {
    if (!inv || lic[inv.id]) continue;
    if ((await ownerRole(inv, users)) !== 'cliente') continue;
    await hset(KEY, inv.id, record(inv, { kind: 'legado', by: 'migracao' }, null, now));
  }
  await hset(KEY, FLAG, { at: now });
  checkedAt = Date.now();
}

// registros de liberação (sem a marca da migração)
export async function allLicenses() {
  await ensureMigrated();
  const all = await hgetall(KEY);
  delete all[FLAG];
  return all;
}

function record(inv, opts, prev, now) {
  return {
    inviteId: inv.id,
    ownerId: ownerOf(inv),
    kind: opts.kind,                      // pagamento | cortesia | atendimento | legado
    status: 'ativa',
    at: now,
    by: opts.by || null,
    chargeId: opts.chargeId || null,
    amount: opts.amount != null ? opts.amount : null,
    note: opts.note || '',
    // trocas de data depois da primeira resposta (a regra permite uma)
    dateChanges: prev ? prev.dateChanges || 0 : 0,
    history: ((prev && prev.history) || []).concat([{ at: now, what: 'liberada', kind: opts.kind, by: opts.by || null }]).slice(-20)
  };
}

export async function getLicense(id) {
  await ensureMigrated();
  return hget(KEY, id);
}

// Libera um convite (idempotente: uma liberação ativa continua como está)
export async function grantLicense(inv, opts) {
  await ensureMigrated();
  const prev = await hget(KEY, inv.id);
  if (prev && prev.status === 'ativa') return prev;
  const rec = record(inv, opts, prev, new Date().toISOString());
  await hset(KEY, inv.id, rec);
  return rec;
}

// Suspende (estorno, contestação ou decisão de um administrador): o link sai do ar
export async function suspendLicense(id, reason, by) {
  const prev = await hget(KEY, id);
  if (!prev) return null;
  const now = new Date().toISOString();
  const rec = Object.assign({}, prev, {
    status: 'suspensa', suspendedAt: now, reason: String(reason || '').slice(0, 200),
    history: (prev.history || []).concat([{ at: now, what: 'suspensa', reason: String(reason || '').slice(0, 200), by: by || null }]).slice(-20)
  });
  await hset(KEY, id, rec);
  return rec;
}

export async function reactivateLicense(id, by) {
  const prev = await hget(KEY, id);
  if (!prev) return null;
  const now = new Date().toISOString();
  const rec = Object.assign({}, prev, {
    status: 'ativa', suspendedAt: null, reason: '',
    history: (prev.history || []).concat([{ at: now, what: 'reativada', by: by || null }]).slice(-20)
  });
  await hset(KEY, id, rec);
  return rec;
}

export async function saveLicense(rec) {
  await hset(KEY, rec.inviteId, rec);
}

// Situação do convite quanto à liberação.
//   needs: o convite precisa de liberação (está na conta de um cliente)
//   liberado: pode ser visto e respondido pelos convidados (se também estiver publicado)
//   encerrado: passou do prazo depois do evento (só para convites liberados de clientes)
// ctx (opcional): { users, licencas } já lidos, para listas
export async function accessOf(inv, ctx) {
  await ensureMigrated();
  const role = await ownerRole(inv, ctx && ctx.users);
  if (role !== 'cliente') return { needs: false, liberado: true, encerrado: false, suspenso: false, kind: 'equipe', encerraEm: null };
  const lic = ctx && ctx.licencas ? ctx.licencas[inv.id] || null : await hget(KEY, inv.id);
  const ativo = !!(lic && lic.status === 'ativa');
  const t = inv.eventDate ? Date.parse(inv.eventDate) : NaN;
  const encerraEm = ativo && isFinite(t) ? new Date(t + ENCERRA_DIAS * DAY).toISOString() : null;
  const encerrado = !!(encerraEm && Date.now() > Date.parse(encerraEm));
  return {
    needs: true,
    liberado: ativo,
    encerrado,
    suspenso: !!(lic && lic.status === 'suspensa'),
    kind: lic ? lic.kind : null,
    liberadoEm: ativo ? lic.at : null,
    encerraEm,
    dateChanges: lic ? lic.dateChanges || 0 : 0
  };
}

// o convidado pode ver o convite?
export function isPublic(inv, acc) {
  return inv.status === 'publicado' && acc.liberado && !acc.encerrado;
}

// Recursos que chegam ao convidado (link curto, convites individuais, respostas) num convite de
// cliente: exigem liberação ativa e convite não encerrado. Administradores passam sempre (suporte).
export function requireReleased(acc, isAdmin, what) {
  if (isAdmin || !acc.needs) return;
  if (acc.encerrado) throw httpError(403, 'Este convite foi encerrado e não recebe mais alterações.');
  if (!acc.liberado) throw httpError(402, 'Libere o convite para ' + (what || 'usar este recurso') + '.');
}

// convites em preparo (sem liberação) de uma conta de cliente
export async function draftsOf(userId) {
  const lic = await allLicenses();
  return Object.values(await hgetall('invites')).filter((x) => ownerOf(x) === userId && !(lic[x.id] && lic[x.id].status === 'ativa')).length;
}

// a conta tem algum convite liberado? (para os limites de envio de fotos)
export async function hasAnyLicense(userId) {
  return Object.values(await allLicenses()).some((l) => l && l.ownerId === userId && l.status === 'ativa');
}

export async function hasResponses(inviteId) {
  return (await hlen('rsvps:' + inviteId)) > 0;
}

// só para os testes locais: esquece a migração feita nesta execução
export function _resetMigration() { checkedAt = 0; }
