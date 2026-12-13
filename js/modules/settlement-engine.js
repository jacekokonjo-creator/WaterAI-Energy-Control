// WaterAI Energy Control
// Settlement Engine v1.0.0 — silnik rozliczeń (czyste funkcje, bez DOM)
//
// Metody (wybór na obiekcie, zob. settlement.js):
//   • IPMVP_C — model budynku z faktur okresu referencyjnego (licznik główny):
//               Q = n·(a + b·s + c₁·o₁ + c₂·o₂),  s = SD/n
//   • IPMVP_B — ta sama matematyka, dane z licznika WaterAI / podlicznika
//   • TYM     — proporcja stopniodni (odpowiednik dotychczasowej korekty TYM):
//               Qbez = ΣQ_ref / ΣSD_ref × SD
// Korekty opcjonalne (obłożenie, intensywność) wchodzą do modelu jako zmienne
// dodatkowe o₁, o₂ (IPMVP opcja C, slajd 14 metodyki).
//
// Stopniodni liczone DOBOWO: SD doby = max(0; Ti − td) (slajdy 4–5 metodyki).
// Jakość modelu: R², CV(RMSE) i NMBE wg ASHRAE Guideline 14 (R² ≥ 0,75, CV ≤ 15 %).
//
// Plik ładuje się w przeglądarce (window.SettlementEngine) i w node (module.exports)
// — testy: test/t_settlement.js.

