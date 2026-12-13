# forheat-sync — automatyczne pobieranie odczytów forHeat

Codziennie pobiera z API forHeat (konto techniczne **tylko do odczytu**) odczyty
10-minutowe instalacji WaterAI i z nich liczy miesięczne odczyty REMOTE (GJ)
w „Pomiarach” Control — tak jak ręczny import z 6/7.12.2026 (tylko miesiące
zamknięte, pokrycie danych ≥ 90%).

## Stan

Kod gotowy i przetestowany na danych syntetycznych (`node test/t_forheat.js`).
**Czeka na konto techniczne i dokumentację API od forHeat/Pollub.** Ścieżki
endpointów i nazwy pól (`readTime`, `heatConsumption`, `tOutdoor`) są
założeniami — po otrzymaniu dokumentacji poprawia się tylko sekcję
„Klient API forHeat” w `index.ts`.

## Bezpieczeństwo danych

- **Dry-run domyślnie**: bez `{"commit": true}` funkcja tylko zwraca plan.
- Niczego nie usuwa. Nie zmienia odczytów ręcznych ani z importu 6/7.12:
  gdy obiekt ma już odczyt REMOTE za dany miesiąc bez `importKey`, miesiąc
  jest pomijany (widać to w planie).
- Idempotentna: klucz `forheat:<instalacja>:<RRRR-MM>` + unikalny indeks
  w bazie. Drugie uruchomienie nic nie dubluje; dosłane dane aktualizują
  tylko rekordy, które ta funkcja sama utworzyła.
- Skoki licznika (> 5 MW, np. Śrem 6 867 GJ) są odrzucane i liczone,
  spadki licznika (wymiana) pomijane i liczone — wynik ma je w notatce.

## Uruchomienie (kroki dla Jacka)

1. SQL Editor → `supabase/migration_011_forheat_sync.sql` → Run.
2. W każdym obiekcie forHeat dopisać w danych `forheatInstallationId`
   (id instalacji z API). Bez tego zapisują się tylko odczyty 10-min.
3. Sekrety — wpisuje **tylko Jacek**, nigdy w kodzie ani w plikach:
   ```
   supabase secrets set FORHEAT_BASE_URL=…
   supabase secrets set FORHEAT_TOKEN=…        # albo FORHEAT_LOGIN + FORHEAT_PASSWORD
   ```
   Opcjonalnie po odpowiedzi forHeat: `FORHEAT_UNIT` (domyślnie MJ),
   `FORHEAT_TZ` (domyślnie Europe/Warsaw), `FORHEAT_MAX_POWER_KW` (5000).
4. `supabase functions deploy forheat-sync`
5. Dry-run (jako admin z panelu lub kluczem service role): `POST {}` —
   sprawdzić plan.
6. Pełna historia: kilka wywołań `{"from":"…","to":"…","commit":true}`
   po kwartale (limit czasu funkcji), ewentualnie z `"installations":["…"]`.
7. Harmonogram 02:00 (`pg_cron` + `pg_net`, `{"hours":48,"commit":true}`) —
   **zakładamy dopiero po zgodzie Jacka**.

## Otwarte pytania do forHeat

Jednostka `heatConsumption` (wychodzi MJ), duża wartość startowa licznika
(~2³⁴), strefa czasowa `readTime`, oznaczanie przerw i wymian liczników,
źródło `tOutdoor`.
