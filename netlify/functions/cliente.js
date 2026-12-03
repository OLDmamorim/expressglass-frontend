// netlify/functions/cliente.js — EG Agenda - Cliente (Mycar)
//
//   POST { action: 'register', name, email }  → cria a conta e envia a password
//        por email (só emails da Mycar); o admin recebe um aviso
//   POST { action: 'login', email, password } → token de cliente
//   POST { action: 'reset', email }           → nova password por email
//   GET  (Bearer token de cliente)            → serviços pendentes e realizados
//
// O token de cliente é assinado com outro segredo: as funções das equipas
// não o aceitam, e o login das equipas recusa contas de cliente.
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { ensureAccountSchema, normalizeEmail, isValidEmail, uniqueUsername } = require('../lib/account-access');
const { sendTransactionalEmail } = require('../lib/email-service');
const {
  CLIENT_ROLE, clientTokenSecret, allowedClientDomains, isAllowedClientEmail,
  generateClientPassword, shapeClientService,
} = require('../lib/client-access');
const { ensureNotasTables } = require('./lib/mycar-notas-encomenda');
const { backfillMycarFromAgenda, importMycarFromAgenda } = require('../lib/mycar-sync');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET || 'expressglass-secret-key-change-in-production';
const CLIENT_SECRET = clientTokenSecret(JWT_SECRET);
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || process.env.GMAIL_USER;
const SITE = process.env.PUBLIC_SITE_URL || process.env.URL || 'https://agendamentosm.netlify.app';
let tablesReady = false;
const MAX_ATTEMPTS = 5;
const BLOCK_MINUTES = 15;

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};

function reply(statusCode, body) {
  return { statusCode, headers, body: JSON.stringify(body) };
}

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

