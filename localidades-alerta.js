// localidades-alerta.js
// Popup pedagógico depois de gravar um agendamento com data:
//  1) a localidade já tem serviços na véspera ou no dia seguinte (duas
//     deslocações à mesma terra);
//  2) o dia fica com mais de duas localidades diferentes.
// Não bloqueia nada: o agendamento já está gravado quando o popup aparece.
(function (root, factory) {
  'use strict';
  const api = factory(root || {});
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root && root.document) {
    root.localidadesAlerta = api;
    root.avisarLocalidades = api.avisar;
  }
})(typeof window !== 'undefined' ? window : globalThis, function (root) {
  'use strict';

  const MAX_LOCALIDADES = 2;
  const IGNORAR = new Set(['', 'outra']);

  // "Guimarães", "guimaraes " e "GUIMARÃES" são a mesma terra
  function norm(loc) {
    return String(loc || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function diaDe(a) { return String((a && a.date) || '').slice(0, 10); }

  function somaDias(iso, n) {
    const d = new Date(iso + 'T12:00:00');
    d.setDate(d.getDate() + n);
    const p = x => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  // A véspera é o dia anterior. À segunda-feira é o último dia de trabalho:
  // o sábado, se teve serviços, ou então a sexta.
  function vesperaDe(iso, lista) {
    if (new Date(iso + 'T12:00:00').getDay() !== 1) return somaDias(iso, -1);
    const sabado = somaDias(iso, -2);
    return lista.some(a => diaDe(a) === sabado) ? sabado : somaDias(iso, -3);
  }

  // O mesmo para a frente: à sexta é o sábado, se tem serviços, ou a segunda;
  // ao sábado é a segunda.
  function seguinteDe(iso, lista) {
    const dow = new Date(iso + 'T12:00:00').getDay();
    if (dow === 6) return somaDias(iso, 2);
    if (dow !== 5) return somaDias(iso, 1);
    const sabado = somaDias(iso, 1);
    return lista.some(a => diaDe(a) === sabado) ? sabado : somaDias(iso, 3);
  }

  // Devolve null se não há nada a avisar.
  function analisar(appt, lista) {
    const dia = diaDe(appt);
    const loc = norm(appt && appt.locality);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || IGNORAR.has(loc)) return null;
    const todos = Array.isArray(lista) ? lista : [];

    // Serviços na mesma localidade nesse outro dia (sem contar o próprio)
    const repetida = outroDia => {
      const la = todos.filter(a =>
        diaDe(a) === outroDia && norm(a.locality) === loc && String(a.id) !== String(appt.id));
      return la.length
        ? { dia: outroDia, matriculas: la.map(a => String(a.plate || '').trim()).filter(Boolean) }
        : null;
    };
    const vespera = repetida(vesperaDe(dia, todos));
    const seguinte = repetida(seguinteDe(dia, todos));

    const nomes = new Map();
    for (const a of [...todos.filter(x => diaDe(x) === dia), appt]) {
      const k = norm(a.locality);
      if (!IGNORAR.has(k) && !nomes.has(k)) nomes.set(k, String(a.locality).trim());
    }
    const localidades = [...nomes.values()];
    const demasiadas = localidades.length > MAX_LOCALIDADES;

    if (!vespera && !seguinte && !demasiadas) return null;
    return {
      dia,
      localidade: String(appt.locality).trim(),
      vespera,
      seguinte,
      localidades: demasiadas ? localidades : null
    };
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g,
      c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function dataCurta(iso) {
    const dias = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
    const [, m, d] = iso.split('-');
    return dias[new Date(iso + 'T12:00:00').getDay()] + ', ' + d + '/' + m;
  }

  function conteudo(r) {
    const caixa = (titulo, texto) =>
      `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:12px;padding:12px 14px;margin-bottom:10px;">
        <div style="font-weight:800;font-size:14px;color:#92400e;margin-bottom:4px;">${titulo}</div>
        <div style="font-size:13px;color:#475569;line-height:1.45;">${texto}</div>
      </div>`;
    let html = '';
    const repetidas = [['Na véspera', r.vespera], ['No dia de trabalho seguinte', r.seguinte]].filter(x => x[1]);
    if (repetidas.length) {
      html += caixa(`📍 ${esc(r.localidade)} em ${repetidas.length + 1} dias seguidos`,
        repetidas.map(([quando, x]) =>
          `${quando} (${dataCurta(x.dia)}) já há serviço em <strong>${esc(r.localidade)}</strong>` +
          `${x.matriculas.length ? ': ' + x.matriculas.map(esc).join(', ') : ''}.`).join('<br>') +
        '<br>Juntar tudo no mesmo dia poupa deslocações.');
    }
    if (r.localidades) {
      html += caixa(`🗺️ ${r.localidades.length} localidades no mesmo dia`,
        `${dataCurta(r.dia)}: <strong>${r.localidades.map(esc).join(' · ')}</strong>. ` +
        `O ideal é não passar de ${MAX_LOCALIDADES} por dia.`);
    }
    return html;
  }

  function mostrar(r) {
    const doc = root.document;
    doc.getElementById('localidadesAlerta')?.remove();
    const el = doc.createElement('div');
    el.id = 'localidadesAlerta';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'true');
    el.setAttribute('aria-labelledby', 'localidadesAlertaTitulo');
    el.style.cssText = 'position:fixed;inset:0;background:rgba(15,23,42,.55);z-index:100000;display:flex;align-items:center;justify-content:center;padding:16px;';
    el.innerHTML = `
      <div style="background:#fff;border-radius:18px;padding:22px;max-width:440px;width:100%;max-height:90vh;overflow-y:auto;box-shadow:0 20px 60px rgba(0,0,0,.3);box-sizing:border-box;">
        <div style="text-align:center;font-size:34px;line-height:1;margin-bottom:8px;">🚐</div>
        <div id="localidadesAlertaTitulo" style="text-align:center;font-weight:800;font-size:18px;color:#1e293b;margin-bottom:14px;">Atenção à rota</div>
        ${conteudo(r)}
        <div style="font-size:13px;color:#334155;line-height:1.5;margin:14px 2px 6px;">
          <strong>A eficácia das rotas garante a eficácia da equipa.</strong>
          Evite sempre a diversidade de localidades no mesmo dia: menos quilómetros, mais tempo para serviços.
        </div>
        <div style="font-size:12px;color:#64748b;margin:0 2px 16px;">O agendamento ficou gravado. Se puder, mude-o para um dia em que a equipa já vá a essa zona.</div>
        <button type="button" data-fechar style="width:100%;background:#1e3a8a;color:#fff;border:none;border-radius:10px;padding:12px;font-weight:800;font-size:15px;cursor:pointer;">Percebi</button>
      </div>`;
    const fechar = () => { doc.removeEventListener('keydown', tecla); el.remove(); };
    const tecla = e => { if (e.key === 'Escape') fechar(); };
    el.querySelector('[data-fechar]').onclick = fechar;
    doc.addEventListener('keydown', tecla);
    doc.body.appendChild(el);
    el.querySelector('[data-fechar]').focus();
  }

  // Nunca pode estragar uma gravação que correu bem: qualquer erro fica aqui.
  function avisar(appt, lista) {
    try {
      // Loja não se desloca; a Recalibra faz a volta às lojas, combinada
      const tipo = root.portalConfig?.portalType;
      if (tipo === 'loja' || tipo === 'recalibra') return;
      if (root.podeMostrarPopups && !root.podeMostrarPopups()) return;
      // Corrigir um serviço de um dia que já passou não muda rota nenhuma
      const h = new Date();
      const hoje = h.getFullYear() + '-' + String(h.getMonth() + 1).padStart(2, '0') + '-' + String(h.getDate()).padStart(2, '0');
      if (diaDe(appt) < hoje) return;
      const r = analisar(appt, lista);
      if (r) mostrar(r);
    } catch (e) {
      console.warn('[localidades-alerta]', e.message);
    }
  }

  return { analisar, avisar, conteudo, norm, vesperaDe, seguinteDe };
});
