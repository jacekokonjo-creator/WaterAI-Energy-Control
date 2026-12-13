// ─────────────────────────────────────────────────────────────────────────
// forheat-sync / agregacja.mjs — czysta logika (bez sieci i bez bazy)
//
// Zamienia odczyty 10-minutowe forHeat (licznik narastający heatConsumption)
// na miesięczne odczyty REMOTE w GJ, tak jak ręczny import z 6/7.12.2026:
// do Control trafiają tylko miesiące zamknięte z pokryciem danych ≥ 90%.
//
// Plik jest ESM bez zależności: importuje go funkcja Edge (Deno) i testy
// w Node (test/t_forheat.js). Założenia, które forHeat ma jeszcze potwierdzić
// (lista pytań w wymaganiach dla Pollub), są parametrami, nie stałymi:
//   • jednostka heatConsumption  → opts.unit ('MJ' domyślnie, wychodzi MJ),
//   • strefa czasowa readTime    → opts.tz dla czasu bez strefy,
//   • wymiany/przerwy licznika   → spadek licznika = wymiana (pomijamy krok),
//   • skoki (np. Śrem 6 867 GJ)  → opts.maxPowerKW odrzuca nierealne przyrosty.
// ─────────────────────────────────────────────────────────────────────────

export const UNIT_TO_GJ = { MJ: 0.001, GJ: 1, kWh: 0.0036, MWh: 3.6 };
export const SAMPLE_MS = 10 * 60 * 1000;
export const DEFAULTS = {
  tz: 'Europe/Warsaw',
  unit: 'MJ',
  minCoverage: 0.9,
  maxPowerKW: 5000,   // 5 MW: więcej niż ma którakolwiek instalacja WaterAI
};

// ── Czas ────────────────────────────────────────────────────────────────────

const _fmt = {};
function _parts(ms, tz) {
  const f = _fmt[tz] || (_fmt[tz] = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }));
  const p = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** Przesunięcie strefy (ms) w chwili ms: czas lokalny − UTC. */
export function tzOffsetMs(ms, tz) {
  const p = _parts(ms, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Czas lokalny (rok, miesiąc 1–12, …) w strefie tz → ms UTC. */
export function localToUtcMs(y, mo, d, h, mi, s, tz) {
  const naive = Date.UTC(y, mo - 1, d, h || 0, mi || 0, s || 0);
  let utc = naive - tzOffsetMs(naive, tz);
  utc = naive - tzOffsetMs(utc, tz);   // druga iteracja: poprawne przy zmianie czasu
  return utc;
}

/** readTime z forHeat → ms UTC. Czas bez strefy traktujemy jako lokalny w tz. */
export function parseReadTime(v, tz = DEFAULTS.tz) {
  if (typeof v === 'number' && isFinite(v)) return v < 1e11 ? v * 1000 : v;   // sekundy lub ms
  if (typeof v !== 'string' || !v.trim()) return NaN;
  const s = v.trim();
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) return Date.parse(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return NaN;
  return localToUtcMs(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] || 0), tz);
}

export function monthKey(ms, tz = DEFAULTS.tz) {
  const p = _parts(ms, tz);
  return p.y + '-' + String(p.mo).padStart(2, '0');
}

/** [start, koniec) miesiąca 'YYYY-MM' w strefie tz, w ms UTC. */
export function monthRange(key, tz = DEFAULTS.tz) {
  const [y, mo] = key.split('-').map(Number);
  const start = localToUtcMs(y, mo, 1, 0, 0, 0, tz);
  const end = mo === 12 ? localToUtcMs(y + 1, 1, 1, 0, 0, 0, tz) : localToUtcMs(y, mo + 1, 1, 0, 0, 0, tz);
  return [start, end];
}

function _lastDay(key) {
  const [y, mo] = key.split('-').map(Number);
  return new Date(Date.UTC(y, mo, 0)).getUTCDate();
}

// ── Próbki ──────────────────────────────────────────────────────────────────

/**
 * Surowe odczyty → [{ t, counter, tOutdoor }] posortowane, bez duplikatów czasu
 * i bez wierszy bez licznika. Rozpoznaje nazwy pól z API (readTime,
 * heatConsumption, tOutdoor) i z tabeli forheat_samples (read_time, …).
 */
