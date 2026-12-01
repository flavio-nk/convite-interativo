// Envio de e-mails (código de confirmação, recuperação de senha, recibo).
// Produção: serviço Resend, com as variáveis RESEND_API_KEY e EMAIL_FROM (ex.: "Convite Interativo <nao-responda@seudominio.com.br>").
// Local (fora do Vercel) e sem as variáveis: o e-mail vai para .data/outbox.json e para o terminal.
import fs from 'node:fs';
import path from 'node:path';
import { httpError } from './http.js';

const OUTBOX = path.join(process.cwd(), '.data', 'outbox.json');

const configured = () => !!(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);

export function emailReady() {
  return configured() || !process.env.VERCEL;
}

export function emailMode() {
  return configured() ? 'resend' : (process.env.VERCEL ? 'missing' : 'local');
}

export async function sendEmail({ to, subject, text }) {
  if (configured()) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text })
    });
    if (!r.ok) {
      console.error('E-mail não enviado:', r.status, (await r.text().catch(() => '')).slice(0, 200));
      throw httpError(502, 'Não foi possível enviar o e-mail agora. Tente de novo em alguns minutos.');
    }
    return;
  }
  if (process.env.VERCEL) throw httpError(503, 'O envio de e-mails ainda não foi configurado.');
  // local: guarda para os testes e mostra no terminal
  let box = [];
  try { box = JSON.parse(fs.readFileSync(OUTBOX, 'utf8')); } catch (e) { box = []; }
  box.push({ to, subject, text, at: new Date().toISOString() });
  fs.mkdirSync(path.dirname(OUTBOX), { recursive: true });
  fs.writeFileSync(OUTBOX, JSON.stringify(box.slice(-50), null, 1));
  console.log('[e-mail local] para ' + to + ': ' + subject);
}
