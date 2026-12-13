// ─────────────────────────────────────────────────────────────────────────
// forheat-sync — Supabase Edge Function (Deno)
//
// Pobiera z API forHeat (konto techniczne tylko do odczytu) odczyty 10-min
// instalacji WaterAI, zapisuje je w forheat_samples i z nich liczy miesięczne
// odczyty REMOTE (GJ) w tabeli readings. Tylko odczyt z forHeat — funkcja
// niczego do forHeat nie wysyła poza zapytaniami GET.
//
// DOMYŚLNIE DRY-RUN: zwraca plan (co by zapisała) i nic nie zmienia w bazie.
// Zapis dopiero z { "commit": true } w treści zapytania.
//
// Wejście (POST, JSON, wszystko opcjonalne):
//   { commit?: boolean,            // false = tylko plan
//     hours?: number,              // okno wstecz, domyślnie 48
//     from?: string, to?: string,  // zamiast hours: zakres ISO (pełna historia)
//     installations?: string[] }   // tylko te instalacje
//
// Wywołać może: harmonogram z kluczem service role albo zalogowany admin.
//
// Sekrety (wpisuje Jacek: supabase secrets set …) — NIGDY w kodzie i plikach:
//   FORHEAT_BASE_URL   — adres API od forHeat/Pollub
//   FORHEAT_TOKEN      — stały token konta technicznego (preferowany), albo
//   FORHEAT_LOGIN + FORHEAT_PASSWORD — gdy forHeat da tylko logowanie sesyjne
// Opcjonalne:
//   FORHEAT_UNIT        — jednostka heatConsumption (domyślnie MJ)
//   FORHEAT_TZ          — strefa readTime bez strefy (domyślnie Europe/Warsaw)
//   FORHEAT_MAX_POWER_KW— próg odrzucania skoków licznika (domyślnie 5000)
// SUPABASE_URL, SUPABASE_ANON_KEY i SUPABASE_SERVICE_ROLE_KEY wstrzykuje platforma.
//
// Deploy:  supabase functions deploy forheat-sync
// ─────────────────────────────────────────────────────────────────────────

import { createClient, SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';
import {
  DEFAULTS, normalizeSamples, monthlyFromSamples, monthRange, monthKey,
  buildReading, planWrites,
} from './agregacja.mjs';

const env = (k: string) => Deno.env.get(k) || '';

// ── Klient API forHeat ──────────────────────────────────────────────────────
// Ścieżki i nazwy pól to ZAŁOŻENIA z wymagań dla Pollub. Po otrzymaniu
// dokumentacji API poprawić tylko tę sekcję.

const PATHS = {
  login: '/api/auth/login',
  installations: '/api/installations',
  readings: (id: string) => `/api/installations/${encodeURIComponent(id)}/readings`,
};

type Installation = { id: string; name?: string };

class ForHeatApi {
  private token = env('FORHEAT_TOKEN');
  constructor(private base = env('FORHEAT_BASE_URL').replace(/\/+$/, '')) {
    if (!this.base) throw new Error('Brak sekretu FORHEAT_BASE_URL');
  }

  private async auth(): Promise<string> {
    if (this.token) return this.token;
    const login = env('FORHEAT_LOGIN'), password = env('FORHEAT_PASSWORD');
    if (!login || !password) throw new Error('Brak sekretu FORHEAT_TOKEN (ani FORHEAT_LOGIN/FORHEAT_PASSWORD)');
    const r = await fetch(this.base + PATHS.login, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login, password }),
    });
    if (!r.ok) throw new Error('forHeat: logowanie nieudane (HTTP ' + r.status + ')');
    const j = await r.json();
    this.token = j.token || j.accessToken || j.access_token;
    if (!this.token) throw new Error('forHeat: odpowiedź logowania bez tokenu');
    return this.token;
  }

  private async get(path: string, params: Record<string, string> = {}) {
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(url, { headers: { Authorization: 'Bearer ' + (await this.auth()), Accept: 'application/json' } });
      if (r.ok) return r.json();
      if ((r.status === 429 || r.status >= 500) && attempt < 3) {
        await new Promise((res) => setTimeout(res, 1000 * 2 ** attempt));
        continue;
      }
      // Treści odpowiedzi nie logujemy w całości (może zawierać dane konta).
      throw new Error('forHeat ' + path.split('?')[0] + ': HTTP ' + r.status);
    }
  }

  async installations(): Promise<Installation[]> {
    const j = await this.get(PATHS.installations);
    const list = Array.isArray(j) ? j : (j.items || j.data || j.installations || []);
    return list.map((x: any) => ({ id: String(x.id ?? x.installationId), name: x.name }));
  }

  async readings(id: string, fromIso: string, toIso: string): Promise<any[]> {
    const out: any[] = [];
    // Okna po 7 dni — pełna historia nie idzie jednym zapytaniem.
    const step = 7 * 24 * 3600 * 1000;
    for (let a = Date.parse(fromIso); a < Date.parse(toIso); a += step) {
      const b = Math.min(a + step, Date.parse(toIso));
      const j = await this.get(PATHS.readings(id), { from: new Date(a).toISOString(), to: new Date(b).toISOString() });
      out.push(...(Array.isArray(j) ? j : (j.items || j.data || j.readings || [])));
    }
    return out;
  }
}

