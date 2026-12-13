-- ═══════════════════════════════════════════════════════════════════════════
-- WaterAI Energy Control — migracja 011: automatyczne pobieranie z forHeat
-- Wersja: 011 · 2026-12-13
--
-- Dodaje (nic nie usuwa i nie zmienia istniejących wierszy):
--   • forheat_samples   — surowe odczyty 10-min z API forHeat (do modeli dobowych
--                         i do przeliczania miesięcy, gdy dane dochodzą z opóźnieniem),
--   • forheat_sync_runs — dziennik uruchomień funkcji forheat-sync,
--   • unikalny indeks na readings.data->>'importKey' — ten sam miesiąc
--     tej samej instalacji nie może wejść dwa razy (incydent 7.12.2026),
--   • indeks na objects.data->>'forheatInstallationId' — powiązanie obiektu
--     Control z instalacją forHeat (pole ustawia admin w danych obiektu).
--
-- Uruchomienie: Supabase → SQL Editor → wklej całość → Run. Bezpieczne do
-- ponownego uruchomienia (if not exists).
-- ═══════════════════════════════════════════════════════════════════════════

create table if not exists forheat_samples (
  installation_id  text        not null,
  read_time        timestamptz not null,
  heat_consumption double precision,          -- licznik narastający, jednostka wg API (MJ?)
  t_outdoor        double precision,
  payload          jsonb       not null default '{}'::jsonb,   -- pełny rekord z API
  fetched_at       timestamptz not null default now(),
  primary key (installation_id, read_time)
);

create table if not exists forheat_sync_runs (
  id          uuid primary key default gen_random_uuid(),
  started_at  timestamptz not null default now(),
  finished_at timestamptz,
  mode        text not null,                  -- 'dry-run' | 'commit'
  range_from  timestamptz,
  range_to    timestamptz,
  summary     jsonb not null default '{}'::jsonb,
  error       text
);

create unique index if not exists readings_import_key_uq
  on readings ((data->>'importKey'))
  where data ? 'importKey';

create index if not exists objects_forheat_inst_idx
  on objects ((data->>'forheatInstallationId'))
  where data ? 'forheatInstallationId';

-- RLS: czytają role wewnętrzne; pisze tylko funkcja (service role omija RLS).
alter table forheat_samples   enable row level security;
alter table forheat_sync_runs enable row level security;

drop policy if exists p_fhs_int_r on forheat_samples;
create policy p_fhs_int_r on forheat_samples for select using (is_internal());

drop policy if exists p_fhr_int_r on forheat_sync_runs;
create policy p_fhr_int_r on forheat_sync_runs for select using (is_internal());
