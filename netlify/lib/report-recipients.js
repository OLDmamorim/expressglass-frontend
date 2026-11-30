'use strict';

// Responsáveis do relatório semanal a partir dos gestores de zona do
// PoweringEG (GET /api/external/gestores-lojas). Cada portal está ligado a uma
// loja do PoweringEG por powering_loja_id; os emails dos gestores dessa loja
// juntam-se aos que o portal já tem (nunca se apaga nenhum).

const { parseReportEmails } = require('./lunch-breaks');

function planGestoresImport(portals, lojasPowering) {
  const porLoja = new Map((lojasPowering || []).map((l) => [Number(l.lojaId), l]));
  return (portals || []).map((p) => {
    const atuais = parseReportEmails(p.report_emails || []).emails;
    const loja = p.powering_loja_id != null ? porLoja.get(Number(p.powering_loja_id)) : null;
    const gestores = (loja?.gestores || [])
      .map((g) => ({ nome: g.nome || g.email, email: String(g.email || '').trim().toLowerCase() }))
      .filter((g) => parseReportEmails([g.email]).emails.length === 1);
    const novos = gestores.map((g) => g.email).filter((e) => !atuais.includes(e));
    let motivo = null;
    if (p.powering_loja_id == null) motivo = 'Portal sem loja PoweringEG associada';
    else if (!loja) motivo = 'Loja não encontrada no PoweringEG';
    else if (!gestores.length) motivo = 'Loja sem gestor de zona no PoweringEG';
    return {
      portal_id: p.id,
      portal: p.name,
      loja: loja?.nome || null,
      origem: loja?.origem || null,
      gestores,
      atuais,
      propostos: [...atuais, ...novos],
      alterado: novos.length > 0,
      motivo,
    };
  });
}

module.exports = { planGestoresImport };
