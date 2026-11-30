// netlify/functions/portals.js
const { Pool } = require('pg');
const jwt = require('jsonwebtoken');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const JWT_SECRET = process.env.JWT_SECRET || 'expressglass-secret-key-change-in-production';
const { ensureSchema, parseReportEmails } = require('../lib/lunch-breaks');

// Emails que recebem o relatório semanal. Só mexe quando o pedido os traz.
async function saveReportEmails(portalId, value) {
  if (value === undefined) return { ok: true };
  const { emails, invalid } = parseReportEmails(value);
  if (invalid.length) return { ok: false, error: `Email inválido: ${invalid.join(', ')}` };
  await ensureSchema(pool);
  await pool.query('UPDATE portals SET report_emails = $1 WHERE id = $2', [emails, portalId]);
  return { ok: true, emails };
}

// Verificar se o utilizador é admin
function verifyAdmin(event) {
  const authHeader = event.headers.authorization || event.headers.Authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new Error('Não autenticado');
  }

  const token = authHeader.substring(7);
  const decoded = jwt.verify(token, JWT_SECRET);

  if (decoded.role !== 'admin') {
    throw new Error('Acesso negado: apenas administradores');
  }

  return decoded;
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Content-Type': 'application/json'
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 200, headers, body: '' };
  }

  try {
    // Verificar autenticação de admin
    verifyAdmin(event);

    // ---------- GET - Listar todos os portais ----------
    if (event.httpMethod === 'GET') {
      // Ensure vehicle_plate column exists
      await pool.query(`ALTER TABLE portals ADD COLUMN IF NOT EXISTS vehicle_plate VARCHAR(20)`);
      await ensureSchema(pool);
      const query = `
        SELECT id, name, departure_address, localities, nmdos_code, portal_type,
               powering_loja_id, powering_eg_loja_id, vehicle_plate,
               COALESCE(report_emails, '{}') AS report_emails,
               last_import_at, created_at, updated_at,
               (SELECT COUNT(*) FROM users WHERE portal_id = portals.id) as user_count,
               (SELECT COUNT(*) FROM appointments
                WHERE portal_id = portals.id
                  AND (date IS NULL OR date >= CURRENT_DATE)) as service_count
        FROM portals
        ORDER BY name ASC
      `;

      const { rows } = await pool.query(query);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, data: rows })
      };
    }

    // ---------- POST - Criar novo portal ----------
    if (event.httpMethod === 'POST') {
      const data = JSON.parse(event.body || '{}');

      if (!data.name || !data.departure_address) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({
            success: false,
            error: 'Nome e morada de partida são obrigatórios'
          })
        };
      }

      // Validar localities (deve ser um objeto JSON)
      let localities = data.localities || {};
      if (typeof localities === 'string') {
        try {
          localities = JSON.parse(localities);
        } catch (e) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({
              success: false,
              error: 'Formato de localidades inválido'
            })
          };
        }
      }

      // Normalizar powering_loja_id (aceita string ou número, guarda integer ou null)
      const poweringId = data.powering_loja_id !== undefined && data.powering_loja_id !== null && data.powering_loja_id !== ''
        ? parseInt(data.powering_loja_id)
        : null;

      const query = `
        INSERT INTO portals (
          name, departure_address, localities, nmdos_code, portal_type,
          powering_loja_id, powering_eg_loja_id, vehicle_plate,
          created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *
      `;

      const vp = (data.vehicle_plate || '').trim().toUpperCase().replace(/\s/g, '') || null;
      const values = [
        data.name.trim(),
        data.departure_address.trim(),
        JSON.stringify(localities),
        data.nmdos_code || null,
        data.portal_type || 'sm',
        poweringId,
        poweringId,
        vp,
        new Date().toISOString(),
        new Date().toISOString()
      ];

      if (data.report_emails !== undefined && parseReportEmails(data.report_emails).invalid.length) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({ success: false, error: `Email inválido: ${parseReportEmails(data.report_emails).invalid.join(', ')}` })
        };
      }

      const { rows } = await pool.query(query, values);
      const saved = await saveReportEmails(rows[0].id, data.report_emails);
      if (saved.emails) rows[0].report_emails = saved.emails;

      console.log(`✅ Portal criado: ${data.name} (powering_loja_id=${poweringId})`);

      return {
        statusCode: 201,
        headers,
        body: JSON.stringify({ success: true, data: rows[0] })
      };
    }

    // ---------- PUT - Atualizar portal ----------
    if (event.httpMethod === 'PUT') {
      await pool.query(`ALTER TABLE portals ADD COLUMN IF NOT EXISTS vehicle_plate VARCHAR(20)`);
      const data = JSON.parse(event.body || '{}');
      // ID from body (reliable) or fallback to last path segment
      const pathId = (event.path || '').split('/').filter(Boolean).pop();
      const id = (data.id && parseInt(data.id)) || pathId;

      // Validar localities
      let localities = data.localities;
      if (typeof localities === 'string') {
        try {
          localities = JSON.parse(localities);
        } catch (e) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({
              success: false,
              error: 'Formato de localidades inválido'
            })
          };
        }
      }

      // Normalizar powering_loja_id
      const poweringId = data.powering_loja_id !== undefined && data.powering_loja_id !== null && data.powering_loja_id !== ''
        ? parseInt(data.powering_loja_id)
        : null;

      const query = `
        UPDATE portals
        SET name = $1,
            departure_address = $2,
            localities = $3,
            nmdos_code = $4,
            portal_type = $5,
            powering_loja_id = $6,
            powering_eg_loja_id = $7,
            vehicle_plate = $8,
            updated_at = $9
        WHERE id = $10
        RETURNING *
      `;

      if (data.report_emails !== undefined) {
        const invalid = parseReportEmails(data.report_emails).invalid;
        if (invalid.length) {
          return {
            statusCode: 400,
            headers,
            body: JSON.stringify({ success: false, error: `Email inválido: ${invalid.join(', ')}` })
          };
        }
      }

      const vp = (data.vehicle_plate || '').trim().toUpperCase().replace(/\s/g, '') || null;
      const values = [
        data.name?.trim(),
        data.departure_address?.trim(),
        JSON.stringify(localities),
        data.nmdos_code || null,
        data.portal_type || 'sm',
        poweringId,
        poweringId,
        vp,
        new Date().toISOString(),
        id
      ];

      const { rows } = await pool.query(query, values);

      if (rows.length === 0) {
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({
            success: false,
            error: 'Portal não encontrado'
          })
        };
      }

      const saved = await saveReportEmails(rows[0].id, data.report_emails);
      if (saved.emails) rows[0].report_emails = saved.emails;

      console.log(`✅ Portal atualizado: ${data.name} (powering_loja_id=${poweringId})`);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, data: rows[0] })
      };
    }

    // ---------- DELETE - Eliminar portal ----------
    if (event.httpMethod === 'DELETE') {
      const id = (event.path || '').split('/').pop();

      // Verificar se há utilizadores associados
      const checkUsers = await pool.query(
        'SELECT COUNT(*) as count FROM users WHERE portal_id = $1',
        [id]
      );

      if (parseInt(checkUsers.rows[0].count) > 0) {
        return {
          statusCode: 400,
          headers,
          body: JSON.stringify({
            success: false,
            error: 'Não é possível eliminar portal com utilizadores associados'
          })
        };
      }

      const { rows } = await pool.query(
        'DELETE FROM portals WHERE id = $1 RETURNING *',
        [id]
      );

      if (rows.length === 0) {
        return {
          statusCode: 404,
          headers,
          body: JSON.stringify({
            success: false,
            error: 'Portal não encontrado'
          })
        };
      }

      console.log(`✅ Portal eliminado: ${rows[0].name}`);

      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ success: true, data: rows[0] })
      };
    }

    return {
      statusCode: 405,
      headers,
      body: JSON.stringify({
        success: false,
        error: `Método ${event.httpMethod} não permitido`
      })
    };

  } catch (error) {
    console.error('❌ Erro na gestão de portais:', error);

    if (error.message.includes('Não autenticado') || error.message.includes('Acesso negado')) {
      return {
        statusCode: 403,
        headers,
        body: JSON.stringify({ success: false, error: error.message })
      };
    }

    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        success: false,
        error: 'Erro interno do servidor'
      })
    };
  }
};
