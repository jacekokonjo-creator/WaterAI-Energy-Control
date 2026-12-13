#!/usr/bin/env python3
"""WaterAI Energy Control — generator raportów PDF (rozliczenie oszczędności ESCO).

Liczby liczy oblicz.js (ten sam silnik co aplikacja, js/modules/settlement-engine.js),
ten skrypt tylko składa PDF: reportlab, fonty DejaVu, wykresy modelu i tabele.

    python3 tools/raporty/make.py wejscie.json raport.pdf [--pobierz-temperatury]
    python3 tools/raporty/make.py --wynik wynik.json raport.pdf     # gotowy wynik oblicz.js

Wymaga: python3 + reportlab (requirements.txt), node (do oblicz.js), fonty DejaVu
(Debian/Ubuntu: fonts-dejavu-core; ścieżkę można podać w DEJAVU_DIR).
"""
import json
import os
import subprocess
import sys
from datetime import date

from reportlab.graphics.charts.barcharts import VerticalBarChart
from reportlab.graphics.charts.legends import Legend
from reportlab.graphics.charts.lineplots import LinePlot
from reportlab.graphics.shapes import Drawing, String
from reportlab.graphics.widgets.markers import makeMarker
from reportlab.lib import colors
from reportlab.lib.enums import TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import (KeepTogether, PageBreak, Paragraph, SimpleDocTemplate,
                                Spacer, Table, TableStyle)

TU = os.path.dirname(os.path.abspath(__file__))

# ── kolory (granat WaterAI + akcenty) ───────────────────────────────────────
GRANAT = colors.HexColor('#0B3954')
NIEBIESKI = colors.HexColor('#1F77B4')
POMARANCZ = colors.HexColor('#E0712C')
ZIELONY = colors.HexColor('#2A9D5C')
CZERWONY = colors.HexColor('#C0392B')
SZARY = colors.HexColor('#6B7280')
TLO = colors.HexColor('#EEF3F7')
LINIA = colors.HexColor('#C9D3DC')

MIESIACE = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII']
NAZWY_METOD = {
    'IPMVP_C': 'IPMVP opcja C (model z faktur licznika głównego)',
    'IPMVP_B': 'IPMVP opcja B (model z licznika WaterAI / podlicznika)',
    'TYM': 'TYM (proporcja stopniodni)',
}


# ── fonty ──────────────────────────────────────────────────────────────────
def zarejestruj_fonty():
    kandydaci = [os.environ.get('DEJAVU_DIR', ''), '/usr/share/fonts/truetype/dejavu',
                 '/usr/share/fonts/dejavu', '/Library/Fonts', os.path.expanduser('~/Library/Fonts'),
                 'C:/Windows/Fonts', os.path.join(TU, 'fonty')]
    for d in kandydaci:
        if d and os.path.exists(os.path.join(d, 'DejaVuSans.ttf')):
            pdfmetrics.registerFont(TTFont('DejaVu', os.path.join(d, 'DejaVuSans.ttf')))
            pdfmetrics.registerFont(TTFont('DejaVu-Bold', os.path.join(d, 'DejaVuSans-Bold.ttf')))
            pdfmetrics.registerFontFamily('DejaVu', normal='DejaVu', bold='DejaVu-Bold',
                                          italic='DejaVu', boldItalic='DejaVu-Bold')
            return
    sys.exit('Nie znaleziono DejaVuSans.ttf — zainstaluj fonts-dejavu-core albo ustaw DEJAVU_DIR.')


# ── formatowanie liczb po polsku ───────────────────────────────────────────
def liczba(v, dp=0):
    if v is None:
        return '—'
    s = f'{v:,.{dp}f}'.replace(',', '\u00a0').replace('.', ',')
    return s.replace('-', '−', 1) if s.startswith('-') else s


def proc(v, dp=1):
    return '—' if v is None else liczba(v * 100, dp) + '\u00a0%'


def kwota(v, waluta, dp=2):
    return '—' if v is None else liczba(v, dp) + '\u00a0' + waluta


def data_pl(iso):
    return '.'.join(reversed(str(iso)[:10].split('-')))


