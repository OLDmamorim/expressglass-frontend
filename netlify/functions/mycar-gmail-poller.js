// netlify/functions/mycar-gmail-poller.js
// Corre a cada 15 min — lê emails não lidos no Gmail e importa serviços por matrícula
// Também aceita POST autenticado para trigger manual via UI

// Polyfill: undici (dep do mailparser) usa File global disponível só no Node 20+
// Em Node 18 o File não é global mas existe em require('buffer')
if (typeof File === 'undefined') {
  try { global.File = require('buffer').File; } catch (_) {
    global.File = class File extends Blob {
      constructor(bits, name, opts = {}) { super(bits, opts); this.name = name; this.lastModified = opts.lastModified ?? Date.now(); }
    };
  }
}

const { Pool } = require('pg');
const Imap = require('imap');
const { simpleParser } = require('mailparser');
const cheerio = require('cheerio');
const { callAI } = require('../lib/ai');
const {
  normalizeSubject,
  isReplySubject,
  extractThreadMeta,
  buildMessageKey,
  extractMyCarMessageBody,
  isMyCarMessage,
  hasExplicitAdvanceAuthorization,
  latestExplicitAdvanceInstruction,
  shouldAnalyzeAsFollowup
} = require('./lib/mycar-email-thread');
const {
  parseValor,
  parseTableHtml,
  parseQuoteText,
  hasQuoteDetails,
  consolidateQuoteRows,
  assignQuoteRows,
  normalizePlate,
  pickQuoteForPlate,
  selectLatestQuoteMessage
} = require('./lib/mycar-quote');
const { ensureImagesTable, saveServiceImages } = require('./lib/mycar-images');
const {
  configuredSenders,
  isNotaEncomendaEmail,
  parseNotasEncomenda,
  matchNotaPdfs,
  ensureNotasTables,
  applyNotasEncomenda
} = require('./lib/mycar-notas-encomenda');
const pdfParse = require('pdf-parse');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const GMAIL_USER     = process.env.MYCAR_GMAIL_USER;
const GMAIL_PASSWORD = process.env.MYCAR_GMAIL_PASSWORD;

function askAI(systemPrompt, userMsg) {
  return callAI({
    system: systemPrompt,
    messages: [{ role: 'user', content: userMsg }],
    max_tokens: 400,
    model: 'gpt-4o-mini'
  });
}

// Analisa uma nova mensagem da mesma conversa. Além de alterações e
// cancelamentos, reconhece a autorização da MyCar para executar o serviço.
async function analyzeFollowupEmail({ existing, subject, body, tableRows }) {
  // Uma ordem inequívoca não deve depender da disponibilidade nem da
  // interpretação da IA. Este é precisamente o caso "Podem avançar".
  if (hasExplicitAdvanceAuthorization(body)) {
    return {
      action: 'autorizar',
      descricao: null,
      valor: null,
      eurocode: null,
      motivo: 'A MyCar deu autorização explícita para avançar.'
    };
  }

  const systemPrompt = `És um assistente que trata emails de acompanhamento de pedidos de serviço recebidos no Mural MyCar Center (oficina de reparação/substituição de vidros automóveis em Portugal).

Já existe uma entrada registada para este assunto de email, com estes dados atuais:
- Descrição: ${existing.descricao || '(vazia)'}
- Valor: ${existing.valor != null ? existing.valor : '(vazio)'}
- Eurocode: ${existing.eurocode || '(vazio)'}
- Estado: ${existing.status}

Chegou agora uma NOVA mensagem da mesma conversa. Analisa apenas a resposta nova e ignora texto antigo citado. A tua tarefa é perceber o que a MyCar está a comunicar:
- "autorizar" — a MyCar autoriza, aprova ou dá ordem explícita para avançar/proceder com o serviço. "Pedido enviado para autorização", "aguardar autorização" ou simples confirmação de receção NÃO são autorização.
- "cancelar" — o email diz que o serviço/encomenda foi cancelado, anulado ou já não é necessário.
- "atualizar" — o email muda algo de facto (ex.: passou de substituição para reparação, mudou o valor, mudou o eurocode/peça, corrigiu a descrição).
- "sem_alteracao" — o email não traz nenhuma alteração relevante ao pedido (ex.: agradecimento, confirmação de receção, resposta administrativa sem novos dados, assunto repetido por engano).

Responde EXCLUSIVAMENTE em JSON válido, sem texto adicional:
{"action": "autorizar" | "cancelar" | "atualizar" | "sem_alteracao", "descricao": "..." ou null, "valor": number ou null, "eurocode": "..." ou null, "motivo": "resumo curto (1 frase, português) do que mudou ou da razão"}

Em "atualizar", só preenche descricao/valor/eurocode quando a nova mensagem realmente indicar esse novo valor — deixa a null o que não for mencionado (não repitas o valor antigo). Nas restantes ações, deixa descricao/valor/eurocode a null.`;

  const tableStr = (tableRows || []).map(r =>
    `- matrícula ${r.matricula || '?'} | serviço: ${r.descricao || '?'} | valor: ${r.valor != null ? r.valor : '?'} | eurocode: ${r.eurocode || '?'}`
  ).join('\n');

  const userMsg = `Assunto do email: ${subject}

Corpo do email:
${body || '(sem texto útil extraído)'}

${tableStr ? `Tabela encontrada no email:\n${tableStr}` : ''}`;

  const result = await askAI(systemPrompt, userMsg);
  if (result.error) throw new Error(result.error.message || 'Erro da IA');

  const text = result.content?.[0]?.text || '';
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('Resposta da IA sem JSON: ' + text.slice(0, 200));
  const parsed = JSON.parse(m[0]);

  if (!['autorizar', 'cancelar', 'atualizar', 'sem_alteracao'].includes(parsed.action)) {
    parsed.action = 'sem_alteracao';
  }
  if (parsed.valor != null && typeof parsed.valor !== 'number') {
    parsed.valor = parseValor(String(parsed.valor));
  }
  // Salvaguarda para respostas muito curtas e inequívocas, como "Podem avançar".
  if (parsed.action === 'sem_alteracao' && hasExplicitAdvanceAuthorization(body)) {
    parsed.action = 'autorizar';
    parsed.motivo = parsed.motivo || 'A MyCar deu autorização explícita para avançar.';
  }
  return parsed;
}

// Extrai o número WIP do assunto: "RE: BR-04-QA | SJNTAAJ12U2111980 | WIP: 61336" → "WIP: 61336"
function extractWip(subject) {
  const m = subject.match(/WIP[:\s]+(\w+)/i);
  return m ? `WIP: ${m[1]}` : null;
}

// Extrai matrícula/VIN do assunto quando o email não traz tabela HTML
// (encaminhados com os dados em imagem, ex.: "FW: BM-79-LI",
//  "FW: BL-45-HM | WF0PXX...", "FW: M-049245//LSJW94393RG049245").
function extractIdFromSubject(subject) {
  if (!subject) return null;
  const s = subject.toUpperCase();
  // Matrícula PT: XX-XX-XX (letras/dígitos)
  const plate = s.match(/\b([A-Z0-9]{2}-[A-Z0-9]{2}-[A-Z0-9]{2})\b/);
  if (plate) return plate[1];
  // VIN: 17 caracteres (sem I, O, Q)
  const vin = s.match(/\b([A-HJ-NPR-Z0-9]{17})\b/);
  if (vin) return vin[1];
  return null;
}