(function (root) {
  'use strict';

  const DAY = 86400000;

  function isoToUtc(iso) {
    const p = String(iso || '').slice(0, 10).split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return NaN;
    return Date.UTC(p[0], p[1] - 1, p[2]);
  }
  function utcToIso(t) { return new Date(t).toISOString().slice(0, 10); }

  // Liczba dób okresu faktury (włącznie z obiema datami).
  function daysBetween(from, to) {
    const a = isoToUtc(from), b = isoToUtc(to);
    if (isNaN(a) || isNaN(b) || b < a) return 0;
    return Math.round((b - a) / DAY) + 1;
  }

  // Stopniodni okresu: suma max(0; Ti + ΔTi − td) po dobach. temps: { 'YYYY-MM-DD': td }
  function degreeDays(temps, from, to, ti, dTi) {
    const a = isoToUtc(from), b = isoToUtc(to);
    const base = Number(ti) + Number(dTi || 0);
    let sd = 0, n = 0, missing = [];
    if (isNaN(a) || isNaN(b) || b < a) return { sd: 0, n: 0, missing: [] };
    for (let t = a; t <= b; t += DAY) {
      const d = utcToIso(t);
      n++;
      const td = temps ? temps[d] : undefined;
      if (td === undefined || td === null || isNaN(Number(td))) { missing.push(d); continue; }
      sd += Math.max(0, base - Number(td));
    }
    return { sd, n, missing };
  }

  // ── Najmniejsze kwadraty dla q = β₀ + β₁x₁ + … (eliminacja Gaussa) ──────
  function solve(A, y) {
    const n = A.length, M = A.map((r, i) => r.concat([y[i]]));
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((r, i) => r[n] / r[i]);
  }
  function invert(A) {
    const n = A.length, inv = [];
    for (let j = 0; j < n; j++) {
      const e = A.map((_, i) => (i === j ? 1 : 0));
      const col = solve(A, e);
      if (!col) return null;
      inv.push(col);
    }
    return A.map((_, i) => inv.map(col => col[i]));
  }

  // rows: [{ n, sd, q (zużycie okresu), extra: [o1, o2…] }]
  // Zwraca współczynniki a, b, c[] (per doba) i statystyki jakości na poziomie Q okresu.
  function fitModel(rows, extraCount) {
    const k = Number(extraCount || 0);
    const pts = rows.filter(r => r.n > 0 && isFinite(r.q) && isFinite(r.sd) &&
      (k === 0 || (Array.isArray(r.extra) && r.extra.slice(0, k).every(v => v !== null && v !== '' && isFinite(Number(v))))));
    const p = 2 + k;
    if (pts.length < p + 1) return { ok: false, reason: 'za mało faktur w okresie referencyjnym (potrzeba co najmniej ' + (p + 1) + ')', N: pts.length };

    const X = pts.map(r => [1, r.sd / r.n].concat((r.extra || []).slice(0, k).map(Number)));
    const y = pts.map(r => r.q / r.n);
    const XtX = Array.from({ length: p }, (_, i) => Array.from({ length: p }, (_, j) => X.reduce((s, x) => s + x[i] * x[j], 0)));
    const Xty = Array.from({ length: p }, (_, i) => X.reduce((s, x, r) => s + x[i] * y[r], 0));
    const beta = solve(XtX, Xty);
    if (!beta) return { ok: false, reason: 'dane referencyjne nie pozwalają wyznaczyć modelu (np. identyczne stopniodni we wszystkich fakturach)', N: pts.length };

    const N = pts.length;
    const Qm = pts.map((r, i) => r.n * X[i].reduce((s, x, j) => s + x * beta[j], 0));
    const Q = pts.map(r => r.q);
    const Qmean = Q.reduce((s, v) => s + v, 0) / N;
    const ssRes = Q.reduce((s, v, i) => s + (v - Qm[i]) ** 2, 0);
    const ssTot = Q.reduce((s, v) => s + (v - Qmean) ** 2, 0);
    const r2 = ssTot > 0 ? 1 - ssRes / ssTot : 0;
    const cv = (N > p && Qmean !== 0) ? Math.sqrt(ssRes / (N - p)) / Qmean : null;
    const nmbe = Qmean !== 0 ? Q.reduce((s, v, i) => s + (v - Qm[i]), 0) / (N * Qmean) : null;

    // t-statystyki współczynników (na poziomie dobowym q)
    const qm = X.map(x => x.reduce((s, v, j) => s + v * beta[j], 0));
    const s2 = N > p ? y.reduce((s, v, i) => s + (v - qm[i]) ** 2, 0) / (N - p) : 0;
    const inv = invert(XtX);
    const t = inv ? beta.map((b, i) => { const se = Math.sqrt(Math.max(0, s2 * inv[i][i])); return se > 0 ? b / se : null; }) : beta.map(() => null);

    return {
      ok: true, N,
      a: beta[0], b: beta[1], c: beta.slice(2),
      tA: t[0], tB: t[1], tC: t.slice(2),
      r2, cv, nmbe,
      fitted: pts.map((r, i) => ({ ...r, qm: Qm[i], diff: r.q - Qm[i] }))
    };
  }

  const THRESHOLDS = { r2: 0.75, cv: 0.15, nmbe: 0.05 };
  function quality(m) {
    if (!m || !m.ok) return { ok: false, notes: [m && m.reason || 'brak modelu'] };
    const notes = [];
    if (m.r2 < THRESHOLDS.r2) notes.push('R² < 0,75');
    if (m.cv != null && m.cv > THRESHOLDS.cv) notes.push('CV > 15 %');
    if (m.nmbe != null && Math.abs(m.nmbe) > THRESHOLDS.nmbe) notes.push('|NMBE| > 5 %');
    if (m.b != null && m.b <= 0) notes.push('część pogodowa b ≤ 0');
    return { ok: notes.length === 0, notes };
  }

  // Zużycie bez WaterAI dla jednego okresu.
  function baseline(model, method, row) {
    if (method === 'TYM') {
      return model.ratio != null ? model.ratio * row.sd : null;
    }
    const extra = (model.c || []).reduce((s, c, i) => s + c * Number((row.extra || [])[i] || 0), 0);
    return row.n * (model.a + model.b * (row.sd / row.n) + extra);
  }

  // Model proporcji (TYM): ΣQ / ΣSD okresu referencyjnego. R² i CV liczone tak samo,
  // żeby było widać, jak proporcja odtwarza faktury referencyjne.
  function fitRatio(rows) {
    const pts = rows.filter(r => r.n > 0 && isFinite(r.q) && r.sd > 0);
    if (pts.length < 1) return { ok: false, reason: 'brak faktur referencyjnych ze stopniodniami', N: 0 };
    const sQ = pts.reduce((s, r) => s + r.q, 0), sSD = pts.reduce((s, r) => s + r.sd, 0);
    const ratio = sQ / sSD;
    const N = pts.length, Qmean = sQ / N;
    const Qm = pts.map(r => ratio * r.sd);
    const ssRes = pts.reduce((s, r, i) => s + (r.q - Qm[i]) ** 2, 0);
    const ssTot = pts.reduce((s, r) => s + (r.q - Qmean) ** 2, 0);
    return {
      ok: true, N, ratio, a: 0, b: null, c: [],
      r2: ssTot > 0 ? 1 - ssRes / ssTot : 0,
      cv: N > 1 ? Math.sqrt(ssRes / (N - 1)) / Qmean : null,
      nmbe: 0,
      fitted: pts.map((r, i) => ({ ...r, qm: Qm[i], diff: r.q - Qm[i] }))
    };
  }

  // Wybór Ti 18–22 °C wg najwyższego R² (slajd 13). Przy różnicy < 0,001 zostaje 20 °C.
  function chooseTi(buildRows, extraCount) {
    const out = [];
    for (let ti = 18; ti <= 22; ti++) {
      const m = fitModel(buildRows(ti), extraCount);
      out.push({ ti, r2: m.ok ? m.r2 : null, model: m });
    }
    const valid = out.filter(o => o.r2 != null);
    if (!valid.length) return { ti: 20, table: out };
    const best = valid.reduce((p, o) => (o.r2 > p.r2 ? o : p));
    const at20 = out.find(o => o.ti === 20);
    const ti = (at20 && at20.r2 != null && best.r2 - at20.r2 < 0.001) ? 20 : best.ti;
    return { ti, table: out };
  }

  // Sezon grzewczy: VII–VI → „2025/26”.
  function seasonOf(iso) {
    const y = Number(String(iso).slice(0, 4)), m = Number(String(iso).slice(5, 7));
    const start = m >= 7 ? y : y - 1;
    return start + '/' + String((start + 1) % 100).padStart(2, '0');
  }

  // Rozliczenie okresów: rows [{ n, sd, q, price, extra }], share u (0–1).
  function settle(model, method, rows, share) {
    const u = Number(share || 0);
    const lines = rows.map(r => {
      const qbez = baseline(model, method, r);
      const dq = qbez != null ? qbez - r.q : null;
      const pct = qbez ? dq / qbez : null;
      const value = (dq != null && r.price != null) ? dq * r.price : null;
      const advance = (dq != null && r.price != null) ? Math.max(0, dq) * r.price * u : null;
      return { ...r, qbez, dq, pct, value, advance };
    });
    const bySeason = {};
    lines.forEach(l => {
      const k = seasonOf(l.from);
      const s = bySeason[k] || (bySeason[k] = { season: k, qbez: 0, q: 0, dq: 0, value: 0, advances: 0, priced: true });
      if (l.qbez != null) { s.qbez += l.qbez; s.q += l.q; s.dq += l.dq; }
      if (l.value != null) s.value += l.value; else s.priced = false;
      if (l.advance != null) s.advances += l.advance;
    });
    Object.values(bySeason).forEach(s => {
      s.pct = s.qbez ? s.dq / s.qbez : null;
      s.due = Math.max(0, s.value) * u;      // należność roczna (minusy miesięcy się odejmują)
      s.balance = s.due - s.advances;         // + dopłata, − zwrot
    });
    return { lines, seasons: Object.values(bySeason).sort((a, b) => a.season.localeCompare(b.season)) };
  }

  const ENERGY_TO_KWH = { kWh: 1, MWh: 1000, GJ: 1e9 / 3.6e6, Gcal: 1163 };
  function convert(value, from, to) {
    if (from === to) return value;
    const a = ENERGY_TO_KWH[from], b = ENERGY_TO_KWH[to];
    if (!a || !b) return null;
    return value * a / b;
  }

  const API = { daysBetween, degreeDays, fitModel, fitRatio, quality, baseline, chooseTi, settle, seasonOf, convert, THRESHOLDS, ENERGY_TO_KWH };
  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.SettlementEngine = API;
})(typeof window !== 'undefined' ? window : globalThis);
