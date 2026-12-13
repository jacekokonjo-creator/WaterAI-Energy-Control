/* forHeat: agregacja odczytów 10-min do miesięcznych odczytów REMOTE (GJ)
   i idempotentny plan zapisu. Logika z supabase/functions/forheat-sync/agregacja.mjs
   — ta sama, którą wykonuje funkcja Edge. Bez sieci i bez bazy. */
const path = require('path');

let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (x !== undefined ? '  → ' + x : '')); } };
const section = t => console.log('\n── ' + t + ' ' + '─'.repeat(Math.max(0, 56 - t.length)));
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

(async () => {
  const A = await import(path.join(__dirname, '../supabase/functions/forheat-sync/agregacja.mjs'));
  const TZ = 'Europe/Warsaw';
  const NOW = Date.parse('2026-12-13T12:00:00Z');

  // Generator: próbki co 10 min, stała moc kW, licznik w MJ od dużej wartości startowej (~2^34).
  function gen(fromIso, toIso, kW, start = 2 ** 34, skip = () => false) {
    const out = []; let c = start;
    for (let t = Date.parse(fromIso); t < Date.parse(toIso); t += 600000) {
      if (!skip(t)) out.push({ readTime: new Date(t).toISOString(), heatConsumption: c, tOutdoor: 2 });
      c += kW * 600 / 1000;   // kW·s = kJ → MJ
    }
    return out;
  }

  section('1. Czas i strefa');
  ok('readTime z Z', A.parseReadTime('2026-11-01T00:00:00Z') === Date.parse('2026-11-01T00:00:00Z'));
  ok('readTime bez strefy = Warszawa (zima, UTC+1)', A.parseReadTime('2026-11-01 01:00:00', TZ) === Date.parse('2026-11-01T00:00:00Z'));
  ok('readTime bez strefy = Warszawa (lato, UTC+2)', A.parseReadTime('2026-07-01T02:00', TZ) === Date.parse('2026-07-01T00:00:00Z'));
  ok('readTime w sekundach epoki', A.parseReadTime(1793491200) === 1793491200000);
  const [s10, e10] = A.monthRange('2026-10', TZ);
  ok('październik 2026 ma 31 dni + 1 h (zmiana czasu)', e10 - s10 === (31 * 24 + 1) * 3600000, (e10 - s10) / 3600000);
  ok('granica miesiąca wg Warszawy', A.monthKey(Date.parse('2026-11-30T23:30:00Z'), TZ) === '2026-12');

  section('2. Zużycie miesięczne');
  // 100 kW stale przez cały listopad (Warszawa) = 100 · 30 · 24 · 3600 kJ = 259,2 GJ
  const nov = gen('2026-10-31T23:00:00Z', '2026-12-01T00:00:00Z', 100);
  const m = A.monthlyFromSamples(A.normalizeSamples(nov, { tz: TZ }), { tz: TZ, nowMs: NOW });
  const mNov = m.find(x => x.month === '2026-11');
  ok('listopad: 259,2 GJ przy 100 kW (MJ→GJ)', mNov && near(mNov.consumptionGJ, 259.2, 0.02), mNov && mNov.consumptionGJ);
  ok('listopad: pokrycie 100%', mNov && mNov.coverage === 1, mNov && mNov.coverage);
  ok('listopad: miesiąc zamknięty i ok', mNov && mNov.ok);
  ok('grudzień (niezamknięty) nie jest ok', m.filter(x => x.month === '2026-12').every(x => !x.ok));

  // dziura 4 dni (~13%) → pokrycie < 90% → miesiąc odrzucony, ale zużycie przez dziurę policzone
  const hole = gen('2026-10-31T23:00:00Z', '2026-12-01T00:00:00Z', 100, 2 ** 34,
    t => t >= Date.parse('2026-11-10T00:00:00Z') && t < Date.parse('2026-11-14T00:00:00Z'));
  const mh = A.monthlyFromSamples(A.normalizeSamples(hole, { tz: TZ }), { tz: TZ, nowMs: NOW }).find(x => x.month === '2026-11');
  ok('dziura 4 dni: pokrycie < 90% → odrzucony', mh && !mh.ok && /pokrycie/.test(mh.reason), mh && mh.reason);
  ok('dziura 4 dni: przyrost licznika przez dziurę nie ginie', mh && near(mh.consumptionGJ, 259.2, 0.02), mh && mh.consumptionGJ);

  // dziura przez granicę miesięcy → przyrost dzielony proporcjonalnie do czasu
  const cross = gen('2026-10-25T00:00:00Z', '2026-11-05T00:00:00Z', 100, 0,
    t => t > Date.parse('2026-10-31T11:00:00Z') && t < Date.parse('2026-11-01T11:00:00Z'));
  const mc = A.monthlyFromSamples(A.normalizeSamples(cross, { tz: TZ }), { tz: TZ, nowMs: NOW });
  const total = mc.reduce((s, x) => s + x.consumptionGJ, 0);
  const expOct = 100 * ((Date.parse('2026-10-31T23:00:00Z') - Date.parse('2026-10-25T00:00:00Z')) / 1000) / 1e6;
  ok('przez granicę: suma zachowana', near(total, 100 * 11 * 86400 / 1e6 - 0.06, 0.01), total);
  ok('przez granicę: październik dostaje swoją część', near(mc.find(x => x.month === '2026-10').consumptionGJ, expOct, 0.01));

  // wymiana licznika (spadek do 0) i skok (Śrem: nierealne GJ)
  const swap = gen('2026-10-31T23:00:00Z', '2026-11-15T00:00:00Z', 100).concat(gen('2026-11-15T00:00:00Z', '2026-12-01T00:00:00Z', 100, 0));
  swap[3000].heatConsumption += 6867000;   // +6 867 GJ w 10 min
  const ms = A.monthlyFromSamples(A.normalizeSamples(swap, { tz: TZ }), { tz: TZ, nowMs: NOW }).find(x => x.month === '2026-11');
  ok('wymiana licznika: spadek pominięty i policzony', ms.resets >= 1, ms.resets);
  ok('skok 6 867 GJ odrzucony (> 5 MW)', ms.spikes >= 1 && ms.consumptionGJ < 300, ms.consumptionGJ);
  ok('nieznana jednostka = błąd, nie cicha pomyłka', (() => { try { A.monthlyFromSamples([], { unit: 'kcal' }); return false; } catch (e) { return true; } })());
  ok('próbka bez licznika (null) pominięta', A.normalizeSamples([{ readTime: '2026-11-01T00:00:00Z', heatConsumption: null }]).length === 0);
  ok('duplikat czasu liczony raz', A.normalizeSamples([nov[0], nov[0], nov[1]]).length === 2);

  section('3. Odczyt Control i idempotentny zapis');
  const obj = { id: 1781618370172, clientId: 1781613273736, name: 'Obiekt F', currency: 'PLN' };
  const rec = A.buildReading({ object: obj, installationId: 'FH-7', agg: mNov, importedAt: '2026-12-13T02:00:00Z' });
  ok('odczyt REMOTE / CONSUMPTION / GJ / HEAT', rec.dataSource === 'REMOTE' && rec.valueType === 'CONSUMPTION' && rec.unit === 'GJ' && rec.medium === 'HEAT');
  ok('okres 2026-11-01 … 2026-11-30', rec.periodFrom === '2026-11-01' && rec.periodTo === '2026-11-30');
  ok('importKey stały', rec.importKey === 'forheat:FH-7:2026-11');
  ok('id stałe dla klucza i poza zakresem Date.now()', rec.id === A.legacyIdFromKey('forheat:FH-7:2026-11') && rec.id >= 9e14 && Number.isSafeInteger(rec.id), rec.id);
  ok('różne klucze → różne id', A.legacyIdFromKey('forheat:FH-7:2026-10') !== rec.id);

  let p = A.planWrites([], [rec]);
  ok('pusta baza → nowy', p.insert.length === 1);
  p = A.planWrites([{ id: 'u1', data: rec }], [rec]);
  ok('drugie uruchomienie → bez zmian (brak duplikatu)', p.insert.length === 0 && p.unchanged.length === 1);
  p = A.planWrites([{ id: 'u1', data: rec }], [{ ...rec, value: 260.1 }]);
  ok('dosłane dane → aktualizacja naszego rekordu, to samo id', p.update.length === 1 && p.update[0].reading.id === rec.id);
  const manual = { id: 'u2', data: { id: 123, objectId: obj.id, dataSource: 'REMOTE', periodFrom: '2026-11-01', value: 250 } };
  p = A.planWrites([manual], [rec]);
  ok('import ręczny z 6/7.12 za ten miesiąc → pominięty, nic nie nadpisane', p.insert.length === 0 && p.update.length === 0 && p.skipped.length === 1);
  const foreign = { id: 'u3', data: { ...rec, importSource: 'inny' } };
  p = A.planWrites([foreign], [{ ...rec, value: 1 }]);
  ok('cudzy rekord z tym kluczem → nie ruszamy', p.update.length === 0 && p.skipped.length === 1);
  const invoice = { id: 'u4', data: { id: 5, objectId: obj.id, dataSource: 'INVOICE', periodFrom: '2026-11-01', value: 240 } };
  p = A.planWrites([invoice], [rec]);
  ok('odczyt z faktury nie blokuje REMOTE', p.insert.length === 1);

  console.log('\n' + (fail ? '✗' : '✓') + ' forHeat: ' + pass + ' ok, ' + fail + ' błędów');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