def okres(od, do):
    """1.10–31.10.2025 → „X 2025”, inaczej daty."""
    y1, m1, d1 = (int(x) for x in od.split('-'))
    y2, m2, d2 = (int(x) for x in do.split('-'))
    if y1 == y2 and m1 == m2 and d1 == 1:
        nast = date(y2 + (m2 == 12), m2 % 12 + 1, 1)
        if (nast - date(y2, m2, d2)).days == 1:
            return f'{MIESIACE[m1 - 1]} {y1}'
    return f'{data_pl(od)}–{data_pl(do)}'


# ── style ──────────────────────────────────────────────────────────────────
def style():
    b = dict(fontName='DejaVu', fontSize=9, leading=12)
    return {
        'tytul': ParagraphStyle('tytul', fontName='DejaVu-Bold', fontSize=18, leading=22, textColor=GRANAT, spaceAfter=4),
        'pod': ParagraphStyle('pod', fontName='DejaVu', fontSize=10, leading=13, textColor=SZARY, spaceAfter=10),
        'h1': ParagraphStyle('h1', fontName='DejaVu-Bold', fontSize=14, leading=18, textColor=GRANAT, spaceBefore=2, spaceAfter=6),
        'h2': ParagraphStyle('h2', fontName='DejaVu-Bold', fontSize=10.5, leading=14, textColor=GRANAT, spaceBefore=8, spaceAfter=4, keepWithNext=1),
        'p': ParagraphStyle('p', **b, spaceAfter=4),
        'mala': ParagraphStyle('mala', fontName='DejaVu', fontSize=7.5, leading=10, textColor=SZARY),
        'kom': ParagraphStyle('kom', fontName='DejaVu', fontSize=8, leading=10),
        'komP': ParagraphStyle('komP', fontName='DejaVu', fontSize=8, leading=10, alignment=TA_RIGHT),
        'komB': ParagraphStyle('komB', fontName='DejaVu-Bold', fontSize=8, leading=10, textColor=colors.white),
        'komBP': ParagraphStyle('komBP', fontName='DejaVu-Bold', fontSize=8, leading=10, textColor=colors.white, alignment=TA_RIGHT),
    }


def tabela(S, naglowek, wiersze, szer, prawe_od=1, suma=False):
    """Tabela z granatowym nagłówkiem; kolumny od `prawe_od` wyrównane do prawej."""
    def kom(t, i, nag=False):
        if nag:
            return Paragraph(str(t), S['komBP'] if i >= prawe_od else S['komB'])
        return Paragraph(str(t), S['komP'] if i >= prawe_od else S['kom'])
    dane = [[kom(t, i, True) for i, t in enumerate(naglowek)]]
    dane += [[kom(t, i) for i, t in enumerate(w)] for w in wiersze]
    t = Table(dane, colWidths=szer, repeatRows=1)
    st = [('BACKGROUND', (0, 0), (-1, 0), GRANAT),
          ('VALIGN', (0, 0), (-1, -1), 'MIDDLE'),
          ('LINEBELOW', (0, 1), (-1, -1), 0.25, LINIA),
          ('TOPPADDING', (0, 0), (-1, -1), 2.5), ('BOTTOMPADDING', (0, 0), (-1, -1), 2.5),
          ('LEFTPADDING', (0, 0), (-1, -1), 3), ('RIGHTPADDING', (0, 0), (-1, -1), 3)]
    for r in range(1, len(dane)):
        if r % 2 == 0:
            st.append(('BACKGROUND', (0, r), (-1, r), TLO))
    if suma:
        st += [('LINEABOVE', (0, -1), (-1, -1), 0.8, GRANAT), ('BACKGROUND', (0, -1), (-1, -1), colors.HexColor('#DCE6EE'))]
    t.setStyle(TableStyle(st))
    return t


# ── wykresy ────────────────────────────────────────────────────────────────
def os_styl(o, krok=None):
    o.labels.fontName = 'DejaVu'
    o.labels.fontSize = 7
    o.strokeColor = SZARY
    if krok:
        o.valueStep = krok


def ladny_krok(zakres, ile=5):
    if zakres <= 0:
        return 1
    import math
    k = 10 ** math.floor(math.log10(zakres / ile))
    for m in (1, 2, 2.5, 5, 10):
        if zakres / (k * m) <= ile:
            return k * m
    return k * 10


