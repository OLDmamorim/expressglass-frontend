// Acesso de clientes (EG Agenda - Cliente): hoje só a Mycar.
//
// As contas de cliente têm o cargo 'cliente' e nunca recebem o token das
// equipas: o login normal (auth-login) recusa-as, e o token de cliente é
// assinado com outro segredo. Assim nenhuma das outras funções o aceita,
// mesmo que se esqueça de verificar o cargo.
const crypto = require('crypto');

const CLIENT_ROLE = 'cliente';
const DEFAULT_CLIENT_DOMAINS = ['mycarcenter.pt', 'mycar.pt'];

function clientTokenSecret(baseSecret) {
  return `${baseSecret}::eg-agenda-cliente`;
}

// Só emails destes domínios se podem registar sozinhos (MYCAR_CLIENT_DOMAINS
// substitui a lista, separada por vírgulas).
function allowedClientDomains(env = process.env) {
  const raw = String(env.MYCAR_CLIENT_DOMAINS || '').trim();
  const list = raw
    ? raw.split(/[,;\s]+/).map(d => d.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
    : DEFAULT_CLIENT_DOMAINS;
  return list;
}

function isAllowedClientEmail(email, domains = allowedClientDomains()) {
  const value = String(email || '').trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at < 1) return false;
  const domain = value.slice(at + 1);
  return domains.some(d => domain === d || domain.endsWith(`.${d}`));
}

// Password legível (sem 0/O/1/l/I), com letras e números: 10 caracteres
function generateClientPassword(random = crypto.randomBytes) {
  const letters = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const all = letters + digits;
  const bytes = random(10);
  const chars = Array.from(bytes, b => all[b % all.length]);
  chars[0] = letters[bytes[0] % letters.length];
  chars[9] = digits[bytes[9] % digits.length];
  return chars.join('');
}

function extractWip(notas) {
  const m = String(notas || '').match(/WIP[:\s]+(\w+)/i);
  return m ? m[1] : null;
}

function isoDate(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  // Dia de Lisboa
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

const CLIENT_STATUS = {
  pendente: 'Pedido recebido',
  encomendado: 'Vidro encomendado',
  realizado: 'Realizado',
  faturado: 'Realizado',
};

// Só o que o cliente pode ver: nada de notas internas, emails nem histórico.
function shapeClientService(row) {
  const done = row.status === 'realizado' || row.status === 'faturado';
  const valor = row.valor == null || row.valor === '' ? null : Number(row.valor);
  return {
    id: row.id,
    matricula: String(row.matricula || '').toUpperCase(),
    viatura: row.car || null,
    servico: row.descricao || null,
    cotacao: Number.isFinite(valor) ? valor : null,
    eurocode: row.eurocode || null,
    wip: extractWip(row.notas),
    fs: row.n_obra ? String(row.n_obra).replace(/^FS\s*/i, '') : null,
    ne: row.nota_encomenda || null,
    // N.E. dada verbalmente (marcado no mural): conta como tendo N.E.
    ne_verbal: !row.nota_encomenda && !!row.ne_verbal_at,
    aberto_em: isoDate(row.email_received_at || row.created_at),
    realizado_em: done ? isoDate(row.realizado_at || row.updated_at) : null,
    agendado_para: !done && row.agendado_para ? isoDate(row.agendado_para) : null,
    estado: done ? 'realizado' : row.status,
    estado_label: CLIENT_STATUS[row.status] || row.status,
    // Observações do técnico no mural: o cliente vê-as (estrela na matrícula)
    obs: row.obs_tecnico && String(row.obs_tecnico).trim() ? String(row.obs_tecnico).trim() : null,
  };
}

module.exports = {
  CLIENT_ROLE,
  DEFAULT_CLIENT_DOMAINS,
  clientTokenSecret,
  allowedClientDomains,
  isAllowedClientEmail,
  generateClientPassword,
  extractWip,
  shapeClientService,
};