export function normalizeSamples(raw, opts = {}) {
  const tz = opts.tz || DEFAULTS.tz;
  const byT = new Map();
  for (const r of raw || []) {
    if (!r) continue;
    const t = parseReadTime(r.readTime ?? r.read_time ?? r.t, tz);   // t: już ms
    const cv = r.heatConsumption ?? r.heat_consumption ?? r.counter;
    const c = cv == null || cv === '' ? NaN : Number(cv);
    if (!isFinite(t) || !isFinite(c)) continue;
    const to = r.tOutdoor ?? r.t_outdoor ?? r.tOutdoorC;
    byT.set(t, { t, counter: c, tOutdoor: to == null || to === '' ? null : Number(to), src: r });
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}

// ── Agregacja miesięczna ────────────────────────────────────────────────────

/**
 * Próbki jednej instalacji → zużycie miesięczne.
 * Zużycie = suma dodatnich przyrostów licznika między kolejnymi próbkami.
 * Przyrost przechodzący przez granicę miesiąca dzielimy proporcjonalnie
 * do czasu. Spadek licznika = wymiana/przepełnienie: krok pomijamy i liczymy.
 * Przyrost oznaczający moc > maxPowerKW: krok pomijamy jako skok.
 *
 * @returns {Array<{month, consumptionGJ, samples, expected, coverage,
 *   complete, resets, spikes, tOutdoorAvg, ok, reason}>}
 */
export function monthlyFromSamples(samples, opts = {}) {
  const tz = opts.tz || DEFAULTS.tz;
  const toGJ = UNIT_TO_GJ[opts.unit || DEFAULTS.unit];
  if (!toGJ) throw new Error('Nieznana jednostka heatConsumption: ' + opts.unit);
  const minCoverage = opts.minCoverage ?? DEFAULTS.minCoverage;
  const maxPowerKW = opts.maxPowerKW ?? DEFAULTS.maxPowerKW;
  const nowMs = opts.nowMs ?? Date.now();

  const M = new Map();
  const get = (key) => {
    if (!M.has(key)) M.set(key, { month: key, gj: 0, samples: 0, resets: 0, spikes: 0, tSum: 0, tN: 0 });
    return M.get(key);
  };

  for (const s of samples) {
    const b = get(monthKey(s.t, tz));
    b.samples++;
    if (s.tOutdoor != null && isFinite(s.tOutdoor)) { b.tSum += s.tOutdoor; b.tN++; }
  }

  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], z = samples[i];
    const dGJ = (z.counter - a.counter) * toGJ;
    const dt = z.t - a.t;
    if (dGJ < 0) { get(monthKey(z.t, tz)).resets++; continue; }
    if (dGJ === 0) continue;
    const kW = (dGJ * 1e6) / (dt / 1000);   // GJ → kJ… 1 GJ/s = 1e6 kW
    if (maxPowerKW && kW > maxPowerKW) { get(monthKey(z.t, tz)).spikes++; continue; }
    // podział przez granice miesięcy
    let from = a.t;
    while (from < z.t) {
      const key = monthKey(from, tz);
      const end = Math.min(monthRange(key, tz)[1], z.t);
      get(key).gj += dGJ * (end - from) / dt;
      from = end;
    }
  }

  return [...M.values()].sort((x, y) => x.month.localeCompare(y.month)).map((b) => {
    const [start, end] = monthRange(b.month, tz);
    const expected = Math.round((end - start) / SAMPLE_MS);
    const coverage = expected ? Math.min(1, b.samples / expected) : 0;
    const complete = end <= nowMs;
    let reason = '';
    if (!complete) reason = 'miesiąc niezamknięty';
    else if (coverage < minCoverage) reason = 'pokrycie ' + (coverage * 100).toFixed(1) + '% < ' + (minCoverage * 100) + '%';
    return {
      month: b.month,
      consumptionGJ: Math.round(b.gj * 1000) / 1000,
      samples: b.samples, expected,
      coverage: Math.round(coverage * 10000) / 10000,
      complete, resets: b.resets, spikes: b.spikes,
      tOutdoorAvg: b.tN ? Math.round((b.tSum / b.tN) * 10) / 10 : null,
      ok: !reason, reason,
    };
  });
}