function clientIp(event) {
  return event?.headers?.['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
}

async function auditLog({ userId = null, username = null, action, details = null, event }) {
  try {
    await pool.query(
      `INSERT INTO audit_log (user_id, username, action, details, ip, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId, username, action, details ? JSON.stringify(details) : null,
       clientIp(event) === 'unknown' ? null : clientIp(event), event?.headers?.['user-agent'] || null]
    );
  } catch (e) {
    console.warn('[cliente-audit]', e.message);
  }
}

// Registos e pedidos de password: no máximo N por hora (contados no audit_log)
async function tooMany(actions, field, value, max) {
  const column = field === 'ip' ? 'ip' : 'username';
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM audit_log
      WHERE action = ANY($1) AND split_part(${column}::text, '/', 1) = $2 AND created_at > NOW() - INTERVAL '1 hour'`,
    [actions, value]
  );
  return rows[0].n >= max;
}

// Mesmo limite do login das equipas (tabela login_attempts), com outra chave
async function blockedMessage(key) {
  const { rows } = await pool.query('SELECT blocked_until FROM login_attempts WHERE identifier = $1', [key]);
  const until = rows[0]?.blocked_until;
  if (until && new Date(until) > new Date()) {
    return `Demasiadas tentativas. Tente novamente em ${Math.ceil((new Date(until) - new Date()) / 60000)} minuto(s).`;
  }
  return null;
}

async function recordAttempt(key) {
  await pool.query(`
    INSERT INTO login_attempts (identifier, attempts, last_attempt)
    VALUES ($1, 1, NOW())
    ON CONFLICT (identifier) DO UPDATE
      SET attempts = login_attempts.attempts + 1,
          last_attempt = NOW(),
          blocked_until = CASE WHEN login_attempts.attempts + 1 >= $2
                               THEN NOW() + INTERVAL '${BLOCK_MINUTES} minutes' ELSE NULL END
  `, [key, MAX_ATTEMPTS]);
}

function credentialsEmail({ name, email, password, isReset }) {
  const link = new URL('/cliente.html', SITE).toString();
  const intro = isReset
    ? 'Foi pedida uma nova password para o seu acesso.'
    : 'O seu acesso à EG Agenda - Cliente está criado.';
  return {
    to: email,
    subject: isReset ? 'EG Agenda - Cliente: nova password' : 'EG Agenda - Cliente: o seu acesso',
    text: [
      `Olá ${name || email},`, '', intro, '',
      `Endereço: ${link}`, `Email: ${email}`, `Password: ${password}`, '',
      'Aqui pode consultar os serviços pendentes e realizados da Mycar.',
      '', 'ExpressGlass',
    ].join('\n'),
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;color:#111827;">
        <div style="background:#0b2d64;border-bottom:3px solid #e1251b;padding:18px 22px;border-radius:10px 10px 0 0;">
          <h2 style="color:#fff;margin:0;font-size:18px;">EG Agenda - Cliente</h2>
        </div>
        <div style="background:#f8fafc;padding:22px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 10px 10px;">
          <p style="margin:0 0 14px;">Olá ${esc(name || email)},</p>
          <p style="margin:0 0 16px;">${esc(intro)}</p>
          <table style="font-size:14px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:8px;padding:10px;">
            <tr><td style="color:#6b7280;padding:6px 8px;width:90px;">Email</td><td style="font-weight:700;">${esc(email)}</td></tr>
            <tr><td style="color:#6b7280;padding:6px 8px;">Password</td><td style="font-weight:700;font-family:monospace;font-size:16px;">${esc(password)}</td></tr>
          </table>
          <p style="margin:20px 0;text-align:center;">
            <a href="${esc(link)}" style="background:#0b2d64;color:#fff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;display:inline-block;">Entrar</a>
          </p>
          <p style="margin:0;font-size:13px;color:#6b7280;">Aqui pode consultar os serviços pendentes e realizados da Mycar.</p>
        </div>
      </div>`,
  };
}

async function notifyAdmin({ name, email, username }) {
  if (!ADMIN_EMAIL) { console.warn('[cliente] ADMIN_EMAIL não configurado'); return; }
  const when = new Date().toLocaleString('pt-PT', { timeZone: 'Europe/Lisbon' });
  const result = await sendTransactionalEmail({
    to: ADMIN_EMAIL,
    subject: `Novo acesso de cliente criado — ${String(name || email).replace(/[\r\n]/g, ' ')}`,
    text: `Foi criado um acesso à EG Agenda - Cliente (Mycar).\n\nNome: ${name}\nEmail: ${email}\nUtilizador: ${username}\nData: ${when}\n\nPode apagá-lo no painel admin → Clientes.`,
    html: `
      <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;">
        <div style="background:#0b2d64;padding:18px 22px;border-radius:10px 10px 0 0;">
          <h2 style="color:#fff;margin:0;font-size:18px;">🔑 Novo acesso de cliente</h2>
        </div>
        <div style="background:#f8fafc;padding:22px;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 10px 10px;">
          <p style="margin:0 0 14px;color:#374151;">Foi criado automaticamente um acesso à <b>EG Agenda - Cliente</b> (Mycar):</p>
          <table style="font-size:14px;width:100%;">
            <tr><td style="color:#6b7280;padding:5px 0;width:100px;">Nome</td><td style="font-weight:700;">${esc(name)}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0;">Email</td><td>${esc(email)}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0;">Utilizador</td><td>${esc(username)}</td></tr>
            <tr><td style="color:#6b7280;padding:5px 0;">Data</td><td>${esc(when)}</td></tr>
          </table>
          <p style="margin:16px 0 0;font-size:13px;color:#92400e;background:#fffbeb;padding:10px;border-radius:8px;">
            Só vê os serviços da Mycar. Se não reconhecer este acesso, apague-o no painel admin → Clientes.
          </p>
        </div>
      </div>`,
  });
  if (!result.sent) console.warn('[cliente] aviso ao admin não enviado:', result.error);
}

async function register(input, event, admin = null) {
  const name = String(input.name || '').trim().replace(/\s+/g, ' ').slice(0, 120);
  const email = normalizeEmail(input.email);
  if (!name || !isValidEmail(email)) return reply(400, { success: false, error: 'Indique o nome e o email.' });
  // Qualquer email pode pedir acesso (o admin é avisado de cada registo).
  // Só se restringe se MYCAR_CLIENT_DOMAINS estiver definida no Netlify.
  if (!admin && process.env.MYCAR_CLIENT_DOMAINS && !isAllowedClientEmail(email)) {
    await auditLog({ action: 'client_register_refused', details: { email }, event });
    return reply(400, {
      success: false,
      error: `Use o seu email da Mycar (${allowedClientDomains().map(d => '@' + d).join(' ou ')}).`,
    });
  }

  if (!admin && await tooMany(['client_registered', 'client_register_refused'], 'ip', clientIp(event), 5)) {
    return reply(429, { success: false, error: 'Demasiados pedidos. Tente daqui a uma hora.' });
  }

  const password = generateClientPassword();
  const client = await pool.connect();
  let user;
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT id FROM users WHERE LOWER(email) = $1 LIMIT 1', [email]);
    if (existing.rows.length) {
      await client.query('ROLLBACK');
      return reply(409, { success: false, error: admin ? 'Já existe uma conta com este email.' : 'Já existe um acesso com este email. Use "Esqueci a password".' });
    }
    const username = await uniqueUsername(client, name, email);
    const { rows } = await client.query(`
      INSERT INTO users (username, email, password_hash, account_status, email_verified_at, password_set_at,
                         portal_id, role, assigned_portal_ids, created_at, updated_at)
      VALUES ($1, $2, $3, 'active', NOW(), NOW(), NULL, $4, '{}', NOW(), NOW())
      RETURNING id, username, email
    `, [username, email, await bcrypt.hash(password, 10), CLIENT_ROLE]);
    user = rows[0];

    // A password só chega a quem tem acesso à caixa de correio; se o email
    // não sair, a conta não fica criada.
    const sent = await sendTransactionalEmail(credentialsEmail({ name, email, password }));
    if (!sent.sent) {
      await client.query('ROLLBACK');
      console.error('[cliente] email da password falhou', sent.error);
      return reply(502, { success: false, error: 'Não foi possível enviar o email. Tente mais tarde.' });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  await auditLog({
    userId: user.id, username: user.username, action: 'client_registered',
    details: { email, name, created_by: admin ? admin.username : null }, event,
  });
  if (!admin) await notifyAdmin({ name, email, username: user.username }).catch(e => console.warn('[cliente] aviso admin', e.message));
  return reply(201, { success: true, message: `Acesso criado. Enviámos a password para ${email}.` });
}

async function login(input, event) {
  const email = normalizeEmail(input.email);
  const password = String(input.password || '');
  if (!email || !password) return reply(400, { success: false, error: 'Indique o email e a password.' });

  const key = `cliente:${email}:${clientIp(event)}`;
  const blocked = await blockedMessage(key);
  if (blocked) return reply(429, { success: false, error: blocked });

  const { rows } = await pool.query(
    `SELECT id, username, email, password_hash, account_status, role
       FROM users WHERE LOWER(email) = $1 OR LOWER(username) = $1 LIMIT 1`,
    [email]
  );
  const user = rows[0];
  const ok = user && user.role === CLIENT_ROLE && user.account_status === 'active'
    && await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    await recordAttempt(key);
    await auditLog({ userId: user?.id, username: user?.username || email, action: 'client_login_failed', event });
    return reply(401, { success: false, error: 'Email ou password errados.' });
  }
  await pool.query('DELETE FROM login_attempts WHERE identifier = $1', [key]);
  await auditLog({ userId: user.id, username: user.username, action: 'client_login', event });
  const token = jwt.sign({ userId: user.id, username: user.username, role: CLIENT_ROLE, client: 'mycar' }, CLIENT_SECRET, { expiresIn: '30d' });
  return reply(200, { success: true, token, user: { username: user.username, email: user.email } });
}

async function resetPassword(input, event) {
  const email = normalizeEmail(input.email);
  const generic = reply(200, { success: true, message: 'Se o email tiver acesso, enviámos uma nova password.' });
  if (!isValidEmail(email)) return generic;

  if (await tooMany(['client_password_reset'], 'username', email, 3)) return generic;

  const { rows } = await pool.query(
    `SELECT id, username, email FROM users WHERE LOWER(email) = $1 AND role = $2 AND account_status = 'active' LIMIT 1`,
    [email, CLIENT_ROLE]
  );
  if (!rows.length) return generic;
  const password = generateClientPassword();
  const sent = await sendTransactionalEmail(credentialsEmail({ name: rows[0].username, email, password, isReset: true }));
  if (sent.sent) {
    await pool.query(
      'UPDATE users SET password_hash = $1, password_set_at = NOW(), updated_at = NOW() WHERE id = $2',
      [await bcrypt.hash(password, 10), rows[0].id]
    );
    // username = o email, para o limite de 3 por hora
    await auditLog({ userId: rows[0].id, username: email, action: 'client_password_reset', event });
  }
  return generic;
}

function clientFromToken(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(auth.substring(7), CLIENT_SECRET);
    return decoded.role === CLIENT_ROLE ? decoded : null;
  } catch (_e) {
    return null;
  }
}

// Token das equipas de um administrador (painel admin → Clientes)
function adminFromToken(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const decoded = jwt.verify(auth.substring(7), JWT_SECRET);
    return decoded.role === 'admin' ? decoded : null;
  } catch (_e) {
    return null;
  }
}

async function listServices(event) {
  // O admin vê a página tal como a Mycar a vê (só leitura)
  if (!adminFromToken(event)) {
    const decoded = clientFromToken(event);
    if (!decoded) return reply(401, { success: false, error: 'Sessão expirada' });
    // A conta pode ter sido apagada ou desativada depois do login
    const { rows: users } = await pool.query(
      `SELECT id FROM users WHERE id = $1 AND role = $2 AND account_status = 'active'`,
      [decoded.userId, CLIENT_ROLE]
    );
    if (!users.length) return reply(401, { success: false, error: 'Sessão expirada' });
  }

  const db = await pool.connect();
  try {
    // A página lê de 30 em 30 s: as colunas e o acerto com a agenda só uma
    // vez por instância (os ALTER TABLE bloqueiam a tabela por instantes)
    if (!tablesReady) {
      await ensureNotasTables(db);
      await backfillMycarFromAgenda(db);
      tablesReady = true;
    }
    // Serviços abertos no PHC sem email (no máximo de 5 em 5 minutos)
    await importMycarFromAgenda(db);
    const { rows } = await db.query(`
      SELECT ms.id, ms.matricula, ms.car, ms.descricao, ms.valor, ms.eurocode, ms.notas,
             ms.n_obra, ms.nota_encomenda, ms.status, ms.email_received_at, ms.created_at,
             ms.updated_at, ms.realizado_at, ms.ne_verbal_at, apt.date AS agendado_para
        FROM mycar_services ms
        LEFT JOIN LATERAL (
          SELECT a.date FROM appointments a
           WHERE REGEXP_REPLACE(UPPER(a.plate), '[^A-Z0-9]', '', 'g')
               = REGEXP_REPLACE(UPPER(ms.matricula), '[^A-Z0-9]', '', 'g')
             AND a.executed IS NOT TRUE
             AND a.date >= (NOW() AT TIME ZONE 'Europe/Lisbon')::date
           ORDER BY a.date LIMIT 1
        ) apt ON ms.status IN ('pendente', 'encomendado')
       WHERE ms.status IN ('pendente', 'encomendado')
          OR (ms.status IN ('realizado', 'faturado')
              AND COALESCE(ms.realizado_at, ms.updated_at) >= NOW() - INTERVAL '18 months')
       ORDER BY COALESCE(ms.email_received_at, ms.created_at) DESC, ms.id DESC
    `);
    const services = rows.map(shapeClientService);
    return reply(200, {
      success: true,
      pendentes: services.filter(s => s.estado !== 'realizado'),
      realizados: services.filter(s => s.estado === 'realizado'),
    });
  } finally {
    db.release();
  }
}

// ── Painel admin → Clientes ──────────────────────────────────────────────

async function listAccounts() {
  const { rows } = await pool.query(`
    SELECT u.id, u.username, u.email, u.account_status, u.created_at,
           reg.name, reg.created_by,
           log.last_login, log.logins_30d
      FROM users u
      LEFT JOIN LATERAL (
        SELECT al.details::jsonb ->> 'name' AS name, al.details::jsonb ->> 'created_by' AS created_by
          FROM audit_log al
         WHERE al.user_id = u.id AND al.action = 'client_registered'
         ORDER BY al.created_at DESC LIMIT 1
      ) reg ON true
      LEFT JOIN LATERAL (
        SELECT MAX(al.created_at) AS last_login,
               COUNT(*) FILTER (WHERE al.created_at > NOW() - INTERVAL '30 days')::int AS logins_30d
          FROM audit_log al
         WHERE al.user_id = u.id AND al.action = 'client_login'
      ) log ON true
     WHERE u.role = $1
     ORDER BY u.created_at DESC NULLS LAST, u.id DESC
  `, [CLIENT_ROLE]);
  return reply(200, {
    success: true,
    accounts: rows,
    domains: process.env.MYCAR_CLIENT_DOMAINS ? allowedClientDomains() : [],
    registerUrl: new URL('/cliente.html?registo', SITE).toString(),
    loginUrl: new URL('/cliente.html', SITE).toString(),
  });
}

async function adminAccount(id) {
  const { rows } = await pool.query(
    'SELECT id, username, email FROM users WHERE id = $1 AND role = $2',
    [Number(id) || 0, CLIENT_ROLE]
  );
  return rows[0] || null;
}

async function adminReset(input, event, admin) {
  const user = await adminAccount(input.user_id);
  if (!user) return reply(404, { success: false, error: 'Conta de cliente não encontrada' });
  const password = generateClientPassword();

  // Gerar e mostrar ao admin, que a transmite (quando o email não chega)
  if (input.show) {
    await pool.query(
      `UPDATE users SET password_hash = $1, password_set_at = NOW(), account_status = 'active', updated_at = NOW() WHERE id = $2`,
      [await bcrypt.hash(password, 10), user.id]
    );
    await pool.query('DELETE FROM login_attempts WHERE identifier LIKE $1', [`cliente:${(user.email || '').toLowerCase()}:%`]).catch(() => {});
    await auditLog({ userId: admin.userId, username: admin.username, action: 'client_password_reset_by_admin', details: { client: user.email || user.username, shown: true }, event });
    return reply(200, { success: true, password, email: user.email, message: 'Nova password gerada' });
  }

  if (!user.email) return reply(400, { success: false, error: 'A conta não tem email' });
  const sent = await sendTransactionalEmail(credentialsEmail({ name: user.username, email: user.email, password, isReset: true }));
  if (!sent.sent) return reply(502, { success: false, error: 'Não foi possível enviar o email' });
  await pool.query(
    `UPDATE users SET password_hash = $1, password_set_at = NOW(), account_status = 'active', updated_at = NOW() WHERE id = $2`,
    [await bcrypt.hash(password, 10), user.id]
  );
  await auditLog({ userId: admin.userId, username: admin.username, action: 'client_password_reset_by_admin', details: { client: user.email }, event });
  return reply(200, { success: true, message: `Nova password enviada para ${user.email}` });
}

async function adminDelete(input, event, admin) {
  const user = await adminAccount(input.user_id);
  if (!user) return reply(404, { success: false, error: 'Conta de cliente não encontrada' });
  await pool.query('DELETE FROM users WHERE id = $1 AND role = $2', [user.id, CLIENT_ROLE]);
  await auditLog({ userId: admin.userId, username: admin.username, action: 'client_deleted', details: { client: user.email, username: user.username }, event });
  return reply(200, { success: true });
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  try {
    await ensureAccountSchema(pool);
    const params = event.queryStringParameters || {};
    if (event.httpMethod === 'GET' && params.action === 'accounts') {
      if (!adminFromToken(event)) return reply(403, { success: false, error: 'Apenas administradores' });
      return await listAccounts();
    }
    if (event.httpMethod === 'GET') return await listServices(event);
    if (event.httpMethod !== 'POST') return reply(405, { success: false, error: 'Método não permitido' });

    let input;
    try { input = JSON.parse(event.body || '{}'); } catch (_e) { return reply(400, { success: false, error: 'Pedido inválido' }); }
    if (String(input.action || '').startsWith('admin-')) {
      const admin = adminFromToken(event);
      if (!admin) return reply(403, { success: false, error: 'Apenas administradores' });
      if (input.action === 'admin-create') return await register(input, event, admin);
      if (input.action === 'admin-reset') return await adminReset(input, event, admin);
      if (input.action === 'admin-delete') return await adminDelete(input, event, admin);
      return reply(400, { success: false, error: 'Ação desconhecida' });
    }
    if (input.action === 'register') return await register(input, event);
    if (input.action === 'login') return await login(input, event);
    if (input.action === 'reset') return await resetPassword(input, event);
    return reply(400, { success: false, error: 'Ação desconhecida' });
  } catch (error) {
    console.error('[cliente]', error);
    return reply(500, { success: false, error: 'Erro interno. Tente mais tarde.' });
  }
};