// Extrai o texto útil do email — remove headers de FW, assinaturas e linhas de tabela
function cleanEmailBody(text) {
  if (!text) return null;

  // Se é email encaminhado, pegar só o conteúdo após os headers do original
  const fwdRx = /[-]{4,}\s*(Forwarded message|Mensagem encaminhada|Original Message)/i;
  const fwdIdx = text.search(fwdRx);
  if (fwdIdx >= 0) {
    const after = text.slice(fwdIdx);
    const lines = after.split('\n');
    // saltar linha do marker + headers (From/Date/Subject/To)
    let bodyStart = 0;
    let inHeaders = false;
    for (let i = 0; i < lines.length; i++) {
      if (/^(From|De|Date|Data|Subject|Assunto|To|Para|Cc):/i.test(lines[i].trim())) { inHeaders = true; continue; }
      if (inHeaders && lines[i].trim() === '') { bodyStart = i + 1; break; }
    }
    text = lines.slice(bodyStart).join('\n');
  }

  // Nas respostas, conservar apenas a mensagem nova. O texto citado pode
  // conter uma ordem antiga e não deve influenciar a decisão atual.
  const replySeparators = [
    /^\s*(?:Em|No dia)\s+.+\s+escreveu:\s*$/im,
    /^\s*On\s+.+\s+wrote:\s*$/im,
    /^\s*-{2,}\s*(?:Original Message|Mensagem original)\s*-{2,}\s*$/im,
    /^\s*(?:De|From):[^\n]+\n\s*(?:Enviado|Sent|Data|Date):/im,
    /^\s*_{5,}\s*$/m
  ];
  const replyCut = replySeparators
    .map(rx => text.search(rx))
    .filter(idx => idx > 0)
    .sort((a, b) => a - b)[0];
  if (replyCut !== undefined) text = text.slice(0, replyCut);

  // Cortar na palavra de fecho — assinatura começa depois
  const closingRx = /^(Obrigad[ao][\.\!,]?|Cumprimentos[\.\!]?|Com os melhores cumprimentos|Atenciosamente[\.\!]?|Com estima|Regards|Best regards|Abraços)/im;
  const closingMatch = text.match(closingRx);
  if (closingMatch) {
    text = text.slice(0, closingMatch.index + closingMatch[0].length);
  }

  const cleaned = text.split('\n').filter(line => {
    const t = line.trim();
    if (!t) return false;
    if (/^[-=_*>]{3,}$/.test(t)) return false;                        // dividers / quoted markers
    if (/^(From|De|Date|Data|Subject|Assunto|To|Para|Cc|Sent|Enviado):/i.test(t)) return false;
    if (/^\[?(image|imagem|cid:)/i.test(t)) return false;             // inline images
    if ((t.match(/\t/g) || []).length >= 2) return false;             // linhas de tabela
    // Avisos de segurança do servidor de email
    if (/segurança.*email|email.*nossa.*organiza|email externo|não carregue|atenção.*email/i.test(t)) return false;
    if (/^[\[🔒].*segurança/i.test(t) || /^\[aten/i.test(t)) return false;
    // Linhas de assinatura
    if (/\d{4}-\d{3}/.test(t)) return false;                         // código postal
    if (/^T[:\.\s]+[\+\d]/.test(t) || /^Tel[:\.\s]+[\+\d]/i.test(t)) return false; // telefone
    if (/mailto:|<[^>]+@[^>]{1,30}>/.test(t)) return false;          // mailto / email entre <>
    if (/^(Rua|Av\.|Avenida|Largo|Travessa|Praceta|Estrada)\s/i.test(t)) return false; // morada
    if (/^Enviada?:/i.test(t)) return false;                         // data de reencaminhamento
    return true;
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();

  return cleaned.slice(0, 1000) || null;
}

function emailText(email = {}) {
  const plain = String(email.text || '').trim();
  if (plain) return plain;
  if (!email.html) return '';
  try { return cheerio.load(email.html).text().trim(); }
  catch (_) { return ''; }
}

// Lookup do portal Mycar Center na DB
async function getMycaPortalId(client) {
  const { rows } = await client.query(
    `SELECT id FROM portals WHERE name = 'Mycar Center' LIMIT 1`
  );
  return rows.length > 0 ? rows[0].id : null;
}

async function ensureTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS mycar_services (
      id SERIAL PRIMARY KEY,
      matricula VARCHAR(20) NOT NULL,
      data_servico DATE,
      descricao TEXT,
      valor DECIMAL(10,2),
      eurocode VARCHAR(100),
      status VARCHAR(20) DEFAULT 'pendente' CHECK (status IN ('pendente', 'encomendado', 'realizado', 'faturado', 'rejeitado')),
      email_from VARCHAR(255),
      email_subject VARCHAR(500),
      email_received_at TIMESTAMP,
      portal_id INTEGER,
      notas TEXT,
      obs_tecnico TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS obs_tecnico TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS email_body TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS historico TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS email_subject_normalized TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS email_thread_id VARCHAR(64)`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS email_message_id VARCHAR(500)`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS last_reply_at TIMESTAMP`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS last_reply_body TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS advance_authorized_at TIMESTAMP`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS advance_authorized_reason TEXT`);
  // Migrar constraint de status para incluir novos estados
  await client.query(`ALTER TABLE mycar_services DROP CONSTRAINT IF EXISTS mycar_services_status_check`);
  await client.query(`UPDATE mycar_services SET status = 'realizado' WHERE status = 'tratado'`);
  await client.query(`ALTER TABLE mycar_services ADD CONSTRAINT mycar_services_status_check CHECK (status IN ('pendente', 'encomendado', 'realizado', 'faturado', 'rejeitado'))`);
  // Estado do poller (cursor = último UID processado)
  await client.query(`CREATE TABLE IF NOT EXISTS mycar_poller_state (k TEXT PRIMARY KEY, v TEXT)`);
  // Deduplicação independente do cursor. Permite repetir um lote após erro sem
  // voltar a aplicar respostas que já foram tratadas.
  await client.query(`
    CREATE TABLE IF NOT EXISTS mycar_processed_emails (
      message_key TEXT PRIMARY KEY,
      gmail_message_id VARCHAR(64),
      rfc_message_id VARCHAR(500),
      processed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_mycar_email_thread ON mycar_services(email_thread_id)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_mycar_email_subject_norm ON mycar_services(email_subject_normalized)`);
  // Revisão dos vidros de cada cotação (pedidos com vários vidros)
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS glasses_checked_at TIMESTAMP`);
  // Copiadas para os vidros acrescentados (criadas também em mycar-services)
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS car TEXT`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS n_obra VARCHAR(50)`);
  await client.query(`ALTER TABLE mycar_services ADD COLUMN IF NOT EXISTS in_treatment BOOLEAN DEFAULT FALSE`);
  // Imagens dos emails (anexos e embebidas), por serviço
  await ensureImagesTable(client);
  // Notas de Encomenda (número e PDF), por serviço
  await ensureNotasTables(client);
}

async function getCursor(client) {
  const { rows } = await client.query(`SELECT v FROM mycar_poller_state WHERE k = 'cursor'`);
  return rows.length ? (parseInt(rows[0].v) || 0) : 0;
}
async function setCursor(client, uid) {
  await client.query(
    `INSERT INTO mycar_poller_state (k, v) VALUES ('cursor', $1)
     ON CONFLICT (k) DO UPDATE SET v = $1`,
    [String(uid)]
  );
}

async function getStateInt(client, key) {
  const { rows } = await client.query(`SELECT v FROM mycar_poller_state WHERE k = $1`, [key]);
  return rows.length ? (parseInt(rows[0].v, 10) || 0) : 0;
}

async function setState(client, key, value) {
  await client.query(
    `INSERT INTO mycar_poller_state (k, v) VALUES ($1, $2)
     ON CONFLICT (k) DO UPDATE SET v = $2`,
    [key, String(value)]
  );
}

async function startThreadReplayOnce(client) {
  const { rows } = await client.query(
    `INSERT INTO mycar_poller_state (k, v)
     VALUES ('thread_reply_replay_v1', NOW()::text)
     ON CONFLICT (k) DO NOTHING
     RETURNING k`
  );
  if (rows.length === 0) return false;
  await setCursor(client, 0);
  return true;
}

async function getKnownThreadIds(client) {
  const { rows } = await client.query(
    `SELECT DISTINCT email_thread_id FROM mycar_services WHERE email_thread_id IS NOT NULL`
  );
  return new Set(rows.map(r => String(r.email_thread_id)));
}

async function wasMessageProcessed(client, messageKey) {
  if (!messageKey) return false;
  const { rows } = await client.query(
    `SELECT 1 FROM mycar_processed_emails WHERE message_key = $1 LIMIT 1`,
    [messageKey]
  );
  return rows.length > 0;
}

async function markMessageProcessed(client, messageKey, meta) {
  if (!messageKey) return;
  await client.query(
    `INSERT INTO mycar_processed_emails (message_key, gmail_message_id, rfc_message_id)
     VALUES ($1,$2,$3) ON CONFLICT (message_key) DO NOTHING`,
    [messageKey, meta.gmailMessageId, meta.messageId]
  );
}

function samePlate(a, b) {
  const norm = value => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return Boolean(norm(a) && norm(a) === norm(b));
}

// Um vidro da cotação que ainda não tem serviço: nasce com os dados do pedido
// (email, conversa, WIP, autorização) do serviço que já existe na matrícula.
async function createGlassService(client, anchorId, glass, note) {
  const { rows } = await client.query(
    `INSERT INTO mycar_services
       (matricula, descricao, valor, eurocode, status,
        email_from, email_subject, email_subject_normalized,
        email_thread_id, email_message_id, email_received_at,
        portal_id, notas, email_body, car, n_obra,
        advance_authorized_at, advance_authorized_reason, in_treatment,
        historico, images_checked_at, glasses_checked_at)
     SELECT matricula, $2, $3, $4, 'pendente',
            email_from, email_subject, email_subject_normalized,
            email_thread_id, email_message_id, email_received_at,
            portal_id, notas, email_body, car, n_obra,
            advance_authorized_at, advance_authorized_reason, in_treatment,
            $5, NOW(), NOW()
       FROM mycar_services WHERE id = $1
     RETURNING id`,
    [anchorId, glass.descricao || null, glass.valor ?? null, glass.eurocode || null, note]
  );
  return rows[0]?.id || null;
}

// Os serviços da mesma matrícula e da mesma conversa que `serviceId`.
async function findGlassSiblings(client, serviceId) {
  const { rows } = await client.query(
    `SELECT s.id, s.matricula, s.descricao, s.valor, s.eurocode
       FROM mycar_services s
       JOIN mycar_services base ON base.id = $1
      WHERE REGEXP_REPLACE(UPPER(s.matricula), '[^A-Z0-9]', '', 'g')
          = REGEXP_REPLACE(UPPER(base.matricula), '[^A-Z0-9]', '', 'g')
        AND (s.id = base.id
             OR (base.email_thread_id IS NOT NULL AND s.email_thread_id = base.email_thread_id)
             OR (NULLIF(base.email_subject_normalized, '') IS NOT NULL
                 AND s.email_subject_normalized = base.email_subject_normalized))
      ORDER BY s.id`,
    [serviceId]
  );
  return rows;
}

// Distribui os vidros de uma cotação pelos serviços da conversa: os vidros
// sem serviço são criados e os outros serviços só ganham o que lhes falta.
// Devolve o vidro que coube a `service` (ou null) e quantos foram criados.
async function applyQuoteGlasses(client, service, quoteRows, note) {
  const glasses = consolidateQuoteRows(quoteRows, service.matricula)
    .filter(g => samePlate(g.matricula, service.matricula) && hasQuoteDetails(g));
  if (glasses.length === 0) return { glass: null, created: 0 };

  const siblings = await findGlassSiblings(client, service.id);
  let glassForService = null, created = 0;
  for (const { glass, existing } of assignQuoteRows(glasses, siblings)) {
    if (!existing) {
      if (await createGlassService(client, service.id, glass, note)) created++;
    } else if (existing.id === service.id) {
      glassForService = glass;
    } else {
      await client.query(
        `UPDATE mycar_services
            SET descricao = COALESCE(NULLIF(descricao, ''), $1::text),
                valor     = COALESCE(valor, $2::numeric),
                eurocode  = COALESCE(NULLIF(eurocode, ''), $3::text),
                updated_at = NOW()
          WHERE id = $4`,
        [glass.descricao || null, glass.valor ?? null, glass.eurocode || null, existing.id]
      );
    }
  }
  return { glass: glassForService, created };
}

// Todos os serviços desta conversa para a matrícula (um por vidro pedido).
async function findExistingServices(client, svc, meta, subject, wip) {
  const refs = [...new Set([meta.messageId, ...meta.references].filter(Boolean))];

  // Primeiro, identificadores fortes da conversa. Funcionam mesmo que o
  // assunto seja alterado numa resposta.
  if (meta.gmailThreadId || refs.length || wip) {
    const { rows } = await client.query(
      `SELECT id, matricula, descricao, valor, eurocode, status,
              email_subject, email_subject_normalized, email_thread_id,
              email_message_id, email_received_at, advance_authorized_at
         FROM mycar_services
        WHERE ($1::text IS NOT NULL AND email_thread_id = $1)
           OR (CARDINALITY($2::text[]) > 0 AND email_message_id = ANY($2::text[]))
           OR ($3::text IS NOT NULL AND notas = $3)
        ORDER BY updated_at DESC, id DESC
        LIMIT 50`,
      [meta.gmailThreadId, refs, wip]
    );
    const byPlate = svc?.matricula ? rows.filter(r => samePlate(r.matricula, svc.matricula)) : [];
    if (byPlate.length) return byPlate;
    // Sem matrícula (assunto alterado): só serve se a conversa for de uma só viatura.
    if (!svc?.matricula && rows.length && rows.every(r => samePlate(r.matricula, rows[0].matricula))) return rows;
  }

  if (!svc?.matricula) return [];

  // Compatibilidade com os registos antigos, que ainda não têm IDs Gmail:
  // restringir à matrícula e comparar o assunto sem RE:/FW:/ENC:.
  const { rows } = await client.query(
    `SELECT id, matricula, descricao, valor, eurocode, status,
            email_subject, email_subject_normalized, email_thread_id,
            email_message_id, email_received_at, advance_authorized_at
       FROM mycar_services
      WHERE REGEXP_REPLACE(UPPER(matricula), '[^A-Z0-9]', '', 'g') = $1
      ORDER BY updated_at DESC, id DESC
      LIMIT 50`,
    [String(svc.matricula).toUpperCase().replace(/[^A-Z0-9]/g, '')]
  );
  const normalized = meta.normalizedSubject || normalizeSubject(subject);
  return rows.filter(r =>
    r.email_subject === subject ||
    (r.email_subject_normalized || normalizeSubject(r.email_subject)) === normalized
  );
}

// Janela de leitura e limites por execução. Lemos CABEÇALHOS de muitos
// emails (barato) mas só descarregamos o CORPO dos que são mesmo de
// serviço (matrícula no assunto), para não esgotar o tempo.
const SEARCH_DAYS   = 40;   // janela de pesquisa
const SCAN_PER_RUN  = 25;   // quantos emails analisamos (cabeçalho) por execução
const BODY_PER_RUN  = 6;    // quantos corpos descarregamos por execução
const PENDING_REPLY_SWEEP_PER_RUN = 5;
const THREAD_MESSAGES_PER_SERVICE = 12;

// O replay geral percorre milhares de mensagens por cursor e pode demorar
// horas. Esta ronda vai diretamente aos processos ainda pendentes, pesquisa a
// respetiva matrícula no Gmail e recupera ordens explícitas sem esperar que o
// cursor histórico chegue à data da resposta.
async function getPendingReplySweepCandidates(client, limit) {
  // v3 força uma nova passagem depois de acrescentarmos a leitura das tabelas
  // que o Outlook converte em texto. Damos prioridade aos registos que já
  // ficaram verdes mas continuam sem a cotação, como o BU-68-AX.
  const stateKey = 'pending_reply_sweep_cursor_v3';
  const cursor = await getStateInt(client, stateKey);
  const fields = `id, matricula, descricao, valor, eurocode,
                  email_received_at, advance_authorized_at`;
  const active = `status IN ('pendente', 'encomendado')
    AND matricula IS NOT NULL
    AND email_received_at IS NOT NULL
    AND email_received_at >= NOW() - INTERVAL '45 days'
    AND (
      advance_authorized_at IS NULL
      OR NULLIF(TRIM(descricao), '') IS NULL
      OR valor IS NULL
      OR NULLIF(TRIM(eurocode), '') IS NULL
    )`;
  const priority = `(advance_authorized_at IS NOT NULL AND (
      NULLIF(TRIM(descricao), '') IS NULL
      OR valor IS NULL
      OR NULLIF(TRIM(eurocode), '') IS NULL
    )) DESC, id DESC`;

  const { rows: after } = await client.query(
    `SELECT ${fields} FROM mycar_services
      WHERE ${active} AND ($1::int = 0 OR id < $1)
      ORDER BY ${priority} LIMIT $2`,
    [cursor, limit]
  );

  let rows = after;
  if (rows.length < limit && cursor > 0) {
    const { rows: wrapped } = await client.query(
      `SELECT ${fields} FROM mycar_services
        WHERE ${active} AND id > $1
        ORDER BY ${priority} LIMIT $2`,
      [cursor, limit - rows.length]
    );
    rows = rows.concat(wrapped);
  }

  if (rows.length > 0) await setState(client, stateKey, rows[rows.length - 1].id);
  return rows;
}

function connectReadOnlyInbox() {
  return new Promise((resolve, reject) => {
    if (!GMAIL_USER || !GMAIL_PASSWORD) {
      reject(new Error('MYCAR_GMAIL_USER ou MYCAR_GMAIL_PASSWORD não configurados'));
      return;
    }
    const imap = new Imap({
      user: GMAIL_USER, password: GMAIL_PASSWORD, host: 'imap.gmail.com',
      port: 993, tls: true, tlsOptions: { rejectUnauthorized: false },
      connTimeout: 20000, authTimeout: 10000
    });
    imap.once('ready', () => {
      imap.openBox('INBOX', true, (err) => {
        if (err) { try { imap.end(); } catch (_) {} reject(err); return; }
        resolve(imap);
      });
    });
    imap.once('error', reject);
    imap.connect();
  });
}

function fetchMessagesForPendingService(imap, service) {
  return new Promise((resolve, reject) => {
    const since = new Date(service.email_received_at);
    since.setDate(since.getDate() - 1);
    imap.search([['SINCE', since], ['HEADER', 'SUBJECT', service.matricula]], (err, uids) => {
      if (err) { reject(err); return; }
      const selected = (uids || [])
        .sort((a, b) => b - a)
        .slice(0, THREAD_MESSAGES_PER_SERVICE);
      if (selected.length === 0) { resolve([]); return; }

      const pending = [];
      const fetcher = imap.fetch(selected, { bodies: '', markSeen: false });
      fetcher.on('message', (msg) => {
        const chunks = [];
        let attrs = {};
        pending.push(new Promise((done) => {
          msg.on('body', stream => stream.on('data', chunk => chunks.push(chunk)));
          msg.once('attributes', value => { attrs = value || {}; });
          msg.once('end', async () => {
            try {
              const parsed = await simpleParser(Buffer.concat(chunks));
              parsed._imapAttrs = attrs;
              parsed._imapUid = attrs?.uid;
              done(parsed);
            } catch (error) {
              console.error(`⚠️ Resposta ${service.matricula} inválida:`, error.message);
              done(null);
            }
          });
        }));
      });
      fetcher.once('error', reject);
      fetcher.once('end', async () => resolve((await Promise.all(pending)).filter(Boolean)));
    });
  });
}

async function runPendingReplySweep(client, limit = PENDING_REPLY_SWEEP_PER_RUN) {
  let candidates;
  try {
    candidates = await getPendingReplySweepCandidates(client, limit);
  } catch (error) {
    error.reanalysisStage = 'candidates';
    throw error;
  }
  const stats = {
    scanned: 0, authorized: 0, detailsRecovered: 0, blocked: 0, images: 0, glassesCreated: 0,
    errors: 0, messageErrors: 0, errorStages: {}
  };
  if (candidates.length === 0) return stats;

  let imap;
  try {
    imap = await connectReadOnlyInbox();
  } catch (error) {
    error.reanalysisStage = 'connect';
    throw error;
  }
  try {
    let reconnectUsed = false;
    for (const service of candidates) {
      let stage = 'fetch';
      try {
        stats.scanned++;
        const target = String(service.matricula).toUpperCase().replace(/[^A-Z0-9]/g, '');
        let emails;
        try {
          emails = await fetchMessagesForPendingService(imap, service);
        } catch (firstError) {
          if (reconnectUsed) throw firstError;
          reconnectUsed = true;
          stage = 'reconnect';
          try { imap.end(); } catch (_) {}
          imap = await connectReadOnlyInbox();
          stage = 'fetch_retry';
          emails = await fetchMessagesForPendingService(imap, service);
        }
        stage = 'images';
        for (const email of emails) {
          const subjectMatches = String(email.subject || '')
            .toUpperCase().replace(/[^A-Z0-9]/g, '').includes(target);
          if (!subjectMatches) continue;
          const meta = extractThreadMeta(email, email._imapAttrs || {}, email._imapUid);
          stats.images += await saveServiceImages(client, service.id, email, meta);
        }

        stage = 'messages';
        const messages = emails.flatMap(email => {
          try {
            const text = emailText(email);
            const myCarBody = extractMyCarMessageBody({ ...email, text });
            const subjectMatches = String(email.subject || '')
              .toUpperCase().replace(/[^A-Z0-9]/g, '').includes(target);
            if (!myCarBody || !subjectMatches) return [];

            const rows = [];
            try {
              if (email.html) rows.push(...parseTableHtml(email.html));
            } catch (error) {
              stats.messageErrors++;
              console.error(`⚠️ HTML da resposta ${service.matricula} inválido:`, error.message);
            }
            try {
              rows.push(...parseQuoteText(text, service.matricula));
            } catch (error) {
              stats.messageErrors++;
              console.error(`⚠️ Texto da resposta ${service.matricula} inválido:`, error.message);
            }

            return [{
              date: email.date,
              body: cleanEmailBody(myCarBody),
              meta: extractThreadMeta(email, email._imapAttrs || {}, email._imapUid),
              tableRows: consolidateQuoteRows(rows, service.matricula)
            }];
          } catch (error) {
            stats.messageErrors++;
            console.error(`⚠️ Resposta ${service.matricula} ignorada:`, error.message);
            return [];
          }
          });
        stage = 'decision';
        const decision = latestExplicitAdvanceInstruction(messages, service.email_received_at);
        const quoteMessage = selectLatestQuoteMessage(messages, service.matricula);

        // A resposta da MyCar costuma citar o nosso email anterior, onde está
        // a tabela da cotação. Consolidamos esses dados ANTES de marcar o
        // reply como processado, para o visto verde nunca deixar o card vazio.
        if (quoteMessage) {
          stage = 'quote_update';
          const meta = quoteMessage.meta || {};
          const quoteDateValue = new Date(quoteMessage.date);
          const quoteDate = Number.isFinite(quoteDateValue.getTime()) ? quoteDateValue : new Date();
          const stamp = quoteDate.toLocaleString('pt-PT');
          // Com vários vidros, cada serviço fica com o seu e os que faltam são criados.
          const glasses = await applyQuoteGlasses(client, service, quoteMessage.tableRows,
            `[${stamp}] Vidro acrescentado a partir da cotação`);
          stats.glassesCreated += glasses.created;
          const quote = glasses.glass || { descricao: null, valor: null, eurocode: null };
          const summary = [
            quote.descricao,
            quote.valor != null ? `${quote.valor.toFixed(2)} €` : null,
            quote.eurocode
          ].filter(Boolean).join(' | ');
          const { rows: recovered } = await client.query(
            `UPDATE mycar_services
                SET descricao = COALESCE($1::text, descricao),
                    valor = COALESCE($2::numeric, valor),
                    eurocode = COALESCE($3::text, eurocode),
                    email_thread_id = COALESCE(email_thread_id, $4::text),
                    email_message_id = COALESCE(email_message_id, $5::text),
                    last_reply_at = CASE
                      WHEN last_reply_at IS NULL OR last_reply_at <= $6::timestamp THEN $6::timestamp
                      ELSE last_reply_at END,
                    last_reply_body = CASE
                      WHEN last_reply_at IS NULL OR last_reply_at <= $6::timestamp THEN $7::text
                      ELSE last_reply_body END,
                    historico = COALESCE(NULLIF(historico, '') || E'\n', '') || $8::text,
                    updated_at = NOW()
              WHERE id = $9
                AND (
                  ($1::text IS NOT NULL AND descricao IS DISTINCT FROM $1::text)
                  OR ($2::numeric IS NOT NULL AND valor IS DISTINCT FROM $2::numeric)
                  OR ($3::text IS NOT NULL AND eurocode IS DISTINCT FROM $3::text)
                )
              RETURNING id`,
            [quote.descricao, quote.valor, quote.eurocode,
             meta.gmailThreadId || null, meta.messageId || null, quoteDate,
             quoteMessage.body || null,
             `[${stamp}] Cotação importada da resposta MyCar: ${summary}`,
             service.id]
          );
          if (recovered.length > 0) {
            stats.detailsRecovered++;
            console.log(`💶 Cotação recuperada: ${service.matricula} | ${summary}`);
          }
        }

        if (decision?.action === 'bloquear') {
          stats.blocked++;
          continue;
        }
        if (decision?.action !== 'autorizar') continue;

        stage = 'authorization_update';
        const reason = 'A MyCar deu autorização explícita para avançar.';
        const stamp = new Date(decision.date).toLocaleString('pt-PT');
        const meta = decision.meta || {};
        const { rows } = await client.query(
          `UPDATE mycar_services
              SET email_thread_id = COALESCE(email_thread_id, $1),
                  email_message_id = COALESCE(email_message_id, $2),
                  last_reply_at = $3,
                  last_reply_body = $4,
                  advance_authorized_at = $3,
                  advance_authorized_reason = $5,
                  historico = COALESCE(NULLIF(historico, '') || E'\n', '') || $6,
                  updated_at = NOW()
            WHERE id = $7 AND advance_authorized_at IS NULL
            RETURNING id`,
          [meta.gmailThreadId || null, meta.messageId || null, decision.date,
           decision.body, reason, `[${stamp}] ✅ Autorizado pela MyCar: ${reason}`, service.id]
        );
        // Só depois de consolidar a cotação é seguro impedir que o poller
        // principal volte a tratar esta mesma autorização.
        await markMessageProcessed(client, buildMessageKey(meta), meta);
        if (rows.length > 0) {
          stats.authorized++;
          console.log(`✅ Autorização recuperada diretamente: ${service.matricula}`);
        }
      } catch (error) {
        stats.errors++;
        stats.errorStages[stage] = (stats.errorStages[stage] || 0) + 1;
        console.error(`⚠️ Reanálise direta ${service.matricula} falhou:`, error.message);
      }
    }
  } finally {
    try { imap.end(); } catch (_) {}
  }
  return stats;
}

// Determinístico via CURSOR (último UID processado). Não depende de marcar
// como lido, por isso nunca fica preso a reler os mesmos emails.
// Devolve { emails, nextCursor, remaining, scanned }.
function fetchBatch(cursor, knownThreadIds = new Set()) {
  return new Promise((resolve, reject) => {
    if (!GMAIL_USER || !GMAIL_PASSWORD) {
      reject(new Error('MYCAR_GMAIL_USER ou MYCAR_GMAIL_PASSWORD não configurados'));
      return;
    }
    const imap = new Imap({
      user: GMAIL_USER, password: GMAIL_PASSWORD, host: 'imap.gmail.com',
      port: 993, tls: true, tlsOptions: { rejectUnauthorized: false },
      connTimeout: 20000, authTimeout: 10000
    });
    const fail = (e) => { try { imap.end(); } catch (_) {} reject(e); };

    imap.once('ready', () => {
      imap.openBox('INBOX', true, (err) => { // readonly — não alteramos flags
        if (err) return fail(err);
        const since = new Date(); since.setDate(since.getDate() - SEARCH_DAYS);
        imap.search([['SINCE', since]], (err, uids) => {
          if (err) return fail(err);
          uids = (uids || []).sort((a, b) => a - b);
          const pend = uids.filter(u => u > cursor);
          const scanBatch = pend.slice(0, SCAN_PER_RUN);
          if (scanBatch.length === 0) { imap.end(); return resolve({ emails: [], nextCursor: cursor, remaining: 0, scanned: 0 }); }

          // Fase 1 — cabeçalhos (assunto) para saber quais são de serviço
          const subjOf = {};
          const replyHeaderOf = {};
          const attrsOf = {};
          const hf = imap.fetch(scanBatch, { bodies: 'HEADER.FIELDS (SUBJECT IN-REPLY-TO REFERENCES)', markSeen: false });
          hf.on('message', (msg) => {
            let uid = null; const chunks = [];
            msg.on('body', (stream) => { stream.on('data', c => chunks.push(c)); });
            msg.once('attributes', (a) => { uid = a.uid; attrsOf[a.uid] = a; });
            msg.once('end', () => {
              const h = Imap.parseHeader(Buffer.concat(chunks).toString('utf8'));
              subjOf[uid] = (h.subject && h.subject[0]) || '';
              replyHeaderOf[uid] = Boolean(
                (h['in-reply-to'] && h['in-reply-to'].length) ||
                (h.references && h.references.length)
              );
            });
          });
          hf.once('error', fail);
          hf.once('end', () => {
            const relevant = scanBatch.filter(u => {
              const subject = subjOf[u] || '';
              const threadId = attrsOf[u]?.['x-gm-thrid'];
              return Boolean(
                extractIdFromSubject(subject) ||
                (threadId != null && knownThreadIds.has(String(threadId))) ||
                isReplySubject(subject) ||
                replyHeaderOf[u]
              );
            });
            // Cursor: se todos os relevantes cabem no limite de corpos, avança
            // por toda a janela analisada; senão pára no último corpo lido.
            let bodyUids, nextCursor;
            if (relevant.length <= BODY_PER_RUN) {
              bodyUids = relevant;
              nextCursor = scanBatch[scanBatch.length - 1];
            } else {
              bodyUids = relevant.slice(0, BODY_PER_RUN);
              nextCursor = bodyUids[bodyUids.length - 1];
            }
            const remaining = pend.filter(u => u > nextCursor).length;
            console.log(`📬 janela:${scanBatch.length} | serviço:${relevant.length} | corpos:${bodyUids.length} | cursor:${cursor}→${nextCursor} | faltam:${remaining}`);

            if (bodyUids.length === 0) { imap.end(); return resolve({ emails: [], nextCursor, remaining, scanned: scanBatch.length }); }

            // Fase 2 — corpo completo só dos relevantes
            const emails = [];
            const bf = imap.fetch(bodyUids, { bodies: '', markSeen: false });
            const pending = [];
            bf.on('message', (msg) => {
              const chunks = [];
              let attrs = {};
              const p = new Promise((res) => {
                msg.on('body', (stream) => { stream.on('data', c => chunks.push(c)); });
                msg.once('attributes', a => { attrs = a || {}; });
                msg.once('end', () => res({ raw: Buffer.concat(chunks), attrs }));
              });
              pending.push(p);
            });
            bf.once('error', fail);
            bf.once('end', async () => {
              // Um email problemático não pode travar o lote — salta-o.
              for (const item of await Promise.all(pending)) {
                try {
                  const parsed = await simpleParser(item.raw);
                  parsed._imapAttrs = item.attrs;
                  parsed._imapUid = item.attrs?.uid;
                  emails.push(parsed);
                }
                catch (e) { console.error('⚠️ simpleParser falhou, email ignorado:', e.message); }
              }
              imap.end();
              resolve({ emails, nextCursor, remaining, scanned: scanBatch.length });
            });
          });
        });
      });
    });
    imap.once('error', reject);
    imap.connect();
  });
}

const jwt = require('jsonwebtoken');
const JWT_SECRET = process.env.JWT_SECRET;

// Remarca como NÃO LIDOS os emails dos últimos N dias, para o poller os reler
// e preencher os detalhes (recuperação após importações incompletas).
function resetSeen(days) {
  return new Promise((resolve, reject) => {
    if (!GMAIL_USER || !GMAIL_PASSWORD) { reject(new Error('Gmail não configurado')); return; }
    const imap = new Imap({
      user: GMAIL_USER, password: GMAIL_PASSWORD, host: 'imap.gmail.com',
      port: 993, tls: true, tlsOptions: { rejectUnauthorized: false },
      connTimeout: 20000, authTimeout: 10000
    });
    imap.once('ready', () => {
      imap.openBox('INBOX', false, (err) => {
        if (err) { imap.end(); reject(err); return; }
        const since = new Date(); since.setDate(since.getDate() - days);
        imap.search([['SINCE', since]], (err, uids) => {
          if (err) { imap.end(); reject(err); return; }
          if (!uids || uids.length === 0) { imap.end(); resolve(0); return; }
          imap.delFlags(uids, ['\\Seen'], (err2) => {
            imap.end();
            if (err2) reject(err2); else resolve(uids.length);
          });
        });
      });
    });
    imap.once('error', reject);
    imap.connect();
  });
}

async function runPoller() {
  console.log('🔄 Mycar Gmail Poller: início');

  const client = await pool.connect();
  try {
    await ensureTable(client);
    const portalId = await getMycaPortalId(client);
    const replayStarted = await startThreadReplayOnce(client);
    if (replayStarted) console.log('↩️ Reanálise única das respostas MyCar dos últimos 40 dias iniciada');
    const cursor = await getCursor(client);
    const knownThreadIds = await getKnownThreadIds(client);

    // Prioridade aos processos que o técnico ainda vê como pendentes. Assim,
    // uma resposta antiga como a do BU-23-JN é encontrada pelo assunto da
    // própria matrícula, sem ficar à espera do replay geral de toda a caixa.
    let replySweep = {
      scanned: 0, authorized: 0, detailsRecovered: 0, blocked: 0, images: 0, glassesCreated: 0,
      errors: 0, messageErrors: 0, errorStages: {}
    };
    try {
      replySweep = await runPendingReplySweep(client);
    } catch (error) {
      replySweep.errors++;
      const stage = error.reanalysisStage || 'start';
      replySweep.errorStages[stage] = (replySweep.errorStages[stage] || 0) + 1;
      console.error('⚠️ Reanálise direta dos pendentes falhou:', error.message);
    }

    // Notas de Encomenda da MyCar (número e PDF de cada serviço)
    let notas = { emails: 0, linhas: 0, associadas: 0, criados: 0, semServico: 0, pdfs: 0, erros: 0 };
    try {
      notas = await runNotasEncomendaSweep(client);
    } catch (error) {
      notas.erros++;
      console.error('⚠️ Notas de encomenda falharam:', error.message);
    }

    const { emails, nextCursor, remaining, scanned } = await fetchBatch(cursor, knownThreadIds);

    if (emails.length === 0) {
      // Janela só com ruído: pode avançar imediatamente.
      if (nextCursor > cursor) await setCursor(client, nextCursor);
      console.log(`📭 Nada de serviço nesta janela (analisados ${scanned || 0})`);
      return {
        processed: replySweep.authorized + replySweep.detailsRecovered,
        emails: 0,
        remaining,
        stats: {
          withTable: 0, viaSubject: 0, noId: scanned || 0,
          inserted: 0, updated: 0, skipped: 0, htmlVazio: 0,
          autorizados: replySweep.authorized,
          detalhesRecuperados: replySweep.detailsRecovered,
          imagensReanalise: replySweep.images,
          vidrosAcrescentados: replySweep.glassesCreated,
          notasEncomenda: notas,
          pendentesReanalisados: replySweep.scanned,
          errosReanalise: replySweep.errors,
          emailsInvalidosReanalise: replySweep.messageErrors,
          fasesErroReanalise: replySweep.errorStages
        }
      };
    }

    let totalImported = replySweep.authorized + replySweep.detailsRecovered;
    const stats = {
      withTable: 0, viaSubject: 0, viaThread: 0, noId: 0,
      inserted: 0, updated: 0, skipped: 0, duplicated: 0,
      htmlVazio: 0, atualizadosIA: 0, autorizados: replySweep.authorized,
      detalhesRecuperados: replySweep.detailsRecovered,
      imagensReanalise: replySweep.images,
      vidrosAcrescentados: replySweep.glassesCreated,
      notasEncomenda: notas,
      emailsInvalidosReanalise: replySweep.messageErrors,
      fasesErroReanalise: replySweep.errorStages,
      cancelados: 0, erros: 0, imagens: 0,
      pendentesReanalisados: replySweep.scanned,
      errosReanalise: replySweep.errors
    };

    for (const email of emails) {
     try {
      const subject  = email.subject || '';
      const from     = email.from?.text || '';
      const date     = email.date || new Date();
      const html     = email.html || '';
      const wip      = extractWip(subject);
      const rawText  = emailText(email);
      const myCarBody = extractMyCarMessageBody({ ...email, text: rawText });
      const body     = cleanEmailBody(myCarBody || rawText);
      const fromMyCar = Boolean(myCarBody) || isMyCarMessage({ ...email, text: rawText });
      const meta     = extractThreadMeta(email, email._imapAttrs || {}, email._imapUid);
      const messageKey = buildMessageKey(meta);

      if (await wasMessageProcessed(client, messageKey)) {
        stats.duplicated++;
        continue;
      }

      // Uma Nota de Encomenda ("FW: NOTAS DE ENCOMENDA") não é um pedido: as
      // linhas da tabela não são serviços novos. É tratada à parte
      // (runNotasEncomendaSweep), que tem a sua própria marca de processado.
      if (isNotaEncomendaEmail(email, configuredSenders())) {
        stats.notasEncomendaIgnoradas = (stats.notasEncomendaIgnoradas || 0) + 1;
        await markMessageProcessed(client, messageKey, meta);
        continue;
      }

      if (!html) stats.htmlVazio++;

      // Matrícula/VIN vem do ASSUNTO (fiável); os detalhes (serviço/valor/
      // eurocode) vêm da TABELA no corpo. Juntamos os dois.
      const subjId = extractIdFromSubject(subject);
      const parsedTableRows = [
        ...(html ? parseTableHtml(html) : []),
        ...parseQuoteText(rawText, subjId)
      ];
      const tableRows = consolidateQuoteRows(parsedTableRows, subjId);
      if (tableRows.length > 0) stats.withTable++;

      let services;
      if (tableRows.length > 0) {
        services = tableRows.map(r => ({
          matricula: (r.matricula && r.matricula.length >= 4) ? r.matricula : subjId,
          descricao: r.descricao, valor: r.valor, eurocode: r.eurocode, ne: r.ne
        })).filter(s => s.matricula);
      } else if (subjId) {
        services = [{ matricula: subjId, descricao: null, valor: null, eurocode: null, ne: null }];
        stats.viaSubject++;
      } else {
        // O assunto pode ter sido alterado na resposta. Recuperar o processo
        // pelo ID da conversa, In-Reply-To/References ou WIP.
        const existingByThread = await findExistingServices(client, null, meta, subject, wip);
        if (existingByThread.length) {
          services = [{
            matricula: existingByThread[0].matricula,
            descricao: null, valor: null, eurocode: null, ne: null,
            _existing: existingByThread
          }];
          stats.viaThread++;
        } else {
          stats.noId++;
          await markMessageProcessed(client, messageKey, meta);
          continue; // não pertence a um processo MyCar conhecido
        }
      }
      if (services.length === 0) {
        stats.noId++;
        await markMessageProcessed(client, messageKey, meta);
        continue;
      }
      console.log(`📧 "${subject}" | tabela:${tableRows.length} | serviços:${services.length}`);

      // Um pedido pode ter vários vidros, cada um com o seu serviço. Ligamos
      // cada linha da cotação ao serviço desse vidro; os que ainda não
      // existem são criados. Uma resposta sem cotação (ex.: "podem avançar")
      // vale para todos os vidros da matrícula.
      const assignments = [];
      const byPlate = new Map();
      for (const svc of services) {
        const key = normalizePlate(svc.matricula);
        if (!byPlate.has(key)) byPlate.set(key, []);
        byPlate.get(key).push(svc);
      }
      for (const glasses of byPlate.values()) {
        const first = glasses[0];
        const candidates = first._existing || await findExistingServices(client, first, meta, subject, wip);
        const anchor = candidates[0] || null;
        if (glasses.some(hasQuoteDetails)) {
          for (const { glass, existing } of assignQuoteRows(glasses, candidates)) {
            assignments.push({ svc: glass, e: existing, anchor, singleGlass: glasses.length === 1 });
          }
        } else if (candidates.length) {
          for (const e of candidates) {
            assignments.push({ svc: first, e, anchor, singleGlass: candidates.length === 1 });
          }
        } else {
          assignments.push({ svc: first, e: null, anchor: null, singleGlass: true });
        }
      }

      // A IA lê a resposta uma vez por email; a decisão vale para todos os vidros.
      let aiDecision;
      // As fotos do email ficam no primeiro serviço da matrícula (o mural junta-as).
      const platesWithImages = new Set();
      const saveImagesOnce = async (serviceId, matricula) => {
        const key = normalizePlate(matricula);
        if (platesWithImages.has(key)) return;
        platesWithImages.add(key);
        stats.imagens += await saveServiceImages(client, serviceId, email, meta);
      };

      for (const { svc, e, anchor, singleGlass } of assignments) {
        if (e) {
          let serviceChanged = false;
          const isFollowupMessage = shouldAnalyzeAsFollowup(e, { subject, date, meta });

          // Aprender os identificadores desta conversa para que as próximas
          // respostas sejam associadas mesmo que o assunto mude por completo.
          await client.query(
            `UPDATE mycar_services
                SET email_thread_id = COALESCE(email_thread_id, $1),
                    email_message_id = COALESCE(email_message_id, $2),
                    email_subject_normalized = COALESCE(NULLIF(email_subject_normalized, ''), $3),
                    last_reply_at = $4,
                    last_reply_body = $5,
                    updated_at = NOW()
              WHERE id = $6`,
            [meta.gmailThreadId, meta.messageId, meta.normalizedSubject, date, body, e.id]
          );

          // As fotos que vierem nesta resposta juntam-se às do processo.
          await saveImagesOnce(e.id, e.matricula);

          const temNovos = hasQuoteDetails(svc);
          if (temNovos) {
            const { rows: detailChanges } = await client.query(
              `UPDATE mycar_services
                 SET matricula = $1,
                     descricao = COALESCE($2::text, descricao),
                     valor     = COALESCE($3::numeric, valor),
                     eurocode  = COALESCE($4::text, eurocode),
                     notas     = COALESCE(notas, $5),
                     updated_at = NOW()
               WHERE id = $6
                 AND (
                   ($2::text IS NOT NULL AND descricao IS DISTINCT FROM $2::text)
                   OR ($3::numeric IS NOT NULL AND valor IS DISTINCT FROM $3::numeric)
                   OR ($4::text IS NOT NULL AND eurocode IS DISTINCT FROM $4::text)
                 )
               RETURNING id`,
              [svc.matricula, svc.descricao, svc.valor, svc.eurocode, wip, e.id]
            );
            if (detailChanges.length > 0) {
              serviceChanged = true; stats.updated++;
              console.log(`🔧 Cotação atualizada: ${svc.matricula} | ${svc.descricao} | €${svc.valor}`);
            }
          }

          // Uma resposta é analisada mesmo que traga novamente a tabela
          // original citada. A mensagem inicial, quando relida na recuperação,
          // serve apenas para aprender os IDs da conversa.
          let decision = null;
          if (isFollowupMessage && fromMyCar) {
            if (aiDecision === undefined) {
              aiDecision = null;
              try {
                aiDecision = await analyzeFollowupEmail({ existing: e, subject, body, tableRows });
              } catch (aiErr) {
                if (hasExplicitAdvanceAuthorization(body)) {
                  aiDecision = { action: 'autorizar', motivo: 'A MyCar deu autorização explícita para avançar.' };
                } else {
                  console.error('⚠️ IA de acompanhamento falhou:', aiErr.message);
                }
              }
            }
            decision = aiDecision;
            // A alteração proposta pela IA é de um vidro; com vários, a cotação manda.
            if (decision?.action === 'atualizar' && !singleGlass) decision = null;
          }

          const stamp = new Date(date).toLocaleString('pt-PT');
          if (decision?.action === 'autorizar') {
            const reason = decision.motivo || 'A MyCar autorizou o avanço do serviço.';
            await client.query(
              `UPDATE mycar_services
                  SET status = CASE WHEN status = 'rejeitado' THEN 'pendente' ELSE status END,
                      advance_authorized_at = $1,
                      advance_authorized_reason = $2,
                      historico = COALESCE(NULLIF(historico, '') || E'\n', '') || $3,
                      updated_at = NOW()
                WHERE id = $4`,
              [date, reason, `[${stamp}] ✅ Autorizado pela MyCar: ${reason}`, e.id]
            );
            serviceChanged = true; stats.autorizados++;
            console.log(`✅ Autorizado para avançar: ${e.id} | ${reason}`);
          } else if (decision?.action === 'cancelar') {
            await client.query(
              `UPDATE mycar_services
                  SET status = 'rejeitado',
                      advance_authorized_at = NULL,
                      advance_authorized_reason = NULL,
                      historico = COALESCE(NULLIF(historico, '') || E'\n', '') || $1,
                      updated_at = NOW()
                WHERE id = $2`,
              [`[${stamp}] Cancelado por email de acompanhamento: ${decision.motivo || subject}`, e.id]
            );
            serviceChanged = true; stats.cancelados++;
            console.log(`🚫 Cancelado por email: ${e.id} | ${decision.motivo || ''}`);
          } else if (decision?.action === 'atualizar') {
            await client.query(
              `UPDATE mycar_services
                  SET descricao = COALESCE($1, descricao),
                      valor     = COALESCE($2, valor),
                      eurocode  = COALESCE($3, eurocode),
                      historico = COALESCE(NULLIF(historico, '') || E'\n', '') || $4,
                      updated_at = NOW()
                WHERE id = $5`,
              [decision.descricao, decision.valor, decision.eurocode,
               `[${stamp}] Alterado por email de acompanhamento: ${decision.motivo || ''}`, e.id]
            );
            serviceChanged = true; stats.atualizadosIA++;
            console.log(`✏️ Atualizado por IA: ${e.id} | ${decision.motivo || ''}`);
          } else if (!serviceChanged) {
            stats.skipped++;
          }

          if (serviceChanged) totalImported++;
          continue;
        }

        if (anchor) {
          const stamp = new Date(date).toLocaleString('pt-PT');
          const newId = await createGlassService(client, anchor.id, svc,
            `[${stamp}] Vidro acrescentado a partir da cotação`);
          if (newId) {
            totalImported++; stats.inserted++;
            console.log(`✅ Vidro acrescentado: ${svc.matricula} | ${svc.descricao} | €${svc.valor}`);
            continue;
          }
        }

        const { rows: insertedRows } = await client.query(
          `INSERT INTO mycar_services
             (matricula, descricao, valor, eurocode, status,
              email_from, email_subject, email_subject_normalized,
              email_thread_id, email_message_id, email_received_at,
              portal_id, notas, email_body, images_checked_at, glasses_checked_at)
           VALUES ($1,$2,$3,$4,'pendente',$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW(),NOW())
           RETURNING id`,
          [svc.matricula, svc.descricao, svc.valor, svc.eurocode,
           from, subject, meta.normalizedSubject, meta.gmailThreadId, meta.messageId,
           date, portalId, wip, body || null]
        );
        await saveImagesOnce(insertedRows[0].id, svc.matricula);
        totalImported++; stats.inserted++;
        console.log(`✅ Importado: ${svc.matricula} | ${svc.descricao} | €${svc.valor}`);
      }

      await markMessageProcessed(client, messageKey, meta);
     } catch (emailErr) {
       stats.erros++;
       console.error('⚠️ Erro a processar email:', emailErr.message);
     }
    }

    // Só avançar a janela quando todas as mensagens foram tratadas. Em caso de
    // erro, a próxima execução repete o lote; as mensagens concluídas são
    // ignoradas pela tabela de deduplicação.
    if (stats.erros === 0 && nextCursor > cursor) await setCursor(client, nextCursor);

    console.log(`📊 Total: ${totalImported} | lidos:${emails.length} | ${JSON.stringify(stats)} | ${remaining} por processar`);
    return { processed: totalImported, emails: emails.length, remaining, stats };

  } finally {
    client.release();
  }
}

// Procura no Gmail o email cujo ASSUNTO contém esta matrícula (ex.: "BM-79-LI"
// → "FW: BM-79-LI | ...") e devolve os detalhes da tabela. Tenta do mais
// recente para o mais antigo até encontrar um com tabela.
function findServiceByMatricula(imap, matricula) {
  return new Promise((resolve) => {
    imap.search([['HEADER', 'SUBJECT', matricula]], (err, uids) => {
      if (err || !uids || !uids.length) return resolve(null);
      const ordered = uids.slice().sort((a, b) => b - a).slice(0, 5);
      let idx = 0;
      const tryNext = () => {
        if (idx >= ordered.length) return resolve(null);
        const uid = ordered[idx++];
        const chunks = [];
        const f = imap.fetch([uid], { bodies: '', markSeen: false });
        f.on('message', (msg) => { msg.on('body', (stream) => { stream.on('data', c => chunks.push(c)); }); });
        f.once('error', () => tryNext());
        f.once('end', async () => {
          try {
            const parsed = await simpleParser(Buffer.concat(chunks));
            const rows = consolidateQuoteRows([
              ...(parsed.html ? parseTableHtml(parsed.html) : []),
              ...parseQuoteText(parsed.text || '', matricula)
            ], matricula);
            if (rows.length) {
              const r = pickQuoteForPlate(rows, matricula) || consolidateQuoteRows(rows, matricula)[0];
              return resolve({
                matricula: (r.matricula && r.matricula.length >= 4) ? r.matricula : matricula,
                descricao: r.descricao, valor: r.valor, eurocode: r.eurocode,
                wip: extractWip(parsed.subject || ''),
                body: cleanEmailBody(parsed.text || '')
              });
            }
            tryNext();
          } catch { tryNext(); }
        });
      };
      tryNext();
    });
  });
}

// Preenche os detalhes (serviço/valor/eurocode) das entradas que estão sem
// eles — procurando cada uma pelo seu próprio assunto. Bounded por 'limit'.
async function runFillDetails(limit) {
  const client = await pool.connect();
  try {
    await ensureTable(client);
    const missingFilter = `matricula IS NOT NULL AND (
      NULLIF(TRIM(descricao), '') IS NULL
      OR valor IS NULL
      OR NULLIF(TRIM(eurocode), '') IS NULL
    )`;
    const missingSql = `SELECT COUNT(*)::int AS n FROM mycar_services WHERE ${missingFilter}`;
    const { rows } = await client.query(
      `SELECT id, matricula FROM mycar_services
       WHERE ${missingFilter}
       ORDER BY created_at DESC LIMIT $1`, [limit]);
    if (rows.length === 0) {
      const { rows: r0 } = await client.query(missingSql);
      return { filled: 0, remaining: r0[0].n };
    }

    const imap = new Imap({
      user: GMAIL_USER, password: GMAIL_PASSWORD, host: 'imap.gmail.com',
      port: 993, tls: true, tlsOptions: { rejectUnauthorized: false },
      connTimeout: 20000, authTimeout: 10000
    });

    let filled = 0;
    await new Promise((resolve, reject) => {
      imap.once('ready', () => {
        imap.openBox('INBOX', true, (err) => {
          if (err) { try { imap.end(); } catch (_) {} return reject(err); }
          (async () => {
            for (const row of rows) {
              try {
                const svc = await findServiceByMatricula(imap, row.matricula);
                if (svc && (svc.descricao || svc.valor != null || svc.eurocode)) {
                  const { rows: updated } = await client.query(
                    `UPDATE mycar_services
                       SET matricula  = COALESCE($1, matricula),
                           descricao  = COALESCE(NULLIF(descricao, ''), $2::text),
                           valor      = COALESCE(valor, $3::numeric),
                           eurocode   = COALESCE(NULLIF(eurocode, ''), $4::text),
                           notas      = COALESCE(notas, $5),
                           email_body = COALESCE(email_body, $6),
                           updated_at = NOW()
                     WHERE id = $7
                       AND (
                         (NULLIF(descricao, '') IS NULL AND $2::text IS NOT NULL)
                         OR (valor IS NULL AND $3::numeric IS NOT NULL)
                         OR (NULLIF(eurocode, '') IS NULL AND $4::text IS NOT NULL)
                       )
                     RETURNING id`,
                    [svc.matricula, svc.descricao, svc.valor, svc.eurocode, svc.wip, svc.body, row.id]
                  );
                  filled += updated.length;
                }
              } catch (e) { console.error('⚠️ fill entry falhou:', e.message); }
            }
            try { imap.end(); } catch (_) {}
            resolve();
          })();
        });
      });
      imap.once('error', reject);
      imap.connect();
    });

    const { rows: rN } = await client.query(missingSql);
    return { filled, remaining: rN[0].n };
  } finally {
    client.release();
  }
}

// Notas de Encomenda: não trazem matrícula no assunto, por isso não passam
// pelo cursor da caixa. Em cada execução procuramos as dos últimos dias pelo
// remetente; um email só fica processado quando todas as linhas têm serviço
// (até lá, volta a ser lido — pode chegar antes de o serviço existir).
const NOTAS_SWEEP_DAYS = 10;
const NOTAS_PER_RUN = 6;
const NOTAS_RETRY_MS = 6 * 60 * 60 * 1000;

// Pelo assunto, e não pelo remetente: chegam reencaminhadas por quem as
// recebeu (paredes@…), e a MyCar só aparece no cabeçalho citado.
function searchNotasEncomenda(imap, days) {
  return new Promise((resolve, reject) => {
    const since = new Date(); since.setDate(since.getDate() - days);
    // "NOTAS DE ENCOMENDA - dd/mm" ou, desde 26/11/2026, "Envio de NE´s".
    // O assunto exato confirma-se depois no cabeçalho (isNotaEncomendaEmail).
    // Desde 27/11/2026 também "NES DATA DE SERVIÇO dd/mm/aaaa" e "NE dd/mm":
    // o 'NE' apanha mais assuntos, mas só se descarregam os que o
    // isNotaEncomendaEmail confirma pelo cabeçalho.
    // (o Gmail procura palavras inteiras: "NE" não apanha "NES")
    // Desde 07/12/2026 também "Notas de Encomendas" (plural): o Gmail não
    // apanha "encomendas" a procurar "encomenda".
    imap.search([['SINCE', since], ['OR', ['OR', ['OR', ['SUBJECT', 'encomenda'], ['SUBJECT', 'encomendas']], ['SUBJECT', 'envio']], ['OR', ['SUBJECT', 'NE'], ['SUBJECT', 'NES']]]], (err, uids) => {
      if (err) { reject(err); return; }
      resolve((uids || []).sort((a, b) => b - a));
    });
  });
}

// Cabeçalho RFC 2047 ("=?utf-8?B?...?=" / "=?iso-8859-1?Q?...?="), como vem
// no assunto de um email com acentos.
function decodeMimeWords(value) {
  return String(value || '')
    .replace(/\?=\s+=\?/g, '?==?') // palavras seguidas: sem o espaço entre elas
    .replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (whole, charset, enc, text) => {
      try {
        const bytes = enc.toUpperCase() === 'B'
          ? Buffer.from(text, 'base64')
          : Buffer.from(text.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1');
        return /utf-?8/i.test(charset) ? bytes.toString('utf8') : bytes.toString('latin1');
      } catch (_e) {
        return whole;
      }
    });
}

function fetchFullMessage(imap, uid) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let attrs = {};
    const f = imap.fetch([uid], { bodies: '', markSeen: false });
    f.on('message', (msg) => {
      msg.on('body', (stream) => stream.on('data', c => chunks.push(c)));
      msg.once('attributes', a => { attrs = a || {}; });
    });
    f.once('error', reject);
    f.once('end', async () => {
      try {
        const parsed = await simpleParser(Buffer.concat(chunks));
        parsed._imapAttrs = attrs;
        parsed._imapUid = attrs?.uid ?? uid;
        resolve(parsed);
      } catch (e) { reject(e); }
    });
  });
}

async function pdfTextsOf(email) {
  const texts = [];
  for (const att of email.attachments || []) {
    const pdf = /pdf/i.test(String(att.contentType || '')) || /\.pdf$/i.test(String(att.filename || ''));
    if (!pdf || !Buffer.isBuffer(att.content)) { texts.push(''); continue; }
    try { texts.push((await pdfParse(att.content)).text || ''); }
    catch (e) { console.error(`⚠️ PDF ${att.filename} ilegível:`, e.message); texts.push(''); }
  }
  return texts;
}

async function runNotasEncomendaSweep(client, days = NOTAS_SWEEP_DAYS, limit = NOTAS_PER_RUN, force = false) {
  const stats = { emails: 0, linhas: 0, associadas: 0, criados: 0, semServico: 0, pdfs: 0, erros: 0 };
  const portalId = await getMycaPortalId(client);
  let imap;
  try {
    imap = await connectReadOnlyInbox();
    const uids = await searchNotasEncomenda(imap, days);
    let read = 0;
    for (const uid of uids) {
      if (read >= limit) break;
      try {
        // Cabeçalho primeiro: o processado e o assunto evitam descarregar os PDFs.
        const header = await new Promise((resolve, reject) => {
          const chunks = []; let attrs = {};
          const f = imap.fetch([uid], { bodies: 'HEADER.FIELDS (SUBJECT FROM MESSAGE-ID REFERENCES IN-REPLY-TO)', markSeen: false });
          f.on('message', (msg) => {
            msg.on('body', (stream) => stream.on('data', c => chunks.push(c)));
            msg.once('attributes', a => { attrs = a || {}; });
          });
          f.once('error', reject);
          f.once('end', () => {
            const h = Imap.parseHeader(Buffer.concat(chunks).toString('utf8'));
            resolve({ subject: (h.subject && h.subject[0]) || '', attrs });
          });
        });
        // O assunto codificado (=?utf-8?...) descodifica-se já aqui: antes ia
        // descarregar-se inteiro e gastava as leituras de cada execução.
        if (!isNotaEncomendaEmail({ subject: decodeMimeWords(header.subject) })) continue;
        const headerKey = `ne:${buildMessageKey(extractThreadMeta({}, header.attrs, uid))}`;
        if (await wasMessageProcessed(client, headerKey)) continue;
        // Uma nota com linhas ainda sem serviço volta a ser lida, mas no máximo
        // de 6 em 6 horas (descarregá-la com os PDFs leva vários segundos).
        const retryKey = `retry:${headerKey}`;
        if (!force && Date.now() - await getStateInt(client, retryKey) < NOTAS_RETRY_MS) continue;

        read++;
        const email = await fetchFullMessage(imap, uid);
        if (!isNotaEncomendaEmail(email, configuredSenders())) continue;
        const meta = extractThreadMeta(email, email._imapAttrs || {}, email._imapUid);
        const key = `ne:${buildMessageKey(meta)}`;
        if (key !== headerKey && await wasMessageProcessed(client, key)) continue;

        stats.emails++;
        // Os PDFs só se abrem quando o nome do ficheiro não diz a N.E., ou
        // quando o corpo não traz a tabela ("Envio de NE´s": tudo vem no PDF).
        const neNumbers = parseNotasEncomenda(email).map(r => r.ne);
        const byName = matchNotaPdfs(neNumbers, email.attachments || []);
        const needTexts = neNumbers.length === 0 || neNumbers.some(ne => !byName.has(ne));
        const result = await applyNotasEncomenda(client, email, {
          pdfTexts: needTexts ? await pdfTextsOf(email) : [],
          messageId: meta.messageId,
          portalId
        });
        await setState(client, retryKey, Date.now());
        stats.linhas += result.rows;
        stats.associadas += result.matched;
        stats.criados += result.created;
        stats.semServico += result.unmatched.length;
        stats.pdfs += result.documents;
        if (result.unmatched.length) {
          console.log(`🧾 N.E. sem serviço (${email.subject}):`, result.unmatched.map(r => `${r.matricula} ${r.ne}`).join(', '));
        }
        // Fora da janela normal já não há serviço a chegar: fica processado.
        const ageDays = (Date.now() - new Date(email.date || Date.now()).getTime()) / 86400000;
        if ((result.rows > 0 && result.unmatched.length === 0) || ageDays > NOTAS_SWEEP_DAYS) {
          await markMessageProcessed(client, key, meta);
        }
        if (result.rows === 0) console.log(`🧾 N.E. sem tabela legível: ${email.subject}`);
      } catch (e) {
        stats.erros++;
        console.error('⚠️ Nota de encomenda falhou:', e.message);
      }
    }
  } finally {
    try { imap?.end(); } catch (_) {}
  }
  return stats;
}

// Revê a conversa dos processos que já existiam: junta as imagens (que antes
// não guardávamos) e acrescenta os vidros que a cotação trazia mas ficaram de
// fora (antes, um pedido de vários vidros ficava num só serviço).
const IMAGE_BACKFILL_DAYS = 120;
async function runFillImages(limit) {
  const client = await pool.connect();
  try {
    await ensureTable(client);
    const candidateFilter = `matricula IS NOT NULL
      AND (images_checked_at IS NULL OR glasses_checked_at IS NULL)
      AND email_received_at >= NOW() - INTERVAL '${IMAGE_BACKFILL_DAYS} days'`;
    const remainingSql = `SELECT COUNT(*)::int AS n FROM mycar_services WHERE ${candidateFilter}`;
    const { rows } = await client.query(
      `SELECT id, matricula, email_received_at, images_checked_at, glasses_checked_at FROM mycar_services
        WHERE ${candidateFilter}
        ORDER BY email_received_at DESC LIMIT $1`, [limit]);
    if (rows.length === 0) return { checked: 0, images: 0, glasses: 0, remaining: 0 };

    let checked = 0, images = 0, glasses = 0;
    const imap = await connectReadOnlyInbox();
    try {
      for (const service of rows) {
        try {
          const target = String(service.matricula).toUpperCase().replace(/[^A-Z0-9]/g, '');
          const emails = await fetchMessagesForPendingService(imap, service);
          const messages = [];
          for (const email of emails) {
            const subjectMatches = String(email.subject || '')
              .toUpperCase().replace(/[^A-Z0-9]/g, '').includes(target);
            if (!subjectMatches) continue;
            const meta = extractThreadMeta(email, email._imapAttrs || {}, email._imapUid);
            if (!service.images_checked_at) images += await saveServiceImages(client, service.id, email, meta);
            const rowsInEmail = [
              ...(email.html ? parseTableHtml(email.html) : []),
              ...parseQuoteText(emailText(email), service.matricula)
            ];
            messages.push({ date: email.date, meta, tableRows: consolidateQuoteRows(rowsInEmail, service.matricula) });
          }
          if (!service.glasses_checked_at) {
            const quoteMessage = selectLatestQuoteMessage(messages, service.matricula);
            if (quoteMessage) {
              const quoteDate = new Date(quoteMessage.date);
              const stamp = (Number.isFinite(quoteDate.getTime()) ? quoteDate : new Date()).toLocaleString('pt-PT');
              glasses += (await applyQuoteGlasses(client, service, quoteMessage.tableRows,
                `[${stamp}] Vidro acrescentado a partir da cotação (revisão)`)).created;
            }
          }
          await client.query(
            `UPDATE mycar_services SET images_checked_at = NOW(), glasses_checked_at = NOW() WHERE id = $1`,
            [service.id]);
          checked++;
        } catch (e) { console.error(`⚠️ Revisão ${service.matricula} falhou:`, e.message); }
      }
    } finally {
      try { imap.end(); } catch (_) {}
    }

    const { rows: rN } = await client.query(remainingSql);
    return { checked, images, glasses, remaining: rN[0].n };
  } finally {
    client.release();
  }
}

exports.handler = async (event) => {
  const method = event?.httpMethod;
  console.log('🔔 Invocado | httpMethod:', method ?? 'NONE', '| next_run:', event?.next_run ?? 'NONE');

  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Content-Type': 'application/json'
  };

  if (method === 'OPTIONS') return { statusCode: 200, headers, body: '' };

  // POST via UI — requer autenticação JWT
  let bodyObj = {};
  if (method === 'POST') {
    try {
      const authHeader = event.headers.authorization || event.headers.Authorization || '';
      if (!authHeader.startsWith('Bearer ')) throw new Error('Não autenticado');
      jwt.verify(authHeader.substring(7), JWT_SECRET);
    } catch {
      return { statusCode: 401, headers, body: JSON.stringify({ success: false, error: 'Não autenticado' }) };
    }
    try { bodyObj = JSON.parse(event.body || '{}'); } catch { bodyObj = {}; }
  }

  // Recuperar detalhes: preenche as entradas sem detalhes, uma a uma, pelo assunto
  if (bodyObj.action === 'fill_details') {
    try {
      const result = await runFillDetails(parseInt(bodyObj.limit) || 6);
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, ...result }) };
    } catch (error) {
      console.error('❌ fill_details:', error.message);
      return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: error.message }) };
    }
  }

  // Recuperar Notas de Encomenda antigas (as que chegaram antes desta leitura)
  if (bodyObj.action === 'fill_notas') {
    const client = await pool.connect();
    try {
      await ensureTable(client);
      const result = await runNotasEncomendaSweep(client,
        Math.min(parseInt(bodyObj.days) || 120, 365), parseInt(bodyObj.limit) || 4, Boolean(bodyObj.force));
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, ...result }) };
    } catch (error) {
      console.error('❌ fill_notas:', error.message);
      return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: error.message }) };
    } finally {
      client.release();
    }
  }

  // Recuperar imagens: os processos antigos, poucos de cada vez
  if (bodyObj.action === 'fill_images') {
    try {
      const result = await runFillImages(parseInt(bodyObj.limit) || 4);
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, ...result }) };
    } catch (error) {
      console.error('❌ fill_images:', error.message);
      return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: error.message }) };
    }
  }

  // Recuperação (antigo): repõe o cursor a 0
  if (bodyObj.action === 'reset_seen' || bodyObj.action === 'reset_cursor') {
    const client = await pool.connect();
    try {
      await ensureTable(client);
      await setCursor(client, 0);
      return { statusCode: 200, headers, body: JSON.stringify({ success: true, reset: 1 }) };
    } catch (error) {
      console.error('❌ reset_cursor:', error.message);
      return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: error.message }) };
    } finally {
      client.release();
    }
  }

  // Qualquer outra invocação (scheduled, GET, HEAD, etc.) — corre o poller
  try {
    const result = await runPoller();
    return { statusCode: 200, headers, body: JSON.stringify({ success: true, ...result }) };
  } catch (error) {
    console.error('❌ Erro mycar-gmail-poller:', error.message);
    return { statusCode: 500, headers, body: JSON.stringify({ success: false, error: error.message }) };
  }
};

// Exportado para o cron (mycar-poller-cron) reutilizar a MESMA lógica eficiente
module.exports.runPoller = runPoller;
