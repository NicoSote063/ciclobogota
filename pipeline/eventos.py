"""
Eventos ciclísticos (Ciclovía Nocturna, ciclopaseos, carreras…) -> data/eventos.json

Cada evento es una ficha JSON en pipeline/eventos/. La app lo muestra solo mientras está vigente
(de "mostrarDesde" a "fin") y usa sus vías cerradas para calcular rutas entre "inicio" y "fin".
Los eventos terminados no se publican.

    python pipeline/eventos.py

Un tramo se dibuja de dos formas:
  - "partes": recortes de los corredores oficiales de la Ciclovía (data/ciclovia.geojson):
    {"corredor": "TRM01", "linea": 0, "desde": [lon, lat], "hasta": [lon, lat]}
  - "coords": una o varias líneas [[lon, lat], ...] cuando el evento va por otras vías.
"confirmado": false = se muestra punteado y NO se usa para calcular rutas.
"""
import datetime as dt
import glob
import json
import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, "..", "data")
KX, KY = math.cos(math.radians(4.65)) * 111320, 110574
TIPOS = {"alumbrado", "actividad", "hidratacion", "salud", "mascotas", "musica"}


def along(line, p):
    """Posición (m) del punto de la línea más cercano a p, y qué tan lejos está."""
    best, acc = (1e9, 0), 0.0
    x, y = p[0] * KX, p[1] * KY
    for a, b in zip(line, line[1:]):
        ax, ay, dx, dy = a[0] * KX, a[1] * KY, (b[0] - a[0]) * KX, (b[1] - a[1]) * KY
        ln = math.hypot(dx, dy)
        t = max(0, min(1, ((x - ax) * dx + (y - ay) * dy) / (ln * ln))) if ln else 0
        d = math.hypot(ax + t * dx - x, ay + t * dy - y)
        if d < best[0]:
            best = (d, acc + t * ln)
        acc += ln
    return best[1], best[0]


def length(line):
    return sum(math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * KY) for a, b in zip(line, line[1:]))


def clip(line, s0, s1):
    s0, s1 = min(s0, s1), max(s0, s1)
    out, acc = [], 0.0
    for a, b in zip(line, line[1:]):
        ln = math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * KY)
        e0, e1 = max(s0, acc), min(s1, acc + ln)
        if ln and e1 > e0:
            at = lambda s: [round(a[0] + (s - acc) / ln * (b[0] - a[0]), 6), round(a[1] + (s - acc) / ln * (b[1] - a[1]), 6)]  # noqa: E731,B023
            if not out:
                out.append(at(e0))
            out.append(at(e1))
        acc += ln
    return out


def build_tramo(t, corr, aviso):
    lines = [[list(p) for p in ln] for ln in t.get("coords", [])]
    for part in t.get("partes", []):
        line = corr[part["corredor"]][part.get("linea", 0)]
        s0, s1 = 0.0, length(line)
        for key in ("desde", "hasta"):
            if key in part:
                s, d = along(line, part[key])
                if d > 60:
                    aviso.append(f"{t['nombre']}: el límite '{key}' está a {d:.0f} m del corredor")
                s0, s1 = (s, s1) if key == "desde" else (s0, s)
        lines.append(clip(line, s0, s1))
    km = sum(map(length, lines)) / 1000
    return {"nombre": t["nombre"], "detalle": t["detalle"], "confirmado": t.get("confirmado", True), "coords": lines}, km


def main():
    with open(os.path.join(DATA, "ciclovia.geojson"), encoding="utf-8") as f:
        corr = {x["properties"]["id"]: x["geometry"]["coordinates"] for x in json.load(f)["features"]}
    now = dt.datetime.now(dt.timezone.utc)
    out = []
    for path in sorted(glob.glob(os.path.join(HERE, "eventos", "*.json"))):
        with open(path, encoding="utf-8") as f:
            ev = json.load(f)
        if dt.datetime.fromisoformat(ev["fin"]) < now:
            print(f"- {ev['nombre']}: ya terminó, no se publica")
            continue
        aviso, tramos = [], []
        print(f"- {ev['nombre']} ({ev['inicio']} a {ev['fin']})")
        tot = {True: 0.0, False: 0.0}
        for t in ev.get("tramos", []):
            b, km = build_tramo(t, corr, aviso)
            tramos.append(b)
            tot[b["confirmado"]] += km
            print(f"    {'' if b['confirmado'] else '(sin confirmar) '}{t['nombre']}: {km:.1f} km")
        for p in ev.get("puntos", []):
            if p["tipo"] not in TIPOS:
                aviso.append(f"{p['nombre']}: tipo desconocido '{p['tipo']}'")
        print(f"    {tot[True]:.1f} km confirmados, {tot[False]:.1f} km sin confirmar, {len(ev.get('puntos', []))} puntos")
        for a in aviso:
            print("    AVISO:", a)
        out.append({**ev, "tramos": tramos})
    with open(os.path.join(DATA, "eventos.json"), "w", encoding="utf-8", newline="\n") as f:
        json.dump({"eventos": out}, f, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