// ── Odczyty Control ─────────────────────────────────────────────────────────

export function importKey(installationId, month) {
  return 'forheat:' + String(installationId) + ':' + month;
}

/** Stałe id liczbowe z klucza (FNV-1a) — 9xx…: poza zakresem id z Date.now(). */
export function legacyIdFromKey(key) {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) { h ^= key.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  let h2 = 0;
  for (let i = key.length - 1; i >= 0; i--) { h2 = (Math.imul(h2, 31) + key.charCodeAt(i)) >>> 0; }
  return 9e14 + (h % 1e6) * 1e8 + (h2 % 1e8);
}

/** Miesiąc → rekord `readings.data` (kształt jak z formularza „Pomiary”). */
export function buildReading({ object, installationId, agg, importedAt }) {
  const key = importKey(installationId, agg.month);
  const periodTo = agg.month + '-' + String(_lastDay(agg.month)).padStart(2, '0');
  const pct = (agg.coverage * 100).toFixed(1).replace('.', ',');
  const warn = [];
  if (agg.resets) warn.push('spadki licznika: ' + agg.resets);
  if (agg.spikes) warn.push('odrzucone skoki: ' + agg.spikes);
  return {
    id: legacyIdFromKey(key),
    clientId: object.clientId,
    objectId: object.id,
    readingDate: periodTo,
    periodFrom: agg.month + '-01',
    periodTo,
    dataSource: 'REMOTE',
    valueType: 'CONSUMPTION',
    value: agg.consumptionGJ,
    unit: 'GJ',
    medium: 'HEAT',
    supplier: 'forHeat',
    invoiceNumber: '',
    energyValue: null, energyUnit: 'kWh',
    costNet: null, vatRate: null, costGross: null, unitCost: null,
    currency: object.currency || 'PLN',
    invoiceItems: [], attachments: [],
    performedBy: 'forHeat (automat)',
    note: 'forHeat, instalacja ' + installationId + ', pokrycie ' + pct + '%' + (warn.length ? '; ' + warn.join(', ') : ''),
    importKey: key,
    importSource: 'forheat-sync',
    importedAt: importedAt || new Date().toISOString(),
    coverage: agg.coverage,
    tOutdoorAvg: agg.tOutdoorAvg,
  };
}

/**
 * Plan zapisu (idempotentny). Niczego nie usuwa i nie zmienia odczytów
 * wpisanych ręcznie ani przez wcześniejszy import ręczny:
 *   • ten sam importKey, wartość bez zmian       → 'bez zmian'
 *   • ten sam importKey, inna wartość (dosłane dane) → 'aktualizacja' (tylko nasze rekordy)
 *   • obiekt ma już odczyt REMOTE za ten miesiąc bez importKey → 'pominięty (jest ręczny)'
 *   • inaczej                                   → 'nowy'
 */
export function planWrites(existing, candidates) {
  const byKey = new Map();
  const manual = new Set();
  for (const e of existing || []) {
    const d = e.data || e;
    if (d.importKey) byKey.set(d.importKey, e);
    else if (d.dataSource === 'REMOTE' && d.periodFrom) manual.add(String(d.objectId) + '|' + String(d.periodFrom).slice(0, 7));
  }
  /** @type {{ insert: any[], update: any[], unchanged: any[], skipped: any[] }} */
  const out = { insert: [], update: [], unchanged: [], skipped: [] };
  for (const c of candidates) {
    const hit = byKey.get(c.importKey);
    if (hit) {
      const d = hit.data || hit;
      if (d.importSource !== 'forheat-sync') { out.skipped.push({ reading: c, why: 'klucz zajęty przez inny zapis' }); continue; }
      if (Number(d.value) === Number(c.value) && Number(d.coverage) === Number(c.coverage)) { out.unchanged.push(c); continue; }
      out.update.push({ rowId: hit.id && hit.data ? hit.id : null, reading: { ...c, id: d.id, importedAt: d.importedAt, updatedAt: c.importedAt } });
      continue;
    }
    if (manual.has(String(c.objectId) + '|' + c.periodFrom.slice(0, 7))) { out.skipped.push({ reading: c, why: 'jest odczyt REMOTE z importu ręcznego' }); continue; }
    out.insert.push(c);
  }
  return out;
}
