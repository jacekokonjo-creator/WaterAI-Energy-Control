/* Generator raportów PDF — część obliczeniowa (tools/raporty/oblicz.js).
   Sprawdza, że raport liczy te same liczby co metodyka (Hotel ABC) i silnik aplikacji.
   PDF składa tools/raporty/make.py (python3 + reportlab) — tu tylko obliczenia. */
const path = require('path');
const fs = require('fs');
const { policzObiekt } = require('../tools/raporty/oblicz.js');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + x : '')); } };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

const we = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'tools', 'raporty', 'przyklady', 'hotel_abc.json'), 'utf8'));
const o = policzObiekt(we.obiekty[0]);
ok('model z faktur: b ≈ 7,0, a ≈ 8,0', near(o.model.b, 7.0, 0.01) && near(o.model.a, 8.0, 0.1), o.model.a + ' / ' + o.model.b);
ok('R² 0,977, CV 4,4 %', near(o.model.r2, 0.977, 0.001) && near(o.model.cv, 0.044, 0.001));
ok('model przyjęty', o.jakosc.ok, o.jakosc.notes.join(', '));
ok('7 okresów rozliczenia + 1 prognoza (bez odczytu)', o.rozliczenie.length === 7 && o.prognoza.length === 1);
ok('prognoza V 2026 = n·a + b·SD', near(o.prognoza[0].qbez, 31 * o.model.a + o.model.b * 120, 1e-6), o.prognoza[0].qbez);
const se = o.sezony[0];
ok('sezon 2025/26: oszczędność 30,0 %', se.season === '2025/26' && near(se.pct, 0.30, 0.001), se.pct);
ok('należność ESCO = 50 % wartości', near(se.due, se.value * 0.5, 1e-6));
ok('porównanie TYM policzone (≈ 29,7 %)', o.porownanieTym && near(o.porownanieTym.pct, 0.2965, 0.001), o.porownanieTym && o.porownanieTym.pct);

// Model zamrożony: parametry z umowy, bez ponownego dopasowania
const z = policzObiekt(Object.assign({}, we.obiekty[0], { model: { a: 8, b: 7, ti: 20 } }));
ok('model zamrożony: styczeń Qbez 4 588', near(z.rozliczenie[3].qbez, 4588, 0.5), z.rozliczenie[3].qbez);
ok('model zamrożony: bez porównania TYM', z.porownanieTym === null);

// Temperatury dobowe zamiast podanych SD
const temps = {}; for (let d = 1; d <= 31; d++) temps['2026-01-' + String(d).padStart(2, '0')] = -1;
const tw = policzObiekt({ nazwa: 'T', model: { a: 1, b: 2, ti: 20 }, temperatury: temps,
  referencja: [], rozliczenie: [{ od: '2026-01-01', do: '2026-01-31', q: 1000, cena: 1 }] });
ok('SD z temperatur dobowych: 31 × 21 = 651', near(tw.rozliczenie[0].sd, 651, 1e-9), tw.rozliczenie[0].sd);
ok('Qbez = 31 + 2·651 = 1 333', near(tw.rozliczenie[0].qbez, 1333, 1e-9), tw.rozliczenie[0].qbez);

// TYM jako metoda główna
const ty = policzObiekt(Object.assign({}, we.obiekty[0], { metoda: 'TYM' }));
ok('TYM: model przyjęty, proporcja ≈ 7,50 GJ/SD', ty.jakosc.ok && near(ty.model.ratio, 7.4997, 1e-3), ty.jakosc.notes.join(', '));

// Za mało faktur — raport ma pokazać powód, nie wywrócić się
const m = policzObiekt({ nazwa: 'X', referencja: [{ od: '2025-01-01', do: '2025-01-31', sd: 600, q: 100 }] });
ok('za mało faktur: model nieustalony z powodem', m.model.ok === false && /za mało faktur/.test(m.model.reason), JSON.stringify(m.model));

console.log('\n' + pass + ' ✓  ' + fail + ' ✗');
process.exit(fail ? 1 : 0);