// ── Pomocnicze ──────────────────────────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, null, 2), { status, headers: { 'Content-Type': 'application/json' } });

async function isAllowed(req: Request): Promise<boolean> {
  const auth = req.headers.get('Authorization') || '';
  const jwt = auth.replace(/^Bearer\s+/i, '');
  if (!jwt) return false;
  if (jwt === env('SUPABASE_SERVICE_ROLE_KEY')) return true;
  const user = createClient(env('SUPABASE_URL'), env('SUPABASE_ANON_KEY'), {
    global: { headers: { Authorization: 'Bearer ' + jwt } },
  });
  const { data, error } = await user.rpc('has_role', { r: 'admin' });
  return !error && data === true;
}

async function loadSamples(db: SupabaseClient, inst: string, fromMs: number, toMs: number) {
  const rows: any[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from('forheat_samples')
      .select('read_time, heat_consumption, t_outdoor')
      .eq('installation_id', inst)
      .gte('read_time', new Date(fromMs).toISOString())
      .lt('read_time', new Date(toMs).toISOString())
      .order('read_time').range(off, off + 999);
    if (error) throw error;
    rows.push(...data);
    if (data.length < 1000) break;
  }
  return rows;
}

// ── Główna funkcja ──────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Tylko POST' }, 405);
  if (!(await isAllowed(req))) return json({ error: 'Brak uprawnień' }, 403);

  const body = await req.json().catch(() => ({}));
  const commit = body.commit === true;
  const tz = env('FORHEAT_TZ') || DEFAULTS.tz;
  const opts = {
    tz,
    unit: env('FORHEAT_UNIT') || DEFAULTS.unit,
    maxPowerKW: Number(env('FORHEAT_MAX_POWER_KW')) || DEFAULTS.maxPowerKW,
  };
  const to = body.to ? new Date(body.to) : new Date();
  const from = body.from ? new Date(body.from) : new Date(to.getTime() - (Number(body.hours) || 48) * 3600 * 1000);

  const db = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'));
  let runId: string | null = null;
  if (commit) {
    const { data } = await db.from('forheat_sync_runs')
      .insert({ mode: 'commit', range_from: from.toISOString(), range_to: to.toISOString() }).select('id').single();
    runId = data?.id ?? null;
  }

  const summary: any = { mode: commit ? 'commit' : 'dry-run', from: from.toISOString(), to: to.toISOString(), installations: [] };
  try {
    const api = new ForHeatApi();

    // Obiekty Control powiązane z instalacjami forHeat (data.forheatInstallationId).
    const { data: objRows, error: oErr } = await db.from('objects').select('id, data').not('data->>forheatInstallationId', 'is', null);
    if (oErr) throw oErr;
    const objByInst = new Map<string, { rowId: string; data: any }>();
    for (const o of objRows || []) objByInst.set(String(o.data.forheatInstallationId), { rowId: o.id, data: o.data });

    let insts = await api.installations();
    if (Array.isArray(body.installations) && body.installations.length) {
      const want = new Set(body.installations.map(String));
      insts = insts.filter((i) => want.has(i.id));
    }

    for (const inst of insts) {
      const rep: any = { id: inst.id, name: inst.name, object: null };
      summary.installations.push(rep);
      try {
        const raw = await api.readings(inst.id, from.toISOString(), to.toISOString());
        const fresh = normalizeSamples(raw, opts);
        rep.fetched = fresh.length;
        if (!fresh.length) continue;

        if (commit) {
          const rows = fresh.map((s: any) => ({
            installation_id: inst.id, read_time: new Date(s.t).toISOString(),
            heat_consumption: s.counter, t_outdoor: s.tOutdoor, payload: s.src ?? {},
          }));
          for (let i = 0; i < rows.length; i += 500) {
            const { error } = await db.from('forheat_samples').upsert(rows.slice(i, i + 500), { onConflict: 'installation_id,read_time' });
            if (error) throw error;
          }
        }

        const obj = objByInst.get(inst.id);
        if (!obj) { rep.note = 'brak obiektu z forheatInstallationId — odczyty 10-min zapisane, miesiące pominięte'; continue; }
        rep.object = obj.data.name || obj.data.id;

        // Miesiące dotknięte nowymi danymi liczymy od nowa z pełnych danych w bazie
        // (+ świeże próbki, żeby dry-run też dał poprawny wynik).
        const ts = fresh.map((s) => s.t);
        const touched = new Set(ts.map((t) => monthKey(t, tz)));
        const first = monthRange(monthKey(Math.min(...ts), tz), tz)[0] - 3600 * 1000;  // +1 h: przyrost przez granicę
        const last = monthRange(monthKey(Math.max(...ts), tz), tz)[1];
        const stored = await loadSamples(db, inst.id, first, last);
        const merged = normalizeSamples([...stored, ...fresh.map((s) => ({ t: s.t, counter: s.counter, tOutdoor: s.tOutdoor }))], opts);
        const aggs = monthlyFromSamples(merged, opts).filter((a) => touched.has(a.month));
        rep.months = aggs.map((a) => ({ month: a.month, GJ: a.consumptionGJ, coverage: a.coverage, ok: a.ok, reason: a.reason || undefined }));

        const importedAt = new Date().toISOString();
        const candidates = aggs.filter((a) => a.ok).map((agg) =>
          buildReading({ object: obj.data, installationId: inst.id, agg, importedAt }));
        if (!candidates.length) continue;

        const { data: existing, error: rErr } = await db.from('readings').select('id, data').eq('object_id', obj.rowId);
        if (rErr) throw rErr;
        const plan = planWrites(existing || [], candidates);
        rep.plan = {
          insert: plan.insert.map((r) => r.periodFrom.slice(0, 7)),
          update: plan.update.map((u) => u.reading.periodFrom.slice(0, 7)),
          unchanged: plan.unchanged.length,
          skipped: plan.skipped.map((s) => s.reading.periodFrom.slice(0, 7) + ': ' + s.why),
        };

        if (commit) {
          for (const r of plan.insert) {
            const { error } = await db.from('readings').insert({ object_id: obj.rowId, data: r });
            // 23505 = unikalny importKey: równoległe uruchomienie już wpisało — pomijamy.
            if (error && error.code !== '23505') throw error;
          }
          for (const u of plan.update) {
            const { error } = await db.from('readings').update({ data: u.reading, updated_at: importedAt })
              .eq('object_id', obj.rowId).eq('data->>importKey', u.reading.importKey);
            if (error) throw error;
          }
        }
      } catch (e) {
        rep.error = String((e as Error).message || e);
      }
    }
  } catch (e) {
    summary.error = String((e as Error).message || e);
  }

  if (runId) {
    await db.from('forheat_sync_runs').update({ finished_at: new Date().toISOString(), summary, error: summary.error || null }).eq('id', runId);
  }
  return json(summary, summary.error ? 500 : 200);
});
