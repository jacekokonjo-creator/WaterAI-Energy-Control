/* Silnik rozliczeń IPMVP C / B / TYM — sprawdzenie na przykładzie „Hotel ABC”
   z metodyki „Jak mierzymy zimno i jak liczymy oszczędność” (slajdy 10–24). */
const E = require('../js/modules/settlement-engine.js');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + x : '')); } };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// Okres referencyjny X 2024 – IV 2025 (slajd 7)
const ref = [[31,310,2518],[30,450,3072],[31,600,4542],[31,680,5000],[28,560,4184],[31,480,3684],[30,330,2574]]
  .map(([n, sd, q]) => ({ n, sd, q }));
const m = E.fitModel(ref, 0);
ok('model policzony', m.ok, m.reason);
ok('b = 7,0 GJ/SD (slajd 11)', near(m.b, 7.0, 0.01), m.b);
ok('a = 8,0 GJ/dobę (slajd 11)', near(m.a, 8.0, 0.1), m.a);
ok('R² = 0,977 (slajd 12)', near(m.r2, 0.977, 0.001), m.r2);
ok('CV = 4,4 % (slajd 12)', near(m.cv, 0.044, 0.001), m.cv);
ok('jakość: model przyjęty', E.quality(m).ok, E.quality(m).notes.join(', '));

// Model zamrożony z PDF (a=8, b=7), okres rozliczeniowy X 2025 – IV 2026 (slajd 18), cena 80 zł/GJ
const frozen = { a: 8, b: 7, c: [] };
const rep = [['2025-10-01',31,290,1617],['2025-11-01',30,430,2259],['2025-12-01',31,560,2918],['2026-01-01',31,620,3212],
             ['2026-02-01',28,520,2724],['2026-03-01',31,450,2345],['2026-04-01',30,300,1650]]
  .map(([from, n, sd, q]) => ({ from, n, sd, q, price: 80 }));
const s = E.settle(frozen, 'IPMVP_C', rep, 0.5);
const jan = s.lines[3];
ok('styczeń: Qbez = 4 588 GJ (slajd 16)', near(jan.qbez, 4588, 0.5), jan.qbez);
ok('styczeń: ΔQ = 1 376 GJ, 30,0 % (slajd 17)', near(jan.dq, 1376, 0.5) && near(jan.pct, 0.30, 0.001), jan.dq + ' / ' + jan.pct);
ok('styczeń: zaliczka 55 040 zł (slajd 23)', near(jan.advance, 55040, 1), jan.advance);
const se = s.seasons[0];
ok('sezon 2025/26', se.season === '2025/26', se.season);
ok('sezon: ΣQbez 23 886, ΣΔQ 7 161 GJ (slajd 18)', near(se.qbez, 23886, 1) && near(se.dq, 7161, 1), se.qbez + ' / ' + se.dq);
ok('sezon: 30,0 %', near(se.pct, 0.30, 0.001), se.pct);
ok('sezon: wartość 572 880 zł, należność 286 440 zł', near(se.value, 572880, 1) && near(se.due, 286440, 1), se.value + ' / ' + se.due);
ok('sezon: wyrównanie 0 zł', near(se.balance, 0, 1), se.balance);

// Slajd 24: grudzień −150 GJ → zaliczka 0, zwrot 6 000 zł
const rep2 = rep.map(r => ({ ...r }));
rep2[2].q = 4168 + 150;
const s2 = E.settle(frozen, 'IPMVP_C', rep2, 0.5).seasons[0];
ok('awaria w grudniu: zaliczki 236 440 zł', near(s2.advances, 236440, 1), s2.advances);
ok('awaria w grudniu: należność 230 440 zł', near(s2.due, 230440, 1), s2.due);
ok('awaria w grudniu: zwrot 6 000 zł', near(s2.balance, -6000, 1), s2.balance);

// Proporcja (TYM) — slajd 25: styczeń 5 000 × 620 / 680 = 4 559
const ratio = { ratio: 5000 / 680 };
const t = E.baseline(ratio, 'TYM', { n: 31, sd: 620 });
ok('TYM/proporcja: Qbez 4 559 GJ (slajd 25)', near(t, 4559, 0.5), t);
const fr = E.fitRatio(ref);
ok('TYM: jakość bez fałszywego „b ≤ 0” (b nie istnieje w proporcji)', E.quality(fr).ok, E.quality(fr).notes.join(', '));

// Stopniodni dobowe: max(0; Ti − td), brakujące doby raportowane
const temps = { '2026-01-01': -2.0, '2026-01-02': -3.1, '2026-01-03': 22 };
const dd = E.degreeDays(temps, '2026-01-01', '2026-01-04', 20);
ok('SD dobowe: 22,0 + 23,1 + 0 (ciepła doba = 0)', near(dd.sd, 45.1, 1e-9), dd.sd);
ok('brak doby 04.01 zgłoszony', dd.n === 4 && dd.missing.length === 1 && dd.missing[0] === '2026-01-04', JSON.stringify(dd));
ok('dni okresu 1.01–31.01 = 31', E.daysBetween('2026-01-01', '2026-01-31') === 31);

// Obłożenie jako zmienna dodatkowa (slajd 14): c ≈ 61,8, b ≈ 7,07
const occ = [0.70, 0.52, 0.72, 0.66, 0.71, 0.69, 0.74];
const mo = E.fitModel(ref.map((r, i) => ({ ...r, extra: [occ[i]] })), 1);
ok('model z obłożeniem: b ≈ 7,07, c ≈ 61,8 (slajd 14)', mo.ok && near(mo.b, 7.07, 0.05) && near(mo.c[0], 61.8, 1.0), mo.b + ' / ' + mo.c);
ok('model z obłożeniem: CV ≈ 1,7 %', near(mo.cv, 0.017, 0.003), mo.cv);
ok('model z obłożeniem: t(c) > 2', mo.tC[0] > 2, mo.tC[0]);

// Ti 18–22: przy prawie równym R² zostaje 20 °C
const ch = E.chooseTi(() => ref, 0);
ok('wybór Ti: równe R² → 20 °C', ch.ti === 20, ch.ti);

ok('przelicznik GJ → MWh', near(E.convert(1, 'GJ', 'MWh'), 0.27778, 1e-4));

console.log('\n' + pass + ' ✓  ' + fail + ' ✗');
process.exit(fail ? 1 : 0);
