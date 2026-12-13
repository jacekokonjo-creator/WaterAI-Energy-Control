# Raporty PDF — rozliczenie oszczędności

Generator raportów PDF dla obiektów Control (model bazowy, jakość modelu, rozliczenie,
zaliczki ESCO, rozliczenie roczne, prognoza). Zastępuje skrypt `/tmp/rep/make.py`, który
żył tylko w kontenerze roboczym.

Liczby liczy **ten sam silnik co aplikacja** — `js/modules/settlement-engine.js` — przez
`oblicz.js` (node). `make.py` (python + reportlab) tylko składa PDF: fonty DejaVu,
wykres modelu na tle faktur, wykres Q<sub>bez</sub> vs Q, tabele.

## Uruchomienie

```bash
pip install -r tools/raporty/requirements.txt      # reportlab
# fonty: Debian/Ubuntu → apt install fonts-dejavu-core (albo DEJAVU_DIR=/ścieżka/do/ttf)

python3 tools/raporty/make.py tools/raporty/przyklady/hotel_abc.json raport.pdf
python3 tools/raporty/make.py dane.json raport.pdf --pobierz-temperatury   # Open-Meteo ERA5, gdy obiekt ma lat/lon
node tools/raporty/oblicz.js dane.json > wynik.json                        # same obliczenia (JSON)
python3 tools/raporty/make.py --wynik wynik.json raport.pdf                # PDF z gotowego wyniku
```

Test obliczeń: `node test/t_raporty.js`.

## Dane wejściowe (JSON)

```jsonc
{
  "tytul": "Aplend: Hotel Borovica — rozliczenie 10.2026",
  "data": "2026-12-07",
  "wstep": "opcjonalny akapit pod tytułem",
  "obiekty": [{
    "nazwa": "Hotel Borovica", "klient": "Aplend", "adres": "",
    "jednostka": "m³", "waluta": "€",
    "metoda": "IPMVP_C",          // IPMVP_C | IPMVP_B | TYM
    "ti": 20,                     // albo "auto" (18–22 °C wg R², wymaga temperatur dobowych)
    "udzial": 0.5,                // udział ESCO w oszczędności
    "cena": 0.501,                // cena jednostki, gdy okres nie ma własnej „cena”
    "lat": 49.0, "lon": 20.0,     // dla --pobierz-temperatury
    "temperatury": { "2025-04-01": 8.2 },   // td dobowe; albo „sd” w każdym okresie
    "zmienneDodatkowe": ["obłożenie"],      // opcjonalnie, wartości w okresach jako "extra": [0.7]
    "model": { "a": 51.33, "b": 13.61, "ti": 20 },   // opcjonalnie: model zamrożony (bez dopasowania)
    "referencja":  [{ "od": "2025-04-01", "do": "2025-04-30", "q": 3100, "faktura": "VFA_…" }],
    "rozliczenie": [{ "od": "2026-10-01", "do": "2026-10-31", "q": 7435, "cena": 0.501 },
                    { "od": "2026-11-01", "do": "2026-11-30", "q": null }],   // q = null → prognoza
    "uwagi": ["Brak faktur za 04–09.2026 i 11.2026."]
  }]
}
```

Dane klientów (faktury, odczyty) **nie trafiają do repozytorium** — pliki wejściowe trzymamy
w plikach projektu (`/mnt/project-files/control/…`), a w repo tylko przykład z metodyki
(`przyklady/hotel_abc.json`, dane fikcyjne). Raportów nie wysyłamy klientom — wysyła Jacek.