def wykres_model(ob, szer=170 * mm, wys=70 * mm):
    """Punkty referencyjne q/n vs SD/n i prosta modelu q = a + b·s (albo proporcja TYM)."""
    ref = [r for r in ob['referencja'] if r.get('q') is not None and r['n']]
    if not ref:
        return None
    jedn = ob['jednostka']
    pkt = [(r['sd'] / r['n'], r['q'] / r['n']) for r in ref]
    xs = [p[0] for p in pkt]
    m = ob['model']
    x0, x1 = 0, max(xs) * 1.1 or 1
    if ob['metoda'] == 'TYM':
        linia = [(x0, 0), (x1, m['ratio'] * x1)]
        opis = f'q = {liczba(m["ratio"], 3)} · s'
    else:
        dod = sum((c or 0) * sum((r.get('extra') or [0] * len(m['c']))[i] or 0 for r in ref) / len(ref)
                  for i, c in enumerate(m['c']))
        linia = [(x0, m['a'] + dod), (x1, m['a'] + dod + m['b'] * x1)]
        opis = f'q = {liczba(m["a"], 2)} + {liczba(m["b"], 3)} · s' + (' (przy średnich zmiennych dodatkowych)' if m['c'] else '')
    ys = [p[1] for p in pkt] + [y for _, y in linia]
    y1 = max(ys) * 1.1 or 1
    y0 = min(0, min(ys))

    d = Drawing(szer, wys)
    lp = LinePlot()
    lp.x, lp.y, lp.width, lp.height = 38, 28, szer - 60, wys - 48
    lp.data = [pkt, linia]
    lp.joinedLines = 1
    lp.lines[0].strokeColor = None
    lp.lines[0].strokeWidth = 0
    lp.lines[0].symbol = makeMarker('FilledCircle', size=4.5, fillColor=NIEBIESKI, strokeColor=NIEBIESKI)
    lp.lines[1].strokeColor = POMARANCZ
    lp.lines[1].strokeWidth = 1.4
    lp.xValueAxis.valueMin, lp.xValueAxis.valueMax = x0, x1
    lp.yValueAxis.valueMin, lp.yValueAxis.valueMax = y0, y1
    os_styl(lp.xValueAxis, ladny_krok(x1 - x0))
    os_styl(lp.yValueAxis, ladny_krok(y1 - y0))
    lp.xValueAxis.labelTextFormat = lambda v: liczba(v, 1 if x1 < 20 else 0)
    lp.yValueAxis.labelTextFormat = lambda v: liczba(v, 1 if y1 < 20 else 0)
    lp.yValueAxis.visibleGrid = 1
    lp.yValueAxis.gridStrokeColor = LINIA
    lp.yValueAxis.gridStrokeWidth = 0.3
    d.add(lp)
    d.add(String(lp.x + lp.width / 2, 4, 's = stopniodni na dobę [K]', fontName='DejaVu', fontSize=7.5,
                 textAnchor='middle', fillColor=SZARY))
    d.add(String(2, wys - 10, f'q = zużycie na dobę [{jedn}/d]', fontName='DejaVu', fontSize=7.5, fillColor=SZARY))
    lg = Legend()
    lg.x, lg.y = lp.x + 8, wys - 22
    lg.fontName, lg.fontSize = 'DejaVu', 7.5
    lg.alignment = 'right'
    lg.columnMaximum = 1
    lg.deltax = 120
    lg.colorNamePairs = [(NIEBIESKI, 'faktury okresu referencyjnego'), (POMARANCZ, 'model: ' + opis)]
    d.add(lg)
    return d


