/* Ekran „Rozliczenie”: realne moduły (Obiekty, Pomiary) + silnik, dane Hotelu ABC
   z metodyki. Temperatury dobowe syntetyczne — stałe w miesiącu tak, by stopniodni
   miesiąca były dokładnie jak w PDF (Ti = 20 °C). */
const { boot } = require('./harness');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + x : '')); } };

const { w, errors } = boot({ inline: false });
ok('pliki załadowane bez błędów', errors.length === 0, errors.join(' | '));
ok('SettlementUI dostępny', !!w.SettlementUI && !!w.SettlementEngine);

w.ClientsModule.add({ name: 'Hotel ABC sp. z o.o.' });
const cl = w.ClientsModule.getAll().slice(-1)[0];
w.ObjectsModule.add({ clientId: cl.id, name: 'Hotel ABC', energyUnit: 'GJ', city: 'Warszawa', escoShare: 50, commissioningDate: '2025-10-01' });
const ob = w.ObjectsModule.getAll().slice(-1)[0];

const months = [
  // from, to, SD, Q
  ['2024-10-01','2024-10-31',310,2518],['2024-11-01','2024-11-30',450,3072],['2024-12-01','2024-12-31',600,4542],
  ['2025-01-01','2025-01-31',680,5000],['2025-02-01','2025-02-28',560,4184],['2025-03-01','2025-03-31',480,3684],
  ['2025-04-01','2025-04-30',330,2574],
  ['2025-10-01','2025-10-31',290,1617],['2025-11-01','2025-11-30',430,2259],['2025-12-01','2025-12-31',560,2918],
  ['2026-01-01','2026-01-31',620,3212],['2026-02-01','2026-02-28',520,2724],['2026-03-01','2026-03-31',450,2345],
  ['2026-04-01','2026-04-30',300,1650]
];
const temps = {};
const E = w.SettlementEngine;
months.forEach(([f, t, sd, q], i) => {
  const n = E.daysBetween(f, t);
  for (let k = 0; k < n; k++) { const d = new Date(f + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + k); temps[d.toISOString().slice(0, 10)] = 20 - sd / n; }
  w.ReadingsModule.add({ objectId: ob.id, clientId: cl.id, valueType: 'CONSUMPTION', dataSource: 'INVOICE', periodFrom: f, periodTo: t,
    readingDate: t, value: q, unit: 'GJ', unitCost: 80, currency: 'PLN', invoiceNumber: 'FV/' + (i + 1) });
});
// lato bez grzania — temperatury powyżej Ti
for (let d = new Date('2025-05-01T00:00:00Z'); d < new Date('2025-10-01T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) temps[d.toISOString().slice(0, 10)] = 21;
w.ObjectsModule.update(ob.id, { settlement: { refFrom: '2024-10-01', refTo: '2025-04-30', reportFrom: '2025-10-01', temps, tempsSource: 'test', tiAuto: false, ti: 20 } });

let fetched = 0; w.fetch = () => { fetched++; return Promise.reject(new Error('offline')); };
w.SettlementUI.pick(ob.id);
const html = w.document.getElementById('module-content').innerHTML;
const txt = w.document.getElementById('module-content').textContent.replace(/\s+/g, ' ');
ok('ekran wyrenderowany', html.includes('Model budynku') && html.includes('Rozliczenie od'));
ok('nie pobiera temperatur, gdy są kompletne', fetched === 0, fetched);
// PDF podaje a i b zaokrąglone (8 i 7); dokładna regresja daje a = 7,97, b = 7,003
ok('model: a ≈ 8 i b ≈ 7 (jak w PDF po zaokrągleniu)', txt.includes('7,97 GJ/dobę') && txt.includes('7,003 GJ/SD'), (txt.match(/Qbez = [^R]{0,80}/) || [])[0]);
const num = s => Number(String(s).replace(/\s/g, '').replace(/\u00a0/g, '').replace(',', '.').replace('%', ''));
const rowCells = start => { const tr = [...w.document.querySelectorAll('#module-content tr')].find(r => r.cells[0] && r.cells[0].textContent.trim().startsWith(start)); return tr ? [...tr.cells].map(c => c.textContent.trim()) : null; };
const season = () => { const c = rowCells('Sezon 2025/26'); return c ? num(c[3]) : null; };
ok('model przyjęty, R² 0,977', txt.includes('model przyjęty') && txt.includes('R² 0,977'));
const jan = rowCells('01.01.2026');
ok('styczeń 2026: Qbez ≈ 4 588 GJ, ΔQ ≈ 1 376 GJ, 30,0 % (PDF)', jan && Math.abs(num(jan[3]) - 4588) < 2 && Math.abs(num(jan[5]) - 1376) < 2 && jan[6] === '30,0 %', jan && jan.join(' | '));
const dq0 = season();
ok('sezon 2025/26: ΣΔQ ≈ 7 161 GJ (PDF, ±0,5 %)', dq0 != null && Math.abs(dq0 - 7161) / 7161 < 0.005, dq0);
const sc = rowCells('Sezon 2025/26');
ok('sezon: 30,0 %, wyrównanie 0', sc && sc[4] === '30,0 %' && num(sc[8]) === 0, sc && sc.join(' | '));
ok('sezon: należność ≈ 286 440 zł (PDF, ±0,1 %)', sc && Math.abs(num(sc[7]) - 286440) / 286440 < 0.001, sc && sc[7]);

// zamrożenie modelu + zmiana faktury referencyjnej nie zmienia rozliczenia
w.SettlementUI.freeze();
const fr = w.ObjectsModule.find(ob.id).settlement.frozen;
ok('model zamrożony w obiekcie', fr && Math.abs(fr.a - 8) < 0.1 && Math.abs(fr.b - 7) < 0.01, JSON.stringify(fr));
const r1 = w.ReadingsModule.getAll().find(r => r.invoiceNumber === 'FV/4');
w.ReadingsModule.update(r1.id, { value: 9999 });
w.SettlementUI.pick(ob.id);
const txt2 = w.document.getElementById('module-content').textContent.replace(/\s+/g, ' ');
ok('po zamrożeniu: zmiana faktury ref. nie zmienia ΣΔQ', season() === dq0, season() + ' vs ' + dq0);

// metoda TYM (proporcja) — po odmrożeniu
w.ObjectsModule.update(ob.id, { settlement: Object.assign({}, w.ObjectsModule.find(ob.id).settlement, { frozen: null }) });
w.ReadingsModule.update(r1.id, { value: 5000 });
w.SettlementUI.set('method', 'TYM');
const txt3 = w.document.getElementById('module-content').textContent.replace(/\s+/g, ' ');
ok('TYM: wzór proporcji', txt3.includes('Qbez = 7,500 GJ × SD'), (txt3.match(/Qbez = [^R]{0,40}/) || [])[0]);

// obłożenie: kolumna wejściowa pojawia się
w.SettlementUI.set('method', 'IPMVP_C');
w.SettlementUI.flag('occupancy', true);
const html4 = w.document.getElementById('module-content').innerHTML;
ok('korekta obłożenia: kolumna „Obł. [%]”', html4.includes('Obł. [%]'));
ok('korekta obłożenia bez danych: komunikat o brakach', html4.includes('za mało faktur'));

// brak temperatur → próba pobrania
w.ObjectsModule.update(ob.id, { settlement: Object.assign({}, w.ObjectsModule.find(ob.id).settlement, { temps: {} }) });
fetched = 0; w.SettlementUI.pick(ob.id);
ok('brak temperatur → automatyczne pobieranie', fetched >= 1, fetched);

console.log('\n' + pass + ' ✓  ' + fail + ' ✗');
setTimeout(() => process.exit(fail ? 1 : 0), 50);
