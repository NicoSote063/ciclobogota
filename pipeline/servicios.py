#!/usr/bin/env python3
"""
Servicios para ciclistas que se ven en el mapa: cicloparqueaderos y talleres (data/servicios.json).

  - Cicloparqueaderos: Secretaría Distrital de Movilidad (datos abiertos, CC BY 4.0). Se completan con los
    de OpenStreetMap que queden lejos de uno oficial.
  - Talleres y tiendas de bicicletas: OpenStreetMap, solo los editados desde TALLER_DESDE (no existe un directorio oficial; la lista de
    ciclotalleres de la Alcaldía es de 2022 y se descartó por desactualizada).
  - Mecánicos de la calle: los que reporta la comunidad desde la app (pipeline/talleres.geojson).

Uso:  python pipeline/servicios.py [--cache DIR] [--out data] [--refresh]
Necesita el extracto bogota.osm.pbf que descarga build.py en la misma caché (si no está, se deja lo de OSM por fuera).
"""
import argparse
import datetime
import json
import math
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fetch  # noqa: E402

PARQ_PACKAGE = "cicloparqueadero-sdm-bogota-d-c"
TALLER_DESDE = 2023  # los talleres de OSM que nadie edita desde antes de este año se dejan por fuera: pueden haber cerrado
S, W, N, E = fetch.BBOX
KX, KY = math.cos(math.radians(4.65)) * 111320.0, 110574.0

inside = lambda lon, lat: W <= lon <= E and S <= lat <= N
dist = lambda a, b: math.hypot((a[0] - b[0]) * KX, (a[1] - b[1]) * KY)