def wykres_slupki(etykiety, serie, nazwy, kolory_, jedn, szer=170 * mm, wys=62 * mm):
    if not etykiety:
        return None
    d = Drawing(szer, wys)
    bc = VerticalBarChart()
    bc.x, bc.y, bc.width, bc.height = 42, 30, szer - 60, wys - 50
    bc.data = serie
    vals = [v for s in serie for v in s if v is not None]
    top = max(vals) * 1.12 if vals else 1
    bc.valueAxis.valueMin, bc.valueAxis.valueMax = 0, top
    os_styl(bc.valueAxis, ladny_krok(top))
    bc.valueAxis.labelTextFormat = lambda v: liczba(v, 0)
    bc.valueAxis.visibleGrid = 1
    bc.valueAxis.gridStrokeColor = LINIA
    bc.valueAxis.gridStrokeWidth = 0.3
    bc.categoryAxis.categoryNames = etykiety
    os_styl(bc.categoryAxis)
    bc.categoryAxis.labels.angle = 0 if len(etykiety) <= 8 else 30
    bc.categoryAxis.labels.boxAnchor = 'n' if len(etykiety) <= 8 else 'ne'
    bc.barSpacing = 1
    bc.groupSpacing = 6
    for i, k in enumerate(kolory_):
        bc.bars[i].fillColor = k
        bc.bars[i].strokeColor = None
    d.add(bc)
    d.add(String(2, wys - 10, f'[{jedn}]', fontName='DejaVu', fontSize=7.5, fillColor=SZARY))
    lg = Legend()
    lg.x, lg.y = bc.x + 8, wys - 10
    lg.fontName, lg.fontSize = 'DejaVu', 7.5
    lg.alignment = 'right'
    lg.columnMaximum = 1
    lg.deltax = 110
    lg.colorNamePairs = list(zip(kolory_, nazwy))
    d.add(lg)
    return d


