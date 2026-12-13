#!/usr/bin/env node
// WaterAI Energy Control — obliczenia do raportów PDF.
// Wejście: JSON z obiektami (faktury/odczyty, temperatury dobowe lub stopniodni okresów).
// Wyjście: JSON z modelem, jakością i rozliczeniem, liczonym TYM SAMYM silnikiem co aplikacja
// (js/modules/settlement-engine.js), żeby raport i ekran „Rozliczenie” dawały te same liczby.
//
//   node tools/raporty/oblicz.js wejscie.json > wynik.json
//   node tools/raporty/oblicz.js wejscie.json --pobierz-temperatury   (Open-Meteo ERA5, gdy obiekt ma lat/lon)
//
// Format wejścia: zob. tools/raporty/README.md i przyklady/.
'use strict';
const fs = require('fs');
const path = require('path');
const E = require(path.join(__dirname, '..', '..', 'js', 'modules', 'settlement-engine.js'));

const METODY = { TYM: 'TYM', IPMVP_B: 'IPMVP_B', IPMVP_C: 'IPMVP_C' };

function num(v) { return v === null || v === undefined || v === '' ? null : Number(v); }

// Wiersz okresu: { od, do, q, cena?, sd?, extra?, faktura? } → { from, to, n, sd, q, price, extra, missing }
function wiersz(r, ob, ti) {
  const from = String(r.od).slice(0, 10), to = String(r.do).slice(0, 10);
  const n = r.dni != null ? Number(r.dni) : E.daysBetween(from, to);
  let sd = num(r.sd), missing = 0;
  if (sd == null) {
    if (!ob.temperatury) throw new Error(ob.nazwa + ': okres ' + from + '–' + to + ' nie ma „sd”, a obiekt nie ma „temperatury”.');
    const dd = E.degreeDays(ob.temperatury, from, to, ti);
    sd = dd.sd; missing = dd.missing.length;
  }
  const price = num(r.cena) != null ? num(r.cena) : num(ob.cena);
  return { from, to, n, sd, q: num(r.q), price, extra: (r.extra || []).map(num), missing, invoice: r.faktura || '' };
}

function policzObiekt(ob) {
  const method = METODY[ob.metoda] || 'IPMVP_C';
  const k = Number(ob.zmienneDodatkowe ? ob.zmienneDodatkowe.length : 0);
  const share = num(ob.udzial) != null ? num(ob.udzial) : 0.5;
  const ostrz = [];

  // Ti: zamrożony model > podane Ti > wybór 18–22 °C wg R² (tylko gdy są temperatury dobowe)
  let ti = ob.model && ob.model.ti != null ? Number(ob.model.ti) : (ob.ti != null && ob.ti !== 'auto' ? Number(ob.ti) : 20);
  let tiTable = null;
  const refIn = ob.referencja || [];
  if (!ob.model && ob.ti === 'auto' && method !== 'TYM' && ob.temperatury) {
    const ch = E.chooseTi(t => refIn.map(r => wiersz(r, ob, t)), k);
    ti = ch.ti;
    tiTable = ch.table.map(o => ({ ti: o.ti, r2: o.r2 }));
  }

  const ref = refIn.map(r => wiersz(r, ob, ti));
  const rozl = (ob.rozliczenie || []).map(r => wiersz(r, ob, ti));
  const brakiTemp = ref.concat(rozl).reduce((s, r) => s + r.missing, 0);
  if (brakiTemp) ostrz.push('Brak temperatur dla ' + brakiTemp + ' dób — stopniodni tych dób pominięto.');

  let model;
  if (ob.model) model = Object.assign({ ok: true, zamrozony: true, c: [] }, ob.model);
  else model = method === 'TYM' ? E.fitRatio(ref) : E.fitModel(ref, k);
  const jakosc = E.quality(model);
  if (model.zamrozony) jakosc.notes = ['model zamrożony (parametry z umowy/raportu bazowego)'];

  const refFit = model.ok ? ref.map(r => {
    const qm = E.baseline(model, method, r);
    return Object.assign({}, r, { qm, diff: (qm != null && r.q != null) ? r.q - qm : null });
  }) : ref;

  // Okresy bez zużycia rzeczywistego = prognoza (tylko Qbez), nie wchodzą do rozliczenia.
  const zQ = rozl.filter(r => r.q != null), bezQ = rozl.filter(r => r.q == null);
  const wynik = model.ok && zQ.length ? E.settle(model, method, zQ, share) : null;
  const prognoza = model.ok ? bezQ.map(r => Object.assign({}, r, { qbez: E.baseline(model, method, r) })) : [];

  // Porównanie z proporcją stopniodni (TYM), gdy główną metodą jest model regresji.
  let porownanieTym = null;
  if (method !== 'TYM' && !ob.model && zQ.length) {
    const mr = E.fitRatio(ref);
    if (mr.ok) {
      const s = E.settle(mr, 'TYM', zQ, share);
      const qb = s.lines.reduce((a, l) => a + (l.qbez || 0), 0), dq = s.lines.reduce((a, l) => a + (l.dq || 0), 0);
      porownanieTym = { ratio: mr.ratio, r2: mr.r2, cv: mr.cv, qbez: qb, dq, pct: qb ? dq / qb : null };
    }
  }

  return {
    nazwa: ob.nazwa, klient: ob.klient || '', adres: ob.adres || '', jednostka: ob.jednostka || 'GJ',
    waluta: ob.waluta || 'PLN', metoda: method, udzial: share, ti, tiTable, zmienneDodatkowe: ob.zmienneDodatkowe || [],
    zrodloTemperatur: ob.zrodloTemperatur || (ob.temperatury ? 'temperatury dobowe' : 'stopniodni podane w danych'),
    model: model.ok ? { a: model.a, b: model.b, c: model.c || [], ratio: model.ratio, tA: model.tA, tB: model.tB, tC: model.tC,
      r2: model.r2, cv: model.cv, nmbe: model.nmbe, N: model.N, zamrozony: !!model.zamrozony } : { ok: false, reason: model.reason },
    progi: E.THRESHOLDS, jakosc, referencja: refFit, rozliczenie: wynik ? wynik.lines : [], sezony: wynik ? wynik.seasons : [],
    prognoza, porownanieTym, uwagi: (ob.uwagi || []).concat(ostrz)
  };
}

