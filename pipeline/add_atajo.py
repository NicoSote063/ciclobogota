#!/usr/bin/env python3
"""
Agrega el atajo (pipeline/atajos.geojson) o el taller (pipeline/talleres.geojson) propuesto en un issue de GitHub.

La app abre un issue con un bloque ```geojson ... ```: un Feature LineString si es un atajo, o
un Feature Point si es un mecánico de la calle, un taller o una bomba de aire.
Cuando un mantenedor le pone la etiqueta "aprobado", el flujo de GitHub Actions
corre este script con el texto del issue en la variable ISSUE_BODY.

El contenido del issue viene de cualquier persona: solo se aceptan coordenadas
numéricas dentro de Bogotá y textos cortos; nunca se ejecuta nada de lo que trae.
"""
import datetime
import json
import math
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TALLERES = os.environ.get("TALLERES_PATH") or os.path.join(HERE, "talleres.geojson")
ATAJOS = os.environ.get("ATAJOS_PATH") or os.path.join(HERE, "atajos.geojson")
BBOX = (4.45, -74.25, 4.84, -73.98)  # sur, oeste, norte, este
MAX_POINTS, MAX_LEN_M = 60, 5500


def fail(msg):
    print(f"::error::{msg}")
    sys.exit(1)


def clean_text(s, n):
    s = re.sub(r"[\x00-\x1f<>`]", " ", str(s or "")).strip()
    return re.sub(r"\s+", " ", s)[:n]


OPCIONES = {"serv": ("pinchazos", "aire", "frenos", "repuestos"), "dias": ("semana", "sabado", "domingo"), "horas": ("manana", "tarde", "noche")}


def add_taller(feat, number):
    p = feat.get("properties") or {}
    c = (feat.get("geometry") or {}).get("coordinates")
    if not (isinstance(c, list) and len(c) >= 2 and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in c[:2])):
        fail("Coordenadas inválidas")
    lon, lat = round(float(c[0]), 5), round(float(c[1]), 5)
    s, w, n, e = BBOX
    if not (w <= lon <= e and s <= lat <= n):
        fail("El taller está fuera de Bogotá")
    if p.get("tipo") not in ("mecanico", "taller", "aire"):
        fail("Tipo de taller desconocido")
    rid = str(p.get("id") or "")
    if not re.fullmatch(r"r[a-z0-9]{6,30}", rid):
        rid = f"gh{number}"
    props = {"id": rid, "tipo": p["tipo"], "nombre": clean_text(p.get("nombre"), 60)}
    for k, ok in OPCIONES.items():
        v = [x for x in p.get(k) or [] if x in ok] if isinstance(p.get(k), list) else []
        if v:
            props[k] = v
    props["agregado"] = datetime.date.today().isoformat()
    if str(number).isdigit():
        props["issue"] = int(number)
    with open(TALLERES, encoding="utf-8") as f:
        fc = json.load(f)
    # Si el mismo ciclista lo corrige, se reemplaza
    fc["features"] = [x for x in fc["features"] if x["properties"].get("id") != rid]
    fc["features"].append({"type": "Feature", "properties": props, "geometry": {"type": "Point", "coordinates": [lon, lat]}})
    with open(TALLERES, "w", encoding="utf-8") as f:
        json.dump(fc, f, ensure_ascii=False, indent=2)
        f.write("\n")
    nombre = props["nombre"] or {"mecanico": "Mecánico de la calle", "taller": "Taller", "aire": "Bomba de aire"}[props["tipo"]]
    print(f"Agregado «{nombre}»")
    salida(nombre, "Taller")


def salida(nombre, que):
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"nombre={nombre}\nque={que}\n")


def main():
    body = os.environ.get("ISSUE_BODY", "")
    number = os.environ.get("ISSUE_NUMBER", "")
    m = re.search(r"```(?:geo)?json\s*(\{.*?\})\s*```", body, re.S)
    if not m:
        fail("El issue no tiene un bloque ```geojson``` con el atajo")
    try:
        feat = json.loads(m.group(1))
    except ValueError as ex:
        fail(f"El bloque geojson no es JSON válido: {ex}")
    geom = feat.get("geometry") or {}
    if feat.get("type") == "Feature" and geom.get("type") == "Point":
        return add_taller(feat, number)
    if feat.get("type") != "Feature" or geom.get("type") != "LineString":
        fail("Se espera un Feature con geometría LineString")
    coords = geom.get("coordinates")
    if not isinstance(coords, list) or not (2 <= len(coords) <= MAX_POINTS):
        fail(f"El atajo debe tener entre 2 y {MAX_POINTS} puntos")
    pts = []
    s, w, n, e = BBOX
    for p in coords:
        if not (isinstance(p, list) and len(p) >= 2 and all(isinstance(v, (int, float)) for v in p[:2])):
            fail("Coordenadas inválidas")
        lon, lat = float(p[0]), float(p[1])
        if not (w <= lon <= e and s <= lat <= n):
            fail("El atajo está fuera de Bogotá")
        pts.append([round(lon, 6), round(lat, 6)])
    kx = math.cos(math.radians(4.65)) * 111320.0
    length = sum(math.hypot((b[0] - a[0]) * kx, (b[1] - a[1]) * 110574.0) for a, b in zip(pts, pts[1:]))
    if length > MAX_LEN_M:
        fail(f"El atajo mide {length:.0f} m; el máximo es {MAX_LEN_M} m")
    props = feat.get("properties") or {}
    nombre = clean_text(props.get("nombre"), 60) or f"Atajo #{number}"
    nota = clean_text(props.get("nota"), 200)

    with open(ATAJOS, encoding="utf-8") as f:
        fc = json.load(f)
    for old in fc["features"]:
        if old["geometry"]["coordinates"] == pts:
            print(f"El atajo «{nombre}» ya estaba incluido")
            return
    fc["features"].append({
        "type": "Feature",
        "properties": {"nombre": nombre, "nota": nota, "agregado": datetime.date.today().isoformat(),
                       **({"issue": int(number)} if str(number).isdigit() else {})},
        "geometry": {"type": "LineString", "coordinates": pts},
    })
    with open(ATAJOS, "w", encoding="utf-8") as f:
        json.dump(fc, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"Agregado «{nombre}» ({length:.0f} m, {len(pts)} puntos)")
    salida(nombre, "Atajo")


if __name__ == "__main__":
    main()