# ── sekcja jednego obiektu ─────────────────────────────────────────────────
def sekcja_obiektu(ob, S):
    E = []
    j, w = ob['jednostka'], ob['waluta']
    m = ob['model']
    E.append(Paragraph(ob['nazwa'], S['h1']))

    # parametry
    ref = ob['referencja']
    roz = ob['rozliczenie']
    par = [['Klient', ob['klient'] or '—'],
           ['Metoda', NAZWY_METOD.get(ob['metoda'], ob['metoda'])],
           ['Jednostka zużycia', j],
           ['Temperatura wewnętrzna Ti', f'{liczba(ob["ti"], 0)} °C' + (' (wybrana 18–22 °C wg najwyższego R²)' if ob.get('tiTable') else '')],
           ['Okres referencyjny', f'{okres(ref[0]["from"], ref[0]["to"])} … {okres(ref[-1]["from"], ref[-1]["to"])}' if ref else '—'],
           ['Okres rozliczeniowy', f'{okres(roz[0]["from"], roz[0]["to"])} … {okres(roz[-1]["from"], roz[-1]["to"])}' if roz else '—'],
           ['Udział ESCO w oszczędności', proc(ob['udzial'], 0)],
           ['Temperatury', ob['zrodloTemperatur']]]
    if ob['adres']:
        par.insert(1, ['Adres', ob['adres']])
    t = Table([[Paragraph(a, S['kom']), Paragraph(str(b), S['kom'])] for a, b in par], colWidths=[50 * mm, 120 * mm])
    t.setStyle(TableStyle([('LINEBELOW', (0, 0), (-1, -1), 0.25, LINIA), ('BACKGROUND', (0, 0), (0, -1), TLO),
                           ('TOPPADDING', (0, 0), (-1, -1), 2), ('BOTTOMPADDING', (0, 0), (-1, -1), 2)]))
    E.append(t)

    # model
    E.append(Paragraph('Model zużycia bez WaterAI', S['h2']))
    if m.get('ok') is False:
        E.append(Paragraph(f'<font color="#C0392B"><b>Modelu nie wyznaczono:</b></font> {m["reason"]}.', S['p']))
        E.extend(uwagi(ob, S))
        return E
    if ob['metoda'] == 'TYM':
        E.append(Paragraph(f'Q<sub>bez</sub> = ΣQ<sub>ref</sub> / ΣSD<sub>ref</sub> × SD = <b>{liczba(m["ratio"], 4)}</b> {j}/SD × SD', S['p']))
    else:
        zm = ''.join(f' + c<sub>{i + 1}</sub>·o<sub>{i + 1}</sub>' for i in range(len(m['c'])))
        E.append(Paragraph(f'Q = n · (a + b·s{zm}), gdzie n — liczba dób okresu, s = SD/n — średnie stopniodni na dobę'
                           + (', o — ' + ', '.join(ob['zmienneDodatkowe']) if ob['zmienneDodatkowe'] else '') + '.', S['p']))
        wsp = [['a (część niezależna od pogody)', f'{liczba(m["a"], 3)} {j}/d', liczba(m.get('tA'), 2)],
               ['b (część pogodowa)', f'{liczba(m["b"], 4)} {j}/SD', liczba(m.get('tB'), 2)]]
        for i, c in enumerate(m['c']):
            nazwa = ob['zmienneDodatkowe'][i] if i < len(ob['zmienneDodatkowe']) else f'o{i + 1}'
            wsp.append([f'c{i + 1} ({nazwa})', f'{liczba(c, 3)} {j}/d', liczba((m.get('tC') or [None] * 9)[i], 2)])
        E.append(tabela(S, ['Współczynnik', 'Wartość', 't-stat.'], wsp, [80 * mm, 50 * mm, 40 * mm]))
        if m.get('zamrozony'):
            E.append(Paragraph('Model zamrożony — parametry przyjęte z umowy / raportu bazowego, nie dopasowywane ponownie.', S['mala']))
    E.append(Spacer(1, 4))
    if not m.get('zamrozony'):
        pr = ob['progi']

        def ocena(ok):
            return '<font color="#2A9D5C">spełnia</font>' if ok else '<font color="#C0392B">nie spełnia</font>'
        jak = [['R² (dopasowanie)', liczba(m['r2'], 3), f'≥ {liczba(pr["r2"], 2)}', ocena(m['r2'] >= pr['r2'])],
               ['CV(RMSE)', proc(m['cv']), f'≤ {proc(pr["cv"], 0)}', ocena(m['cv'] is not None and m['cv'] <= pr['cv'])]]
        if ob['metoda'] != 'TYM':
            jak.append(['NMBE', proc(m['nmbe'], 2), f'≤ ±{proc(pr["nmbe"], 0)}', ocena(m['nmbe'] is not None and abs(m['nmbe']) <= pr['nmbe'])])
        jak.append(['Liczba faktur referencyjnych', str(m['N']), '', ''])
        E.append(tabela(S, ['Jakość modelu (ASHRAE Guideline 14)', 'Wynik', 'Próg', 'Ocena'], jak,
                        [80 * mm, 30 * mm, 30 * mm, 30 * mm]))
        E.append(Spacer(1, 3))
        q = ob['jakosc']
        if q['ok']:
            E.append(Paragraph('<font color="#2A9D5C"><b>Model przyjęty</b></font> — nadaje się do rozliczeń.', S['p']))
        else:
            E.append(Paragraph('<font color="#C0392B"><b>Model nie spełnia progów:</b></font> ' + ', '.join(q['notes'])
                               + '. Rozliczenie poniżej ma charakter informacyjny.', S['p']))
    if ob.get('tiTable'):
        E.append(Paragraph('Dobór Ti: ' + ', '.join(f'{r["ti"]} °C → R² {liczba(r["r2"], 4)}' for r in ob['tiTable'] if r['r2'] is not None)
                           + '.', S['mala']))

    wk = wykres_model(ob)
    if wk:
        E.append(Spacer(1, 4))
        E.append(KeepTogether([Paragraph('Model na tle faktur referencyjnych', S['h2']), wk]))

    # okres referencyjny
    wr = [[okres(r['from'], r['to']), str(r['n']), liczba(r['sd'], 1), liczba(r['q'], 1), liczba(r.get('qm'), 1),
           proc(r['diff'] / r['qm'] if r.get('diff') is not None and r.get('qm') else None)] for r in ref]
    E.append(Paragraph('Okres referencyjny — faktury i model', S['h2']))
    E.append(tabela(S, ['Okres', 'Doby', 'SD', f'Q faktura [{j}]', f'Q model [{j}]', 'Różnica'], wr,
                    [36 * mm, 16 * mm, 24 * mm, 32 * mm, 32 * mm, 30 * mm]))

    # rozliczenie
    if roz:
        E.append(Paragraph('Rozliczenie okresu', S['h2']))
        wr = []
        for r in roz:
            wr.append([okres(r['from'], r['to']), liczba(r['sd'], 1), liczba(r['qbez'], 1), liczba(r['q'], 1), liczba(r['dq'], 1),
                       proc(r['pct']), liczba(r['price'], 3 if (r['price'] or 0) < 10 else 2), kwota(r['value'], w), kwota(r['advance'], w)])
        sq = lambda k: sum(r[k] for r in roz if r[k] is not None)
        qb, dq = sq('qbez'), sq('dq')
        wr.append(['<b>Razem</b>', liczba(sq('sd'), 1), f'<b>{liczba(qb, 1)}</b>', f'<b>{liczba(sq("q"), 1)}</b>', f'<b>{liczba(dq, 1)}</b>',
                   f'<b>{proc(dq / qb if qb else None)}</b>', '', f'<b>{kwota(sq("value"), w)}</b>', f'<b>{kwota(sq("advance"), w)}</b>'])
        E.append(tabela(S, ['Okres', 'SD', f'Q<sub>bez</sub> [{j}]', f'Q [{j}]', f'ΔQ [{j}]', 'ΔQ %', f'Cena [{w}/{j}]',
                            'Wartość ΔQ', f'Zaliczka ESCO {proc(ob["udzial"], 0)}'], wr,
                        [18 * mm, 14 * mm, 19 * mm, 18 * mm, 17 * mm, 14 * mm, 16 * mm, 28 * mm, 26 * mm], suma=True))
        E.append(Paragraph('Q<sub>bez</sub> — zużycie, jakie byłoby bez WaterAI przy pogodzie okresu; ΔQ = Q<sub>bez</sub> − Q. '
                           'Zaliczka miesięczna liczona tylko od dodatniej oszczędności; w rozliczeniu rocznym miesiące ujemne się odejmują.',
                           S['mala']))
        wk = wykres_slupki([okres(r['from'], r['to']) for r in roz], [[r['qbez'] or 0 for r in roz], [r['q'] or 0 for r in roz]],
                           ['zużycie bez WaterAI (Q bez)', 'zużycie rzeczywiste (Q)'], [POMARANCZ, NIEBIESKI], j)
        if wk:
            E.append(KeepTogether([Spacer(1, 4), wk]))

        if ob['sezony']:
            E.append(Paragraph('Rozliczenie roczne (sezon grzewczy VII–VI)', S['h2']))
            ws = [[s['season'], liczba(s['qbez'], 1), liczba(s['dq'], 1), proc(s['pct']), kwota(s['value'], w),
                   kwota(s['due'], w), kwota(s['advances'], w),
                   ('dopłata ' if s['balance'] > 0.005 else 'zwrot ' if s['balance'] < -0.005 else '') + kwota(abs(s['balance']), w)]
                  for s in ob['sezony']]
            E.append(tabela(S, ['Sezon', f'Q<sub>bez</sub> [{j}]', f'ΔQ [{j}]', 'ΔQ %', 'Wartość ΔQ', 'Należność ESCO',
                                'Zaliczki', 'Wyrównanie'], ws,
                            [18 * mm, 22 * mm, 20 * mm, 16 * mm, 25 * mm, 25 * mm, 22 * mm, 24 * mm]))
            if any(not s['priced'] for s in ob['sezony']):
                E.append(Paragraph('Uwaga: część okresów nie ma ceny — wartość i należność są niepełne.', S['mala']))

    if ob.get('porownanieTym'):
        p = ob['porownanieTym']
        E.append(Spacer(1, 4))
        E.append(Paragraph(f'Dla porównania metoda TYM (proporcja stopniodni, {liczba(p["ratio"], 4)} {j}/SD, R² {liczba(p["r2"], 3)}) '
                           f'daje oszczędność {liczba(p["dq"], 1)} {j}, czyli {proc(p["pct"])}.', S['p']))

    if ob['prognoza']:
        E.append(Paragraph('Prognoza zużycia bez WaterAI (okresy bez odczytu)', S['h2']))
        wp = [[okres(r['from'], r['to']), str(r['n']), liczba(r['sd'], 1), liczba(r['qbez'], 1)] for r in ob['prognoza']]
        wp.append(['<b>Razem</b>', str(sum(r['n'] for r in ob['prognoza'])), liczba(sum(r['sd'] for r in ob['prognoza']), 1),
                   f'<b>{liczba(sum(r["qbez"] or 0 for r in ob["prognoza"]), 1)}</b>'])
        E.append(tabela(S, ['Okres', 'Doby', 'SD', f'Q<sub>bez</sub> [{j}]'], wp, [50 * mm, 30 * mm, 40 * mm, 50 * mm], suma=True))

    E.extend(uwagi(ob, S))
    return E