async function pobierzTemperatury(ob) {
  if (ob.temperatury || ob.lat == null || ob.lon == null) return;
  const daty = [].concat(ob.referencja || [], ob.rozliczenie || []).reduce((a, r) => a.concat([r.od, r.do]), []).map(d => String(d).slice(0, 10)).sort();
  if (!daty.length) return;
  const dzis = new Date().toISOString().slice(0, 10);
  const to = daty[daty.length - 1] > dzis ? dzis : daty[daty.length - 1];
  const u = 'https://archive-api.open-meteo.com/v1/archive?latitude=' + ob.lat + '&longitude=' + ob.lon +
    '&start_date=' + daty[0] + '&end_date=' + to + '&daily=temperature_2m_mean&timezone=Europe%2FWarsaw&models=era5';
  const j = await (await fetch(u)).json();
  if (!j.daily) throw new Error(ob.nazwa + ': Open-Meteo nie zwróciło temperatur (' + JSON.stringify(j).slice(0, 200) + ')');
  ob.temperatury = {};
  j.daily.time.forEach((d, i) => { if (j.daily.temperature_2m_mean[i] != null) ob.temperatury[d] = j.daily.temperature_2m_mean[i]; });
  ob.zrodloTemperatur = 'Open-Meteo ERA5 (' + ob.lat + ', ' + ob.lon + ')';
}

async function main() {
  const args = process.argv.slice(2);
  const plik = args.find(a => !a.startsWith('--'));
  if (!plik) { console.error('Użycie: node tools/raporty/oblicz.js wejscie.json [--pobierz-temperatury]'); process.exit(2); }
  const we = JSON.parse(fs.readFileSync(plik, 'utf8'));
  if (args.includes('--pobierz-temperatury')) for (const ob of we.obiekty) await pobierzTemperatury(ob);
  const out = {
    tytul: we.tytul || 'Raport rozliczenia oszczędności',
    data: we.data || new Date().toISOString().slice(0, 10),
    autor: we.autor || 'WaterAI Energy Control',
    wstep: we.wstep || '',
    obiekty: we.obiekty.map(policzObiekt)
  };
  process.stdout.write(JSON.stringify(out, null, 2) + '\n');
}

if (require.main === module) main().catch(e => { console.error(e.message || e); process.exit(1); });
module.exports = { policzObiekt };
