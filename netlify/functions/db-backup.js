// Admin → 💾 Backup: cópia da base de dados da agenda, tabela a tabela.
//   GET ?action=tables              → tabelas (linhas, tamanho) e o SQL para as criar
//   GET ?table=X&offset=N[&anon=1]  → linhas da tabela (cada valor em texto), aos bocados
// O browser junta tudo num ficheiro .sql que se restaura numa base vazia
// (psql -f). Cada resposta fica abaixo do limite do Netlify (6 MB).
// anon=1 ("versão para testes"): passwords trocadas por uma de teste, tokens e
// segredos apagados, telefones e NIF trocados por valores fictícios.
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
const JWT_SECRET = process.env.JWT_SECRET;
const PAGE_ROWS = 500;
const PAGE_BYTES = 4 * 1024 * 1024;
const TEST_PASSWORD = 'teste1234';

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Content-Type': 'application/json',
};
const reply = (statusCode, body) => ({ statusCode, headers, body: JSON.stringify(body) });

function adminFrom(event) {
  const auth = event.headers.authorization || event.headers.Authorization || '';
  if (!auth.startsWith('Bearer ')) return null;
  try {
    const user = jwt.verify(auth.slice(7), JWT_SECRET);
    return user && user.role === 'admin' ? user : null;
  } catch (_e) {
    return null;
  }
}

const qi = (name) => '"' + String(name).replace(/"/g, '""') + '"';

async function tableNames() {
  const { rows } = await pool.query(`
    SELECT c.relname AS name, GREATEST(c.reltuples, 0)::bigint AS approx_rows,
           pg_total_relation_size(c.oid)::bigint AS bytes
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'
     ORDER BY c.relname`);
  return rows;
}

async function columnsOf(table) {
  const { rows } = await pool.query(`
    SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           a.attnotnull AS not_null, pg_get_expr(d.adbin, d.adrelid) AS def
      FROM pg_attribute a
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`, [qi(table)]);
  return rows;
}

async function keysOf(table) {
  const { rows } = await pool.query(`
    SELECT contype, pg_get_constraintdef(oid) AS def,
           ARRAY(SELECT attname::text FROM pg_attribute
                  WHERE attrelid = conrelid AND attnum = ANY(conkey) ORDER BY attnum) AS cols
      FROM pg_constraint
     WHERE conrelid = $1::regclass AND contype IN ('p', 'u', 'c')
     ORDER BY contype`, [qi(table)]);
  return rows;
}

// O SQL para recriar a tabela (sem chaves estrangeiras: restaura-se por qualquer ordem)
function ddlOf(table, cols, keys) {
  const sequences = [];
  const lines = cols.map((c) => {
    const seq = String(c.def || '').match(/nextval\('([^']+)'::regclass\)/);
    if (seq) sequences.push({ seq: seq[1], col: c.name });
    return `  ${qi(c.name)} ${c.type}${c.def ? ` DEFAULT ${c.def}` : ''}${c.not_null ? ' NOT NULL' : ''}`;
  });
  keys.forEach((k) => lines.push(`  ${k.def}`));
  return {
    sequences,
    sql: `CREATE TABLE IF NOT EXISTS ${qi(table)} (\n${lines.join(',\n')}\n);`,
  };
}

// ---- Versão para testes ----
let testHash = null;
function anonValue(table, col, value, rowIndex, notNull) {
  if (value == null) return value;
  const c = col.toLowerCase();
  if (table === 'users' && c === 'password_hash') {
    if (!testHash) testHash = bcrypt.hashSync(TEST_PASSWORD, 10);
    return testHash;
  }
  if (c === 'plain_password' || /token|secret|api_?key|refresh|credential/.test(c)) {
    return notNull ? `removido-${rowIndex}` : null;
  }
  if (/phone|telefone|telemovel|telemóvel|contacto/.test(c)) return '900000000';
  if (/(^|_)nif($|_)/.test(c)) return notNull ? '999999990' : null;
  // Estado do leitor de email (cursores, chaves): fora da cópia de testes
  if (table === 'mycar_poller_state' && c === 'v') return notNull ? '' : null;
  return value;
}

exports.handler = async (event) => {
  if (event.httpMethod === 'OPTIONS') return { statusCode: 204, headers, body: '' };
  if (event.httpMethod !== 'GET') return reply(405, { success: false, error: 'Método não permitido' });
  const admin = adminFrom(event);
  if (!admin) return reply(403, { success: false, error: 'Apenas administradores' });
  const params = event.queryStringParameters || {};

  try {
    const tables = await tableNames();

    if (params.action === 'tables') {
      const out = [];
      for (const t of tables) {
        const cols = await columnsOf(t.name);
        const keys = await keysOf(t.name);
        const ddl = ddlOf(t.name, cols, keys);
        out.push({
          name: t.name,
          approx_rows: Number(t.approx_rows),
          bytes: Number(t.bytes),
          columns: cols.map((c) => c.name),
          ddl: ddl.sql,
          sequences: ddl.sequences,
        });
      }
      console.log(`💾 Backup iniciado por ${admin.username || admin.userId} (${out.length} tabelas)`);
      return reply(200, { success: true, generated_at: new Date().toISOString(), tables: out });
    }

    const table = String(params.table || '');
    if (!tables.some((t) => t.name === table)) return reply(400, { success: false, error: 'Tabela desconhecida' });
    const offset = Math.max(parseInt(params.offset, 10) || 0, 0);
    const anon = params.anon === '1';

    const cols = await columnsOf(table);
    const keys = await keysOf(table);
    const pk = keys.find((k) => k.contype === 'p');
    const pkCols = pk && Array.isArray(pk.cols) ? pk.cols : [];
    const order = pkCols.length ? pkCols.map(qi).join(', ') : 'ctid';
    const { rows } = await pool.query({
      text: `SELECT ${cols.map((c) => `${qi(c.name)}::text`).join(', ')} FROM ${qi(table)}
              ORDER BY ${order} LIMIT ${PAGE_ROWS} OFFSET ${offset}`,
      rowMode: 'array',
    });

    const out = [];
    let size = 0;
    for (let i = 0; i < rows.length; i++) {
      let row = rows[i];
      if (anon) row = row.map((v, j) => anonValue(table, cols[j].name, v, offset + i, cols[j].not_null));
      const len = JSON.stringify(row).length;
      // Uma linha enorme passa sozinha; as outras param no limite da resposta
      if (out.length && size + len > PAGE_BYTES) break;
      out.push(row);
      size += len;
    }
    const done = out.length === rows.length && rows.length < PAGE_ROWS;
    return reply(200, { success: true, table, offset, rows: out, next_offset: offset + out.length, done });
  } catch (error) {
    console.error('[db-backup]', error);
    return reply(500, { success: false, error: 'Erro ao ler a base de dados: ' + error.message });
  }
};