def uwagi(ob, S):
    if not ob['uwagi']:
        return []
    return [Paragraph('Uwagi', S['h2'])] + [Paragraph('• ' + u, S['p']) for u in ob['uwagi']]


# ── dokument ───────────────────────────────────────────────────────────────
def zbuduj(wynik, wyjscie):
    zarejestruj_fonty()
    S = style()
    stopka = f'{wynik["autor"]} · {wynik["tytul"]} · {data_pl(wynik["data"])}'

    def strona(c, doc):
        c.saveState()
        c.setStrokeColor(GRANAT)
        c.setLineWidth(1.2)
        c.line(20 * mm, A4[1] - 14 * mm, A4[0] - 20 * mm, A4[1] - 14 * mm)
        c.setFont('DejaVu-Bold', 8)
        c.setFillColor(GRANAT)
        c.drawString(20 * mm, A4[1] - 12 * mm, 'WaterAI Energy Control')
        c.setFont('DejaVu', 7)
        c.setFillColor(SZARY)
        c.drawString(20 * mm, 10 * mm, stopka)
        c.drawRightString(A4[0] - 20 * mm, 10 * mm, f'str. {doc.page}')
        c.restoreState()

    doc = SimpleDocTemplate(wyjscie, pagesize=A4, leftMargin=20 * mm, rightMargin=20 * mm, topMargin=20 * mm,
                            bottomMargin=18 * mm, title=wynik['tytul'], author=wynik['autor'])
    E = [Paragraph(wynik['tytul'], S['tytul']),
         Paragraph(f'Stan na {data_pl(wynik["data"])} · obiekty: ' + ', '.join(o['nazwa'] for o in wynik['obiekty']), S['pod'])]
    if wynik.get('wstep'):
        E.append(Paragraph(wynik['wstep'], S['p']))
    E.append(Paragraph('Metodyka: stopniodni dobowe SD = Σ max(0; Ti − t<sub>d</sub>); model regresji metodą najmniejszych kwadratów '
                       'na fakturach okresu referencyjnego; progi jakości wg ASHRAE Guideline 14 (R² ≥ 0,75, CV ≤ 15 %, |NMBE| ≤ 5 %). '
                       'Obliczenia: js/modules/settlement-engine.js (ten sam silnik co ekran „Rozliczenie” w Control).', S['mala']))
    if len(wynik['obiekty']) > 1:
        E.append(Paragraph('Podsumowanie', S['h2']))
        wr = []
        for o in wynik['obiekty']:
            qb = sum(r['qbez'] or 0 for r in o['rozliczenie'])
            dq = sum(r['dq'] or 0 for r in o['rozliczenie'])
            val = sum(r['value'] or 0 for r in o['rozliczenie'])
            m = o['model']
            wr.append([o['nazwa'], o['metoda'].replace('_', ' '), liczba(m.get('r2'), 3), proc(m.get('cv')),
                       'tak' if o['jakosc']['ok'] else 'nie', proc(dq / qb if qb else None),
                       kwota(val * o['udzial'], o['waluta']) if o['rozliczenie'] else '—'])
        E.append(tabela(S, ['Obiekt', 'Metoda', 'R²', 'CV', 'Model OK', 'Oszczędność', 'Udział ESCO'], wr,
                        [50 * mm, 18 * mm, 14 * mm, 15 * mm, 16 * mm, 25 * mm, 32 * mm], prawe_od=2))
    E.append(Spacer(1, 6))
    for i, ob in enumerate(wynik['obiekty']):
        if i:
            E.append(PageBreak())
        E.extend(sekcja_obiektu(ob, S))
    doc.build(E, onFirstPage=strona, onLaterPages=strona)


def main():
    a = sys.argv[1:]
    pobierz = '--pobierz-temperatury' in a
    a = [x for x in a if x != '--pobierz-temperatury']
    if len(a) == 3 and a[0] == '--wynik':
        with open(a[1], encoding='utf-8') as f:
            wynik = json.load(f)
        wyj = a[2]
    elif len(a) == 2:
        cmd = ['node', os.path.join(TU, 'oblicz.js'), a[0]] + (['--pobierz-temperatury'] if pobierz else [])
        wynik = json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)
        wyj = a[1]
    else:
        sys.exit(__doc__)
    zbuduj(wynik, wyj)
    print(wyj)


if __name__ == '__main__':
    main()
