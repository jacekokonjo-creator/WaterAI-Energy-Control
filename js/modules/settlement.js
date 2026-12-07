// WaterAI Energy Control
// Settlement Module v1.0.0 — ekran „Rozliczenie” obiektu (jeden ekran zamiast
// ścieżki Okres bazowy → Analiza → Raport).
//
// Raz na obiekt: metoda (TYM / IPMVP B / IPMVP C), okres referencyjny, Ti, udział
// WaterAI, przełączniki (regresja techniczna, obłożenie, intensywność). Temperatury
// dobowe pobierają się same dla lokalizacji obiektu (ERA5 przez Open-Meteo); dane
// IMGW można wkleić. Model liczy się z faktur referencyjnych (moduł Pomiary) i po
// kliknięciu „Zamroź model” nie zmienia się już przy kolejnych fakturach.
// Co miesiąc nic tu nie trzeba robić: każda nowa faktura w Pomiarach pojawia się
// w tabeli rozliczenia z policzonym Qbez, ΔQ, %, zł i zaliczką.
//
// Dane: pole `settlement` w rekordzie obiektu (ObjectsModule.update → Supabase).
// Silnik: js/modules/settlement-engine.js (testy: test/t_settlement.js).

(function () {
  'use strict';
  const E = window.SettlementEngine;

  const METHODS = {
    IPMVP_C: { label: 'IPMVP opcja C', sub: 'cały budynek, licznik główny / faktury', sources: ['INVOICE', 'METER', 'CLIENT'] },
    IPMVP_B: { label: 'IPMVP opcja B', sub: 'licznik WaterAI / podlicznik', sources: ['REMOTE', 'METER'] },
    TYM:     { label: 'Korekta TYM', sub: 'proporcja stopniodni (dotychczasowa metoda)', sources: ['INVOICE', 'METER', 'CLIENT'] }
  };
  const SOURCES = { INVOICE: 'Faktura', METER: 'Licznik', REMOTE: 'Zdalny odczyt', CLIENT: 'Odczyt klienta' };
  const EXTRA = [
    { key: 'occupancy', label: 'Obłożenie', short: 'Obł. [%]', unit: '%', scale: 0.01 },
    { key: 'intensity', label: 'Intensywność', short: 'Intens.', unit: '', scale: 1 }
  ];

  let S = { objectId: null, busy: false, msg: '', imgwOpen: false };

  // ── narzędzia ─────────────────────────────────────────────────────────────
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (v, d) => (v == null || !isFinite(v)) ? '—' : Number(v).toLocaleString('pl-PL', { minimumFractionDigits: d || 0, maximumFractionDigits: d || 0 });
  const pct = (v, d) => (v == null || !isFinite(v)) ? '—' : fmt(v * 100, d == null ? 1 : d) + ' %';
  const dPL = iso => iso ? String(iso).slice(8, 10) + '.' + String(iso).slice(5, 7) + '.' + String(iso).slice(0, 4) : '—';
  const addDays = (iso, k) => { const t = new Date(iso + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + k); return t.toISOString().slice(0, 10); };
  const today = () => new Date().toISOString().slice(0, 10);
  const role = () => (typeof currentRole !== 'undefined' ? currentRole : 'admin');
  const canEdit = () => ['admin', 'energyAnalyst', 'backOffice'].indexOf(role()) >= 0;
  const canFreeze = () => ['admin', 'energyAnalyst'].indexOf(role()) >= 0;

  function obj() { return S.objectId && window.ObjectsModule ? ObjectsModule.find(S.objectId) : null; }

  function defaults(o) {
    const start = o.commissioningDate || o.installationDate || '';
    const refTo = start ? addDays(start, -1) : '';
    const refFrom = refTo ? addDays(refTo, -364) : '';
    return {
      method: 'IPMVP_C', refFrom, refTo, reportFrom: start || '',
      ti: 20, tiAuto: true, share: Number(o.escoShare || 50),
      sources: METHODS.IPMVP_C.sources.slice(),
      flags: { regression: false, occupancy: false, intensity: false },
      extra: {}, location: null, temps: {}, tempsSource: '', tempsUpdated: '', frozen: null
    };
  }
  function cfg() {
    const o = obj(); if (!o) return null;
    const c = Object.assign(defaults(o), o.settlement || {});
    c.flags = Object.assign({ regression: false, occupancy: false, intensity: false }, c.flags || {});
    c.extra = c.extra || {}; c.temps = c.temps || {};
    return c;
  }
  function save(patch) {
    const o = obj(); if (!o) return;
    const next = Object.assign({}, cfg(), patch);
    ObjectsModule.update(o.id, { settlement: next });
  }

  // ── dane: faktury / odczyty zużycia ──────────────────────────────────────
  function readings(c, o) {
    if (!window.ReadingsModule) return { rows: [], skipped: [], dupes: 0 };
    const unitOut = o.energyUnit || 'GJ';
    const skipped = [], seen = {}; let dupes = 0;
    const rows = ReadingsModule.findByObject(o.id)
      .filter(r => r.valueType === 'CONSUMPTION' && r.periodFrom && r.periodTo)
      .filter(r => (c.sources || []).indexOf(r.dataSource || 'INVOICE') >= 0)
      .filter(r => {   // ten sam okres i ta sama wartość wpisane kilka razy liczymy raz
        const k = [String(r.periodFrom).slice(0, 10), String(r.periodTo).slice(0, 10), Number(r.value), r.unit].join('|');
        if (seen[k]) { dupes++; return false; } seen[k] = true; return true;
      })
      .map(r => {
        const q = E.convert(Number(r.value || 0), r.unit || unitOut, unitOut);
        if (q == null) { skipped.push(r); return null; }
        const factor = Number(r.value) ? q / Number(r.value) : 1;   // jedn. odczytu → jedn. obiektu
        // cena zmienna z faktury; gdy jej brak — cena energii z karty obiektu (w jednostce obiektu)
        const price = r.unitCost != null ? Number(r.unitCost) / factor : (Number(o.energyPrice) > 0 ? Number(o.energyPrice) : null);
        return { id: r.id, from: String(r.periodFrom).slice(0, 10), to: String(r.periodTo).slice(0, 10), q, price,
                 invoice: r.invoiceNumber || '', source: r.dataSource || 'INVOICE', currency: r.currency || o.currency || 'PLN' };
      })
      .filter(Boolean)
      .sort((a, b) => a.from.localeCompare(b.from));
    return { rows, skipped, dupes, unit: unitOut };
  }

  function extraKeys(c) { return EXTRA.filter(x => c.flags[x.key]); }
  function withWeather(rows, c, ti) {
    const keys = extraKeys(c);
    return rows.map(r => {
      const dd = E.degreeDays(c.temps, r.from, r.to, ti);
      const ex = c.extra[r.id] || {};
      const extra = keys.map(k => (ex[k.key] === undefined || ex[k.key] === '' || ex[k.key] === null) ? null : Number(ex[k.key]) * k.scale);
      return Object.assign({}, r, { n: E.daysBetween(r.from, r.to), sd: dd.sd, missing: dd.missing.length, extra });
    });
  }

  function compute() {
    const o = obj(), c = cfg();
    const data = readings(c, o);
    const refRows = data.rows.filter(r => c.refFrom && c.refTo && r.from >= c.refFrom && r.to <= c.refTo);
    const repStart = c.reportFrom || (c.refTo ? addDays(c.refTo, 1) : '');
    const repRows = data.rows.filter(r => repStart && r.from >= repStart);
    const k = extraKeys(c).length;
    const isTym = c.method === 'TYM';

    let ti = Number(c.ti) || 20, tiTable = null;
    if (c.frozen) ti = c.frozen.ti;
    else if (c.tiAuto && !isTym && refRows.length) {
      const ch = E.chooseTi(t => withWeather(refRows, c, t), k);
      ti = ch.ti; tiTable = ch.table;
    }
    const ref = withWeather(refRows, c, ti);
    const rep = withWeather(repRows, c, ti);
    const refMissing = ref.reduce((s, r) => s + r.missing, 0);
    const repMissing = rep.reduce((s, r) => s + r.missing, 0);

    let model;
    if (c.frozen) model = Object.assign({ ok: true, fitted: null }, c.frozen);
    else model = isTym ? E.fitRatio(ref) : E.fitModel(ref, k);
    const q = E.quality(model);
    const fittedRef = model.ok ? ref.map(r => { const qm = E.baseline(model, c.method, r); return Object.assign({}, r, { qm, diff: qm != null ? r.q - qm : null }); }) : ref;
    const result = model.ok ? E.settle(model, c.method, rep, Number(c.share) / 100) : null;
    return { o, c, data, ref: fittedRef, rep, model, quality: q, ti, tiTable, refMissing, repMissing, result, repStart, isTym, k };
  }

  // ── temperatury: Open-Meteo (ERA5) i import IMGW ─────────────────────────
  async function geocode(o) {
    const name = (o.city || '').trim();
    if (!name) throw new Error('Obiekt nie ma wpisanego miasta — uzupełnij adres obiektu.');
    const u = 'https://geocoding-api.open-meteo.com/v1/search?count=1&language=pl&format=json&name=' + encodeURIComponent(name) +
      (o.country ? '&countryCode=' + encodeURIComponent(o.country === 'AT' ? 'AT' : o.country) : '');
    const j = await (await fetch(u)).json();
    const g = j && j.results && j.results[0];
    if (!g) throw new Error('Nie znaleziono lokalizacji „' + name + '”.');
    return { lat: Number(g.latitude.toFixed(3)), lon: Number(g.longitude.toFixed(3)), label: g.name + (g.admin1 ? ', ' + g.admin1 : '') };
  }
  function neededRange(c) {
    const o = obj(); const data = readings(c, o);
    const dates = data.rows.reduce((a, r) => a.concat([r.from, r.to]), []).concat([c.refFrom, c.refTo].filter(Boolean)).sort();
    if (!dates.length) return null;
    let to = dates[dates.length - 1]; if (to > today()) to = today();
    return { from: dates[0], to };
  }
  async function fetchTemps(force) {
    const o = obj(); let c = cfg(); if (!o || S.busy) return;
    const rng = neededRange(c); if (!rng) return;
    S.busy = true; S.msg = 'Pobieram temperatury dobowe…'; render();
    try {
      let loc = c.location;
      if (!loc) { loc = await geocode(o); save({ location: loc }); c = cfg(); }
      const temps = Object.assign({}, c.temps);
      const archEnd = addDays(today(), -6);
      const jobs = [];
      if (rng.from <= archEnd) {
        jobs.push('https://archive-api.open-meteo.com/v1/archive?latitude=' + loc.lat + '&longitude=' + loc.lon +
          '&start_date=' + rng.from + '&end_date=' + (rng.to < archEnd ? rng.to : archEnd) + '&daily=temperature_2m_mean&timezone=auto');
      }
      if (rng.to > archEnd) {
        jobs.push('https://api.open-meteo.com/v1/forecast?latitude=' + loc.lat + '&longitude=' + loc.lon +
          '&daily=temperature_2m_mean&past_days=14&forecast_days=1&timezone=auto');
      }
      let added = 0;
      for (const u of jobs) {
        const j = await (await fetch(u)).json();
        if (j.error) throw new Error(j.reason || 'błąd serwisu pogodowego');
        (j.daily.time || []).forEach((d, i) => {
          const v = j.daily.temperature_2m_mean[i];
          if (v == null || d > today()) return;
          if ((c.tempsImgw || {})[d]) return;               // IMGW ma pierwszeństwo
          if (force || temps[d] === undefined) { temps[d] = Math.round(v * 10) / 10; added++; }
        });
      }
      save({ temps, tempsSource: c.tempsImgw && Object.keys(c.tempsImgw).length ? 'ERA5 (Open-Meteo) + IMGW' : 'ERA5 (Open-Meteo)', tempsUpdated: today() });
      S.msg = 'Temperatury dobowe: ' + added + ' dób (' + loc.label + ').';
    } catch (e) {
      S.msg = '⚠️ ' + (e && e.message ? e.message : 'Nie udało się pobrać temperatur.');
    }
    S.busy = false; render();
  }
  function importImgw(text) {
    const c = cfg(); const temps = Object.assign({}, c.temps), imgw = Object.assign({}, c.tempsImgw || {});
    let n = 0;
    String(text || '').split(/\r?\n/).forEach(line => {
      let m = line.match(/(\d{4})-(\d{2})-(\d{2})\D+(-?\d+(?:[.,]\d+)?)/);
      let iso = null, v = null;
      if (m) { iso = m[1] + '-' + m[2] + '-' + m[3]; v = m[4]; }
      else if ((m = line.match(/(\d{2})\.(\d{2})\.(\d{4})\D+(-?\d+(?:[.,]\d+)?)/))) { iso = m[3] + '-' + m[2] + '-' + m[1]; v = m[4]; }
      if (!iso) return;
      const t = Number(String(v).replace(',', '.'));
      if (!isFinite(t)) return;
      temps[iso] = t; imgw[iso] = true; n++;
    });
    save({ temps, tempsImgw: imgw, tempsSource: 'IMGW' + (Object.keys(temps).length > n ? ' + ERA5 (Open-Meteo)' : ''), tempsUpdated: today() });
    S.msg = 'Wczytano ' + n + ' dób z IMGW.'; S.imgwOpen = false; render();
  }

  // ── akcje ────────────────────────────────────────────────────────────────
  const A = {
    set(field, value) {
      const patch = {};
      if (field === 'method') { patch.method = value; patch.sources = METHODS[value].sources.slice(); }
      else if (field === 'share' || field === 'ti') patch[field] = Number(String(value).replace(',', '.'));
      else if (field === 'tiAuto') patch.tiAuto = !!value;
      else patch[field] = value;
      save(patch); render();
      if (field === 'refFrom' || field === 'refTo' || field === 'reportFrom') autoTemps();
    },
    flag(key, on) { const c = cfg(); save({ flags: Object.assign({}, c.flags, { [key]: !!on }) }); render(); },
    source(key, on) { const c = cfg(); const s = (c.sources || []).filter(x => x !== key); if (on) s.push(key); save({ sources: s }); render(); },
    extra(id, key, v) { const c = cfg(); const ex = Object.assign({}, c.extra); ex[id] = Object.assign({}, ex[id], { [key]: v === '' ? '' : Number(String(v).replace(',', '.')) }); save({ extra: ex }); render(); },
    freeze() {
      const r = compute();
      if (!r.model.ok) return;
      const m = r.model;
      save({ frozen: { method: r.c.method, ti: r.ti, a: m.a, b: m.b, c: m.c || [], ratio: m.ratio != null ? m.ratio : null,
        r2: m.r2, cv: m.cv, nmbe: m.nmbe, N: m.N, extraKeys: extraKeys(r.c).map(x => x.key),
        refFrom: r.c.refFrom, refTo: r.c.refTo, frozenAt: today(),
        frozenBy: (window.WaterAISupabase && WaterAISupabase.currentUser && WaterAISupabase.currentUser.email) || role() } });
      S.msg = 'Model zamrożony. Kolejne faktury liczą się według niego.'; render();
    },
    unfreeze() { if (!confirm('Odmrozić model? Rozliczenia policzą się ponownie od nowa z bieżących danych referencyjnych.')) return; save({ frozen: null }); render(); },
    temps(force) { fetchTemps(!!force); },
    imgwToggle() { S.imgwOpen = !S.imgwOpen; render(); },
    imgwLoad() { const t = document.getElementById('st-imgw'); importImgw(t ? t.value : ''); },
    pick(id) { S.objectId = Number(id) || null; S.msg = ''; render(); autoTemps(); },
    print() {
      const el = document.getElementById('st-print'); if (!el) return;
      const w = window.open('', '_blank'); if (!w) return;
      w.document.write('<!DOCTYPE html><html lang="pl"><head><meta charset="utf-8"><title>Rozliczenie — ' + esc((obj() || {}).name) + '</title>' +
        '<style>body{font-family:Segoe UI,Arial,sans-serif;font-size:12px;color:#1e2a36;margin:18mm}table{border-collapse:collapse;width:100%;margin:8px 0 14px}' +
        'th,td{border-bottom:1px solid #d8e2ec;padding:4px 6px;text-align:right}th:first-child,td:first-child{text-align:left}th{background:#e8f0f8}' +
        'h2,h3{color:#1d5290;margin:12px 0 4px}.st-noprint{display:none!important}input{border:0;width:60px;text-align:right}</style></head><body>' +
        '<h2>Rozliczenie oszczędności — ' + esc((obj() || {}).name) + '</h2>' + el.innerHTML + '</body></html>');
      w.document.close(); w.focus(); setTimeout(() => w.print(), 300);
    }
  };
  window.SettlementUI = A;

  function autoTemps() {
    const c = cfg(); if (!c) return;
    const rng = neededRange(c); if (!rng) return;
    // brak którejkolwiek doby z zakresu (poza dziś) → pobierz automatycznie
    for (let d = rng.from; d < rng.to; d = addDays(d, 1)) { if (c.temps[d] === undefined) { fetchTemps(false); return; } }
  }

  // ── widok ────────────────────────────────────────────────────────────────
  const box = 'border:1px solid var(--color-border-tertiary,#d8e2ec);border-radius:10px;padding:16px;margin-bottom:16px;background:var(--color-background-primary,#fff);';
  const h = 'font-size:11px;font-weight:700;color:var(--color-text-secondary,#6b7b8a);text-transform:uppercase;letter-spacing:.5px;margin:0 0 12px;';
  const lbl = 'display:block;font-size:12px;color:var(--color-text-secondary,#6b7b8a);margin-bottom:4px;';
  const inp = 'width:100%;box-sizing:border-box;';
  const th = 'padding:7px 8px;font-size:11px;font-weight:600;text-align:right;border-bottom:2px solid var(--color-border-tertiary,#d8e2ec);background:var(--color-background-secondary,#f3f6fa);white-space:nowrap;';
  const td = 'padding:7px 8px;font-size:13px;text-align:right;border-bottom:1px solid var(--color-border-tertiary,#e5ebf1);white-space:nowrap;';
  const badge = (okk, text) => `<span style="display:inline-block;padding:3px 10px;border-radius:20px;font-size:12px;font-weight:600;background:${okk ? '#E1F5EE' : '#FCEBEB'};color:${okk ? '#085041' : '#8A1F1F'};">${okk ? '✓' : '✗'} ${esc(text)}</span>`;

  function objectPicker() {
    const all = window.ObjectsModule ? ObjectsModule.getAll() : [];
    const cl = id => { const c = window.ClientsModule && ClientsModule.find(id); return c ? c.name : ''; };
    return `<div style="${box}"><label style="${lbl}">Obiekt</label>
      <select style="${inp}max-width:520px;" onchange="SettlementUI.pick(this.value)">
        <option value="">— wybierz obiekt —</option>
        ${all.map(o => `<option value="${o.id}" ${Number(o.id) === Number(S.objectId) ? 'selected' : ''}>${esc(o.name)}${cl(o.clientId) ? ' · ' + esc(cl(o.clientId)) : ''}</option>`).join('')}
      </select></div>`;
  }

  function settingsCard(r) {
    const c = r.c, dis = (c.frozen || !canEdit()) ? 'disabled' : '';
    const disAlways = canEdit() ? '' : 'disabled';
    return `<div style="${box}" class="st-noprint">
      <div style="${h}">1 · Ustawienia rozliczenia ${c.frozen ? '<span style="text-transform:none;font-weight:500;"> — model zamrożony, okres referencyjny i metoda są zablokowane</span>' : ''}</div>
      <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin-bottom:14px;">
        ${Object.keys(METHODS).map(k => `<label style="display:block;border:2px solid ${c.method === k ? '#2a6db5' : 'var(--color-border-tertiary,#d8e2ec)'};border-radius:10px;padding:10px 12px;cursor:pointer;background:${c.method === k ? '#eef3f9' : 'transparent'};">
          <input type="radio" name="st-method" value="${k}" ${c.method === k ? 'checked' : ''} ${dis} onchange="SettlementUI.set('method',this.value)" style="margin-right:6px;">
          <b style="font-size:14px;">${METHODS[k].label}</b><div style="font-size:12px;color:var(--color-text-secondary,#6b7b8a);margin-top:3px;">${METHODS[k].sub}</div></label>`).join('')}
      </div>
      <div style="display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:10px;margin-bottom:14px;">
        <div><label style="${lbl}">Okres referencyjny od</label><input type="date" style="${inp}" value="${esc(c.refFrom)}" ${dis} onchange="SettlementUI.set('refFrom',this.value)"></div>
        <div><label style="${lbl}">Okres referencyjny do</label><input type="date" style="${inp}" value="${esc(c.refTo)}" ${dis} onchange="SettlementUI.set('refTo',this.value)"></div>
        <div><label style="${lbl}">Rozliczenie od</label><input type="date" style="${inp}" value="${esc(c.reportFrom || r.repStart)}" ${disAlways} onchange="SettlementUI.set('reportFrom',this.value)"></div>
        <div><label style="${lbl}">Ti [°C] ${r.isTym ? '' : `<label style="font-size:11px;margin-left:6px;"><input type="checkbox" ${c.tiAuto ? 'checked' : ''} ${dis} onchange="SettlementUI.set('tiAuto',this.checked)"> auto 18–22</label>`}</label>
          <input type="number" step="0.5" style="${inp}" value="${esc(r.ti)}" ${(c.tiAuto && !r.isTym) || c.frozen ? 'disabled' : dis} onchange="SettlementUI.set('ti',this.value)"></div>
        <div><label style="${lbl}">Udział WaterAI [%]</label><input type="number" step="1" style="${inp}" value="${esc(c.share)}" ${disAlways} onchange="SettlementUI.set('share',this.value)"></div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:18px;align-items:center;font-size:13px;margin-bottom:10px;">
        <span style="color:var(--color-text-secondary,#6b7b8a);">Opcje:</span>
        <label><input type="checkbox" ${c.flags.regression ? 'checked' : ''} ${disAlways} onchange="SettlementUI.flag('regression',this.checked)"> Regresja techniczna (kontrola)</label>
        ${r.isTym ? '' : EXTRA.map(x => `<label><input type="checkbox" ${c.flags[x.key] ? 'checked' : ''} ${dis} onchange="SettlementUI.flag('${x.key}',this.checked)"> Korekta: ${x.label.toLowerCase()}</label>`).join('')}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:18px;align-items:center;font-size:13px;margin-bottom:12px;">
        <span style="color:var(--color-text-secondary,#6b7b8a);">Dane z Pomiarów:</span>
        ${Object.keys(SOURCES).map(k => `<label><input type="checkbox" ${(c.sources || []).indexOf(k) >= 0 ? 'checked' : ''} ${dis} onchange="SettlementUI.source('${k}',this.checked)"> ${SOURCES[k]}</label>`).join('')}
      </div>
      <div style="font-size:13px;display:flex;flex-wrap:wrap;gap:10px;align-items:center;">
        <span>🌡️ Temperatury dobowe: <b>${esc(c.tempsSource || 'brak')}</b>${c.location ? ' · ' + esc(c.location.label) + ' (' + c.location.lat + ', ' + c.location.lon + ')' : ''}${c.tempsUpdated ? ' · pobrane ' + dPL(c.tempsUpdated) : ''}</span>
        ${canEdit() ? `<button class="small-button" ${S.busy ? 'disabled' : ''} onclick="SettlementUI.temps(true)">↻ Pobierz ponownie</button>
        <button class="small-button" onclick="SettlementUI.imgwToggle()">Wklej dane IMGW</button>` : ''}
      </div>
      ${S.imgwOpen ? `<div style="margin-top:10px;"><label style="${lbl}">Jedna doba w wierszu: data i średnia temperatura doby, np. „2026-01-15;-2,3” albo „15.01.2026 -2.3”. Dane IMGW mają pierwszeństwo przed ERA5.</label>
        <textarea id="st-imgw" rows="6" style="${inp}font-family:monospace;font-size:12px;"></textarea>
        <button class="small-button" style="margin-top:6px;" onclick="SettlementUI.imgwLoad()">Wczytaj</button></div>` : ''}
      ${S.msg ? `<div style="margin-top:10px;font-size:13px;">${esc(S.msg)}</div>` : ''}
    </div>`;
  }

  function extraInputs(row, c, editable) {
    return extraKeys(c).map(k => {
      const v = (c.extra[row.id] || {})[k.key];
      return `<td style="${td}">${editable ? `<input type="number" step="any" value="${v === undefined || v === '' ? '' : esc(v)}" style="width:64px;text-align:right;" onchange="SettlementUI.extra(${row.id},'${k.key}',this.value)">` : fmt(v, 1)}</td>`;
    }).join('');
  }

  function modelCard(r) {
    const c = r.c, m = r.model, u = esc(r.data.unit);
    const exHead = extraKeys(c).map(k => `<th style="${th}">${k.short}</th>`).join('');
    const rows = r.ref.map(x => `<tr>
        <td style="${td}text-align:left;">${dPL(x.from)} – ${dPL(x.to)}${x.invoice ? '<div style="font-size:11px;color:#6b7b8a;">' + esc(x.invoice) + '</div>' : ''}</td>
        <td style="${td}">${x.n}</td><td style="${td}">${fmt(x.sd, 0)}${x.missing ? ' <span title="brak temperatur dla ' + x.missing + ' dób" style="color:#B5562B;">⚠</span>' : ''}</td>
        ${extraInputs(x, c, canEdit() && !c.frozen)}
        <td style="${td}">${fmt(x.q, 1)}</td><td style="${td}">${fmt(x.qm, 1)}</td>
        <td style="${td}">${x.qm ? fmt(x.diff / x.qm * 100, 1) + ' %' : '—'}</td></tr>`).join('');
    let head;
    if (!m.ok) head = `<div style="font-size:14px;margin-bottom:10px;">${badge(false, m.reason || 'brak modelu')}</div>`;
    else {
      const eq = r.isTym
        ? `Qbez = ${fmt(m.ratio, 3)} ${u} × SD`
        : `Qbez = ${fmt(m.a, 2)} ${u}/dobę × n + ${fmt(m.b, 3)} ${u}/SD × SD` + (m.c || []).map((cc, i) => ` + ${fmt(cc, 2)} × n × ${esc((EXTRA.find(x => x.key === (c.frozen ? c.frozen.extraKeys[i] : extraKeys(c)[i].key)) || {}).label || 'o')}`).join('');
      head = `<div style="display:flex;flex-wrap:wrap;gap:12px;align-items:center;margin-bottom:12px;">
          <span style="font-family:Georgia,serif;font-size:15px;">${eq}</span>
          ${badge(r.quality.ok, r.quality.ok ? 'model przyjęty (R² ≥ 0,75, CV ≤ 15 %)' : r.quality.notes.join(', '))}
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:22px;font-size:13px;margin-bottom:12px;">
          <span>R² <b>${fmt(m.r2, 3)}</b></span><span>CV <b>${pct(m.cv)}</b></span>${r.isTym ? '' : `<span>NMBE <b>${pct(m.nmbe, 2)}</b></span>`}
          <span>Faktur <b>${m.N}</b></span><span>Ti <b>${fmt(r.ti, 1)} °C</b></span>
          ${(m.tC || []).map((t, i) => `<span>t(${esc(extraKeys(c)[i] ? extraKeys(c)[i].label.toLowerCase() : 'c')}) <b>${fmt(t, 1)}</b>${t != null && t <= 2 ? ' ⚠' : ''}</span>`).join('')}
          ${c.frozen ? `<span>🔒 zamrożony ${dPL(c.frozen.frozenAt)} · ${esc(c.frozen.frozenBy || '')}</span>` : ''}
        </div>`;
    }
    const tiTable = (r.tiTable && !c.frozen) ? `<div style="font-size:12px;color:var(--color-text-secondary,#6b7b8a);margin-bottom:10px;">Wybór Ti wg R²: ${r.tiTable.map(t => `${t.ti} °C → ${t.r2 == null ? '—' : fmt(t.r2, 4)}`).join(' · ')}</div>` : '';
    return `<div style="${box}">
      <div style="${h}">2 · Model budynku — okres referencyjny ${dPL(c.refFrom)} – ${dPL(c.refTo)}</div>
      ${head}${tiTable}
      ${r.refMissing ? `<div style="font-size:13px;color:#B5562B;margin-bottom:10px;">⚠ Brakuje temperatur dla ${r.refMissing} dób okresu referencyjnego.</div>` : ''}
      ${r.ref.length ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr>
        <th style="${th}text-align:left;">Faktura</th><th style="${th}">Dni n</th><th style="${th}">SD</th>${exHead}
        <th style="${th}">Q [${u}]</th><th style="${th}">Model Qm</th><th style="${th}">Różnica</th></tr></thead><tbody>${rows}</tbody></table></div>`
        : `<div style="font-size:13px;">Brak faktur w okresie referencyjnym. Dodaj je w module Pomiary (zużycie w okresie, daty od–do).</div>`}
      <div class="st-noprint" style="margin-top:12px;display:flex;gap:8px;">
        ${!c.frozen && m.ok && canFreeze() ? `<button class="primary-button" style="width:auto;padding:8px 16px;" onclick="SettlementUI.freeze()">🔒 Zamroź model</button>` : ''}
        ${c.frozen && canFreeze() ? `<button class="small-button" onclick="SettlementUI.unfreeze()">Odmroź model</button>` : ''}
      </div>
    </div>`;
  }

  function resultCard(r) {
    const c = r.c, u = esc(r.data.unit);
    if (!r.result) return `<div style="${box}"><div style="${h}">3 · Rozliczenie</div><div style="font-size:13px;">Rozliczenie pojawi się, gdy model budynku będzie policzony.</div></div>`;
    const cur = esc((r.data.rows[0] || {}).currency || r.o.currency || 'PLN');
    const exHead = extraKeys(c).map(k => `<th style="${th}">${k.short}</th>`).join('');
    const lines = r.result.lines.map(l => `<tr>
        <td style="${td}text-align:left;">${dPL(l.from)} – ${dPL(l.to)}${l.invoice ? '<div style="font-size:11px;color:#6b7b8a;">' + esc(l.invoice) + '</div>' : ''}</td>
        <td style="${td}">${l.n}</td><td style="${td}">${fmt(l.sd, 0)}${l.missing ? ' <span title="brak temperatur dla ' + l.missing + ' dób" style="color:#B5562B;">⚠</span>' : ''}</td>
        ${extraInputs(l, c, canEdit())}
        <td style="${td}">${fmt(l.qbez, 1)}</td><td style="${td}">${fmt(l.q, 1)}</td>
        <td style="${td}font-weight:600;color:${l.dq < 0 ? '#8A1F1F' : 'inherit'};">${fmt(l.dq, 1)}</td><td style="${td}">${pct(l.pct)}</td>
        <td style="${td}">${l.price != null ? fmt(l.price, 2) : '<span title="brak ceny zmiennej w Pomiarach">—</span>'}</td>
        <td style="${td}">${fmt(l.value, 0)}</td><td style="${td}font-weight:600;">${fmt(l.advance, 0)}</td></tr>`).join('');
    const seasons = r.result.seasons.map(s => `<tr>
        <td style="${td}text-align:left;font-weight:600;">Sezon ${esc(s.season)}</td>
        <td style="${td}">${fmt(s.qbez, 0)}</td><td style="${td}">${fmt(s.q, 0)}</td><td style="${td}font-weight:600;">${fmt(s.dq, 0)}</td><td style="${td}">${pct(s.pct)}</td>
        <td style="${td}">${fmt(s.value, 0)}</td><td style="${td}">${fmt(s.advances, 0)}</td><td style="${td}font-weight:600;">${fmt(s.due, 0)}</td>
        <td style="${td}font-weight:700;color:${s.balance < -0.5 ? '#8A1F1F' : (s.balance > 0.5 ? '#085041' : 'inherit')};">${s.balance > 0.5 ? '+' : ''}${fmt(s.balance, 0)}</td></tr>`).join('');
    return `<div style="${box}">
      <div style="${h}">3 · Rozliczenie od ${dPL(r.repStart)} — ${esc(METHODS[c.method].label)}, udział WaterAI ${fmt(c.share, 0)} %</div>
      ${r.repMissing ? `<div style="font-size:13px;color:#B5562B;margin-bottom:10px;">⚠ Brakuje temperatur dla ${r.repMissing} dób okresu rozliczeniowego — wynik tych faktur jest niepełny.</div>` : ''}
      ${r.result.lines.length ? `<div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr>
        <th style="${th}text-align:left;">Faktura</th><th style="${th}">Dni n</th><th style="${th}">SD</th>${exHead}
        <th style="${th}">Bez WaterAI [${u}]</th><th style="${th}">Licznik [${u}]</th><th style="${th}">ΔQ [${u}]</th><th style="${th}">OSZ</th>
        <th style="${th}">Cena zm. [${cur}/${u}]</th><th style="${th}">Wartość [${cur}]</th><th style="${th}">Zaliczka WaterAI [${cur}]</th></tr></thead>
        <tbody>${lines}</tbody></table></div>
        <div style="${h}margin-top:18px;">Rozliczenie roczne (sezon VII–VI)</div>
        <div style="overflow-x:auto;"><table style="width:100%;border-collapse:collapse;"><thead><tr>
        <th style="${th}text-align:left;">Sezon</th><th style="${th}">ΣQbez</th><th style="${th}">ΣQ</th><th style="${th}">ΣΔQ</th><th style="${th}">OSZ</th>
        <th style="${th}">Wartość</th><th style="${th}">Σ zaliczek</th><th style="${th}">Należność roczna</th><th style="${th}">Wyrównanie</th></tr></thead>
        <tbody>${seasons}</tbody></table></div>
        <div style="font-size:12px;color:var(--color-text-secondary,#6b7b8a);">Zaliczka = max(0; ΔQ) × cena × udział. Należność roczna = max(0; Σ ΔQ × cena) × udział. Wyrównanie: plus — dopłata Klienta, minus — zwrot.</div>`
        : `<div style="font-size:13px;">Brak faktur od ${dPL(r.repStart)}. Każda faktura dodana w Pomiarach pojawi się tu automatycznie.</div>`}
    </div>`;
  }

  function regressionCard(r) {
    if (!r.c.flags.regression) return '';
    const an = window.AnalysesModule ? AnalysesModule.findByObject(r.o.id).filter(a => a.analysisType === 'REGRESSION') : [];
    const last = an[0];
    const rp = last && last.results ? last.results.savedEnergyPct : null;
    const regPct = rp == null ? null : (Math.abs(rp) < 1 ? rp : rp / 100);
    const setPct = r.result && r.result.seasons.length ? r.result.seasons[r.result.seasons.length - 1].pct : null;
    const diff = (regPct != null && setPct != null) ? (regPct - setPct) : null;
    return `<div style="${box}"><div style="${h}">4 · Kontrola techniczna — regresja z czujników</div>
      ${last ? `<div style="font-size:13px;display:flex;flex-wrap:wrap;gap:22px;">
          <span>Analiza: <b>${esc(last.name || ('#' + last.id))}</b> (${dPL(last.executedAt)})</span>
          <span>Redukcja wg regresji: <b>${pct(regPct)}</b></span><span>Rozliczenie: <b>${pct(setPct)}</b></span>
          <span>Różnica: <b>${diff == null ? '—' : fmt(diff * 100, 1) + ' pkt'}</b> ${diff != null ? badge(Math.abs(diff) <= 0.05, Math.abs(diff) <= 0.05 ? 'zgodne (±5 pkt)' : 'do sprawdzenia') : ''}</span></div>`
        : `<div style="font-size:13px;">Brak analizy typu Regresja dla tego obiektu. Utwórz ją w module Analizy — wynik pojawi się tu do porównania.</div>`}
      <div style="font-size:12px;color:var(--color-text-secondary,#6b7b8a);margin-top:8px;">Regresja nie wpływa na kwoty rozliczenia — służy wyłącznie do sprawdzenia wyniku.</div></div>`;
  }

  function render() {
    const host = document.getElementById('module-content'); if (!host) return;
    if (!window.SettlementEngine) { host.innerHTML = '<p>Brak silnika rozliczeń.</p>'; return; }
    const o = obj();
    if (!o) { host.innerHTML = objectPicker(); return; }
    const r = compute();
    const skipped = r.data.skipped.length ? `<div style="font-size:13px;color:#B5562B;margin-bottom:12px;">⚠ Pominięto ${r.data.skipped.length} pomiar(ów) w jednostce, której nie da się przeliczyć na ${esc(r.data.unit)} (np. m³ bez przelicznika).</div>` : '';
    const dup = r.data.dupes ? `<div style="font-size:13px;color:#B5562B;margin-bottom:12px;">⚠ W Pomiarach jest ${r.data.dupes} zdublowanych wpisów (ten sam okres i ta sama wartość) — każdy liczę raz.</div>` : '';
    host.innerHTML = `<div style="max-width:1180px;">
      <div class="st-noprint" style="display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:14px;flex-wrap:wrap;">
        <div style="font-size:18px;font-weight:600;">🧮 ${esc(o.name)}</div>
        <div style="display:flex;gap:8px;">
          <button class="small-button" onclick="SettlementUI.print()">🖨️ Drukuj / PDF</button>
          <button class="small-button" onclick="SettlementUI.pick('')">Zmień obiekt</button>
        </div>
      </div>
      ${skipped}${dup}${settingsCard(r)}
      <div id="st-print">
        ${modelCard(r)}${resultCard(r)}${regressionCard(r)}
        <div style="font-size:11px;color:var(--color-text-secondary,#6b7b8a);">Metodyka: stopniodni dobowe SD = Σ max(0; Ti − td); ${r.isTym ? 'proporcja stopniodni okresu referencyjnego' : 'model IPMVP Q = a·n + b·SD z faktur okresu referencyjnego, progi jakości ASHRAE Guideline 14'}. Temperatury: ${esc(r.c.tempsSource || '—')}.</div>
      </div></div>`;
  }

  // ── wejście: kafelek „Rozliczenie” i przycisk w karcie obiektu ──────────
  window.openSettlement = function (objectId) {
    S.objectId = Number(objectId) || null; S.msg = '';
    window.openModule('settlement');
  };
  const _prev = window.openModule;
  window.openModule = function (moduleName) {
    if (moduleName === 'settlement') {
      const labels = (typeof getModuleLabels === 'function') ? getModuleLabels() : {};
      const item = labels.settlement;
      const t = document.getElementById('module-title'); if (t) t.textContent = item ? item[1] : 'Rozliczenie';
      const d = document.getElementById('module-description'); if (d) d.textContent = '';
      const v = document.getElementById('module-view'); if (v) v.classList.add('active');
      window._i18nRerender = function () { window.openModule('settlement'); };
      render(); autoTemps();
      return;
    }
    if (_prev) return _prev.apply(this, arguments);
  };
})();