def clean(s, n=70):
    s = re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f<>`]", " ", str(s or ""))).strip()
    if s.endswith("*"):  # nombres que la fuente corta con un asterisco
        s = s[:-1].strip()
    return s[:n]


# ---- Textos de la fuente oficial -> texto para la app -----------------------
VIA = {"CL": "Calle", "CLL": "Calle", "CALLE": "Calle", "KR": "Carrera", "CR": "Carrera", "CRA": "Carrera", "KRA": "Carrera",
       "CARRERA": "Carrera", "AK": "Av. Carrera", "AC": "Av. Calle", "DG": "Diagonal", "TV": "Transversal", "TR": "Transversal"}
NUM = r"(\d{1,3})\s*([A-Z])?(\s*BIS)?(?:\s*([A-Z])(?![A-Z]))?(?:\s*(SUR|ESTE))?"
ADDR = re.compile(rf"^({'|'.join(sorted(VIA, key=len, reverse=True))})\.?\s*{NUM}\s*(?:#|NO\.?|N°)?\s*{NUM}\s*[-–\s]\s*(\d{{1,3}})\s*(SUR|ESTE)?$")


def address(s):
    """"CL 45 14 43" -> "Calle 45 # 14-43"; si no se entiende se deja igual."""
    raw = clean(s, 80)
    m = ADDR.match(raw.upper())
    if not m:
        return raw if re.search(r"\d", raw) else ""  # sin números no dice dónde es ("Cable", "FueraDistrito")

    def num(i):
        n, l1, bis, l2, q = m.group(i), m.group(i + 1), m.group(i + 2), m.group(i + 3), m.group(i + 4)
        return f"{int(n)}{l1 or ''}{' Bis' if bis else ''}{' ' + l2 if l2 else ''}", q
    via, q1 = num(2)
    cross, q2 = num(7)
    quad = (q1 or q2 or m.group(13) or "").capitalize()
    return f"{VIA[m.group(1)]} {via} # {cross}-{int(m.group(12)):02d}{' ' + quad if quad else ''}"


DAYS = {"L-D": "Todos los días", "L-V": "Lunes a viernes", "L-S": "Lunes a sábado", "L-J": "Lunes a jueves", "V": "Viernes",
        "S": "Sábados", "D": "Domingos", "D-F": "Domingos y festivos", "S-D": "Sábados y domingos", "J-S": "Jueves a sábado",
        "L-M": "Lunes a miércoles", "S-F": "Sábados y festivos"}
SEG = re.compile(r"([LMJVSDF](?:-[LMJVSDF])?)\s*:?\s*(\d{1,2})\s*[:.]\s*(\d{2})\s*-\s*(\d{1,2})\s*[:.]\s*(\d{2})")


def hour(h, m):
    h, m = int(h), int(m)
    if h in (0, 24):
        return "medianoche" if not m else f"12:{m:02d} a. m."
    return f"{(h - 1) % 12 + 1}{f':{m:02d}' if m else ''} {'a. m.' if h < 12 else 'p. m.'}"


def schedule(s):
    raw = clean(s, 80)
    if not raw:
        return ""
    if re.fullmatch(r"L-D\s*24\s*h", raw, re.I):
        return "24 horas"
    if "*" in str(s) or re.sub(SEG, "", raw).strip(" ,;/y"):
        return raw  # cortado o con algo que no se entiende: tal cual
    out = []
    for d, h1, m1, h2, m2 in SEG.findall(raw):
        a, b = int(h1), int(h2)
        if d not in DAYS:
            return raw
        if b <= a and b <= 12:  # "6:00 - 6:00" quiere decir 6 a. m. a 6 p. m.
            b += 12
        out.append(f"{DAYS[d]}, {hour(a, m1)} a {hour(b, m2)}")
    return " · ".join(out) or raw


def is_code(name):
    """Códigos de inventario (5E_2267, Inventario_D18, ZPP 3…): no son un nombre."""
    return not name or bool(re.match(r"^(inventario|zpp\b|\d?[a-z]{0,2}_?p?\d+$|\w{1,3}_\w+$)", name, re.I))


def parking(cache, refresh):
    out_dir = os.path.join(cache, "cicloparqueaderos")
    os.makedirs(out_dir, exist_ok=True)
    path, mpath = os.path.join(out_dir, "datos.geojson"), os.path.join(out_dir, "_meta.json")
    if refresh or not (os.path.exists(path) and os.path.exists(mpath)):
        res, meta = fetch._ckan_resource(PARQ_PACKAGE, "GeoJSON")
        raw = fetch._get(res["url"], timeout=300)
        if len(json.loads(raw)["features"]) < 500:
            raise RuntimeError("muy pocos cicloparqueaderos en la descarga")
        with open(path, "wb") as f:
            f.write(raw)
        with open(mpath, "w", encoding="utf-8") as f:
            json.dump({"organizacion": (meta.get("organization") or {}).get("title"), "licencia": meta.get("license_title"),
                       "actualizado": (meta.get("metadata_modified") or "")[:10],
                       "url": f"https://datosabiertos.bogota.gov.co/dataset/{PARQ_PACKAGE}"}, f, ensure_ascii=False)
    with open(path, encoding="utf-8") as f:
        feats = json.load(f)["features"]
    with open(mpath, encoding="utf-8") as f:
        info = json.load(f)
    best = {}
    for ft in feats:
        g, p = ft.get("geometry") or {}, ft["properties"]
        if g.get("type") != "Point":
            continue
        lon, lat = round(g["coordinates"][0], 5), round(g["coordinates"][1], 5)
        if not inside(lon, lat):
            continue
        name = clean(p.get("NOMBRECICLOP"))
        name = "" if is_code(name) else name
        sello = {"1": 1, "2": 2}.get(str(p.get("SELLOCICLOP")), 0)
        try:
            cupos = int(p.get("CUPOCICLOP") or 0)
        except ValueError:
            cupos = 0
        if name.isupper():
            name = name.title()
        row = [lon, lat, name, address(p.get("DIRECCIONCICLOP")), schedule(p.get("HORARIOCICLOP")), cupos, sello,
               1 if p.get("TIPOUSUARIO") == "PR" else 0, "m"]
        k = (lon, lat)
        if k not in best or cupos > best[k][5]:
            best[k] = row
    return list(best.values()), info


def osm_services(pbf):
    """Parqueaderos y talleres de OpenStreetMap: ([fila de parqueadero], [taller])."""
    import osmium
    parq, tal, years = [], [], []

    def hours(t):
        h = t.get("opening_hours", "")
        for a, b in (("Mo", "lun"), ("Tu", "mar"), ("We", "mié"), ("Th", "jue"), ("Fr", "vie"), ("Sa", "sáb"), ("Su", "dom"), ("PH", "festivos"), ("off", "cerrado")):
            h = re.sub(rf"\b{a}\b", b, h)
        return clean(h, 80)

    def add(t, oid, lon, lat, fecha):
        lon, lat = round(lon, 5), round(lat, 5)
        if not inside(lon, lat):
            return
        name = clean(t.get("name") or t.get("operator") or t.get("brand"))
        if not re.search(r"\w", name):
            name = ""
        num = clean(t.get("addr:housenumber"), 20)
        addr = clean(t.get("addr:street"), 50) + (f" # {num}" if num and t.get("addr:street") else "")
        if t.get("amenity") == "bicycle_parking":
            if t.get("access") in ("private", "no"):
                return
            cap = re.match(r"\d+", t.get("capacity", ""))
            parq.append([lon, lat, name, addr, hours(t), int(cap.group()) if cap else 0, 0, 1 if t.get("access") == "customers" else 0, "o"])
        elif t.get("shop") == "bicycle" or t.get("amenity") == "bicycle_repair_station" or t.get("craft") == "bicycle_repair":
            years.append(fecha.year)
            if fecha.year < TALLER_DESDE:
                return
            d = {"id": oid, "tipo": "taller", "lon": lon, "lat": lat, "n": name, "f": fecha.strftime("%Y-%m-%d")}
            for k, v in (("d", addr), ("h", hours(t)), ("tel", clean(t.get("phone") or t.get("contact:phone"), 30))):
                if v:
                    d[k] = v
            if t.get("service:bicycle:repair") == "no":
                d["venta"] = 1
            tal.append(d)

    class Handler(osmium.SimpleHandler):
        def node(self, nd):
            if nd.tags and nd.location.valid():
                add({x.k: x.v for x in nd.tags}, f"n{nd.id}", nd.location.lon, nd.location.lat, nd.timestamp)

        def way(self, wy):
            t = {x.k: x.v for x in wy.tags}
            if not ({"shop", "amenity", "craft"} & t.keys()):
                return
            try:
                pts = [(n.lon, n.lat) for n in wy.nodes]
            except osmium.InvalidLocationError:
                return
            add(t, f"w{wy.id}", sum(p[0] for p in pts) / len(pts), sum(p[1] for p in pts) / len(pts), wy.timestamp)

    # Se lee en memoria: osmium no abre rutas con tildes en Windows
    with open(pbf, "rb") as f:
        Handler().apply_buffer(f.read(), "osm.pbf", locations=True, idx="flex_mem")
    if years and max(years) < 2005:  # sin fechas no se sabe cuáles están viejos: mejor conservar los datos anteriores
        raise RuntimeError("el extracto de OSM no trae la fecha de edición de cada elemento")
    return parq, tal


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=os.path.join(HERE, ".cache"))
    ap.add_argument("--out", default=os.path.join(HERE, "..", "data"))
    ap.add_argument("--refresh", action="store_true")
    args = ap.parse_args()
    parq, info = parking(args.cache, args.refresh)
    n_of = len(parq)

    tal = []
    pbf = os.path.join(args.cache, "bogota.osm.pbf")
    if not os.path.exists(pbf):
        raise RuntimeError("falta bogota.osm.pbf: corre primero pipeline/build.py con la misma caché")
    o_parq, o_tal = osm_services(pbf)
    for r in o_parq:
        if all(dist(r, q) > 60 for q in parq[:n_of]):
            parq.append(r)
    # El mismo taller a veces está dos veces en OSM (punto y edificio)
    for t in o_tal:
        if not any(q["tipo"] == "taller" and dist((t["lon"], t["lat"]), (q["lon"], q["lat"])) < 20 and (q["n"] == t["n"] or not t["n"]) for q in tal):
            tal.append(t)

    with open(os.path.join(HERE, "talleres.geojson"), encoding="utf-8") as f:
        for ft in json.load(f)["features"]:
            p, (lon, lat) = ft["properties"], ft["geometry"]["coordinates"][:2]
            tal.append({"id": p["id"], "tipo": p["tipo"], "lon": lon, "lat": lat, "n": p.get("nombre", ""), "com": 1,
                        **{k: p[k] for k in ("serv", "dias", "horas", "nota", "agregado") if p.get(k)}})

    parq.sort(key=lambda r: (r[0], r[1]))
    doc = {
        "generado": datetime.date.today().isoformat(),
        "fuentes": {"parqueaderos": {**info, "puntos": n_of}},
        "campos_parq": ["lon", "lat", "nombre", "direccion", "horario", "cupos", "sello", "privado", "fuente"],
        "parq": parq, "talleres": tal,
    }
    path = os.path.join(args.out, "servicios.json")
    with open(path, "w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps({k: v for k, v in doc.items() if k not in ("parq", "talleres")}, ensure_ascii=False)[:-1])
        for k in ("parq", "talleres"):
            f.write(f',\n"{k}": [\n' + ",\n".join(json.dumps(r, ensure_ascii=False, separators=(",", ":")) for r in doc[k]) + "\n]")
        f.write("\n}\n")
    print(f"Servicios: {n_of} cicloparqueaderos oficiales + {len(parq) - n_of} de OSM; {len(tal)} talleres")


if __name__ == "__main__":
    main()
