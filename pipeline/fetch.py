"""
Descarga de fuentes de datos para CicloBogotá.

- OpenStreetMap (calles y semáforos de Bogotá): extracto de BBBike o, si falla, Overpass API.
- IDU: Red de Biciusuarios / Cicloinfraestructura (datosabiertos.bogota.gov.co, CC BY 4.0).
- IDRD: Ciclovía Bogotá D.C. (datosabiertos.bogota.gov.co, CC BY 4.0).

Todas las descargas se guardan en un directorio de caché para no repetirlas.
"""
import glob
import json
import os
import time
import urllib.parse
import urllib.request

UA = "CicloBogota-data-pipeline/1.0 (+https://github.com)"

# Bogotá urbana + Soacha (la ciclovía Sur 1 llega a Soacha). sur, oeste, norte, este
BBOX = (4.45, -74.25, 4.84, -73.98)

OVERPASS_ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]

CKAN = "https://datosabiertos.bogota.gov.co/api/3/action/package_show?id="
IDU_RED_PACKAGE = "red-biciusuarios-bogota-d-c"
IDRD_CICLOVIA_PACKAGE = "ciclovia-bogota-d-c-area-urbana"

EXCLUDED_HIGHWAYS = (
    "proposed|construction|abandoned|platform|raceway|bus_guideway|escape|"
    "elevator|razed|planned|disused|busway|bus_stop|rest_area|services|steps|"
    "motorway|motorway_link"
)


def _get(url, data=None, timeout=900):
    req = urllib.request.Request(url, data=data, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def is_signal(tags):
    """¿El nodo es un semáforo (vehicular o de cruce peatonal)?"""
    return (tags.get("highway") == "traffic_signals" or tags.get("crossing") == "traffic_signals"
            or tags.get("crossing:signals") == "yes")


# Versión del formato del JSON en caché; si cambia, se regenera desde el .pbf
OSM_CACHE_FORMAT = 2


def _overpass_tile(bbox, tile_path):
    """Descarga las vías y semáforos de un cuadrante (con reintentos y servidores alternos)."""
    s, w, n, e = bbox
    query = f"""
[out:json][timeout:300];
(
  way["highway"]["highway"!~"^({EXCLUDED_HIGHWAYS})$"]["area"!="yes"]({s},{w},{n},{e});
  node["highway"="traffic_signals"]({s},{w},{n},{e});
  node["crossing"="traffic_signals"]({s},{w},{n},{e});
);
out body geom;
"""
    body = urllib.parse.urlencode({"data": query}).encode()
    last_err = None
    for attempt in range(4):
        for ep in OVERPASS_ENDPOINTS:
            try:
                raw = _get(ep, data=body, timeout=400)
                doc = json.loads(raw)
                if "elements" not in doc or (doc.get("remark") and "error" in doc["remark"].lower()):
                    raise RuntimeError("respuesta incompleta: " + str(doc.get("remark")))
                with open(tile_path, "wb") as f:
                    f.write(raw)
                return doc
            except Exception as ex:  # noqa: BLE001
                last_err = ex
                print(f"    {ep.split('/')[2]}: {ex}", flush=True)
                time.sleep(5)
        time.sleep(20 * (attempt + 1))
    raise RuntimeError(f"No se pudo descargar OSM ({bbox}): {last_err}")


BBBIKE_URL = "https://download.bbbike.org/osm/bbbike/Bogota/Bogota.osm.pbf"


def _pbf_to_json(pbf_path, out_path, timestamp):
    """Convierte un extracto .osm.pbf al mismo formato que devuelve Overpass (vías y semáforos)."""
    import osmium

    s, w, n, e = BBOX
    excluded = set(EXCLUDED_HIGHWAYS.split("|"))
    ways = []
    signals = []

    class Handler(osmium.SimpleHandler):
        def node(self, nd):
            if not nd.tags:
                return
            tags = {t.k: t.v for t in nd.tags}
            if not is_signal(tags) or not nd.location.valid():
                return
            lat, lon = nd.location.lat, nd.location.lon
            if s <= lat <= n and w <= lon <= e:
                signals.append({"type": "node", "id": nd.id, "lat": lat, "lon": lon, "tags": tags})

        def way(self, wy):
            hw = wy.tags.get("highway")
            if not hw or hw in excluded or wy.tags.get("area") == "yes":
                return
            try:
                geom = [{"lat": nd.lat, "lon": nd.lon} for nd in wy.nodes]
            except osmium.InvalidLocationError:
                return
            if not any(s <= g["lat"] <= n and w <= g["lon"] <= e for g in geom):
                return
            ways.append({"type": "way", "id": wy.id, "nodes": [nd.ref for nd in wy.nodes],
                         "geometry": geom, "tags": {t.k: t.v for t in wy.tags}})

    Handler().apply_file(pbf_path, locations=True, idx="flex_mem")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump({"osm3s": {"timestamp_osm_base": timestamp}, "cb_format": OSM_CACHE_FORMAT,
                   "elements": signals + ways}, f, separators=(",", ":"))
    print(f"  OSM: {len(signals)} semáforos", flush=True)
    return len(ways)


def _cache_is_current(path):
    """El JSON en caché tiene el formato actual (incluye semáforos)."""
    try:
        with open(path, encoding="utf-8") as f:
            head = f.read(200)
        return f'"cb_format":{OSM_CACHE_FORMAT}' in head
    except OSError:
        return False


def fetch_osm(cache_dir, refresh=False):
    """Calles de Bogotá desde OSM: extracto de BBBike (rápido) o, si falla, Overpass por cuadrantes."""
    path = os.path.join(cache_dir, "osm_bogota.json")
    pbf = os.path.join(cache_dir, "bogota.osm.pbf")
    if os.path.exists(path) and not refresh:
        if _cache_is_current(path):
            return path
        if os.path.exists(pbf):
            print("  OSM: regenerando la caché desde el .pbf (formato nuevo)", flush=True)
            with open(path, encoding="utf-8") as f:
                ts = (json.load(f).get("osm3s") or {}).get("timestamp_osm_base")
            _pbf_to_json(pbf, path, ts)
            return path
    try:
        print(f"  OSM: {BBBIKE_URL}", flush=True)
        req = urllib.request.Request(BBBIKE_URL, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=600) as r:
            raw = r.read()
            lm = r.headers.get("Last-Modified")
        ts = None
        if lm:
            from email.utils import parsedate_to_datetime

            ts = parsedate_to_datetime(lm).strftime("%Y-%m-%dT%H:%M:%SZ")
        pbf = os.path.join(cache_dir, "bogota.osm.pbf")
        with open(pbf, "wb") as f:
            f.write(raw)
        count = _pbf_to_json(pbf, path, ts)
        if count < 10000:
            raise RuntimeError(f"extracto incompleto ({count} vías)")
        print(f"  OSM: {count} vías ({len(raw) / 1e6:.1f} MB, {ts})", flush=True)
        return path
    except Exception as ex:  # noqa: BLE001
        print(f"  BBBike falló ({ex}); se usa Overpass", flush=True)
        return _fetch_osm_overpass(cache_dir, refresh)


def _fetch_osm_overpass(cache_dir, refresh=False, rows=4, cols=3):
    """Calles de Bogotá desde Overpass, pedidas por cuadrantes para no sobrecargar el servidor."""
    path = os.path.join(cache_dir, "osm_bogota.json")
    tiles_dir = os.path.join(cache_dir, "osm_tiles")
    os.makedirs(tiles_dir, exist_ok=True)
    s, w, n, e = BBOX
    dlat, dlon = (n - s) / rows, (e - w) / cols
    ways, signals, timestamp = {}, {}, None
    for r in range(rows):
        for c in range(cols):
            tb = (round(s + r * dlat, 5), round(w + c * dlon, 5), round(s + (r + 1) * dlat, 5), round(w + (c + 1) * dlon, 5))
            tp = os.path.join(tiles_dir, f"tile_{r}_{c}.json")
            if os.path.exists(tp) and not refresh:
                with open(tp, encoding="utf-8") as f:
                    doc = json.load(f)
            else:
                print(f"  Overpass cuadrante {r * cols + c + 1}/{rows * cols} {tb}", flush=True)
                doc = _overpass_tile(tb, tp)
                time.sleep(3)
            timestamp = timestamp or (doc.get("osm3s") or {}).get("timestamp_osm_base")
            for el in doc.get("elements", []):
                if el.get("type") == "way":
                    ways[el["id"]] = el  # las vías que cruzan cuadrantes vienen completas en ambos
                elif el.get("type") == "node" and is_signal(el.get("tags", {})):
                    signals[el["id"]] = el
    if len(ways) < 10000:
        raise RuntimeError(f"Muy pocas vías descargadas ({len(ways)}); se aborta para no publicar un mapa incompleto")
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"osm3s": {"timestamp_osm_base": timestamp}, "cb_format": OSM_CACHE_FORMAT,
                   "elements": list(signals.values()) + list(ways.values())}, f, separators=(",", ":"))
    print(f"  OSM: {len(ways)} vías, {len(signals)} semáforos", flush=True)
    return path


def _ckan_resource(package_id, fmt):
    meta = json.loads(_get(CKAN + package_id, timeout=120))["result"]
    res = [r for r in meta["resources"] if (r.get("format") or "").lower() == fmt.lower()]
    if not res:
        raise RuntimeError(f"{package_id}: no hay recurso {fmt}")
    # Preferir el recurso marcado "actual"; si no, el modificado más recientemente.
    actual = [r for r in res if "actual" in (r.get("name") or "").lower()]
    pick = (actual or sorted(res, key=lambda r: r.get("last_modified") or r.get("created") or "", reverse=True))[0]
    return pick, meta


def _download_geojson(package_id, cache_dir, name, refresh):
    out_dir = os.path.join(cache_dir, name)
    os.makedirs(out_dir, exist_ok=True)
    done = glob.glob(os.path.join(out_dir, "**", "*.geojson"), recursive=True) + glob.glob(
        os.path.join(out_dir, "**", "*.json"), recursive=True
    )
    done = [p for p in done if not p.endswith("_meta.json")]
    if done and not refresh:
        with open(os.path.join(out_dir, "_meta.json"), encoding="utf-8") as f:
            return done[0], json.load(f)
    res, meta = _ckan_resource(package_id, "GeoJSON")
    url = res["url"]
    print(f"  {name}: {url}", flush=True)
    raw = _get(url, timeout=600)
    fname = os.path.join(out_dir, os.path.basename(urllib.parse.urlparse(url).path) or "data.bin")
    with open(fname, "wb") as f:
        f.write(raw)
    if raw[:6] == b"7z\xbc\xaf\x27\x1c":
        import py7zr

        with py7zr.SevenZipFile(fname) as z:
            z.extractall(out_dir)
    elif raw[:2] == b"PK":
        import zipfile

        with zipfile.ZipFile(fname) as z:
            z.extractall(out_dir)
    found = glob.glob(os.path.join(out_dir, "**", "*.geojson"), recursive=True) + glob.glob(
        os.path.join(out_dir, "**", "*.json"), recursive=True
    )
    found = [p for p in found if not p.endswith("_meta.json")]
    if not found:
        raise RuntimeError(f"{name}: no se encontró GeoJSON en la descarga")
    info = {
        "dataset": meta.get("title"),
        "organizacion": (meta.get("organization") or {}).get("title"),
        "licencia": meta.get("license_title"),
        "actualizado": res.get("last_modified") or res.get("created"),
        "url": f"https://datosabiertos.bogota.gov.co/dataset/{package_id}",
    }
    with open(os.path.join(out_dir, "_meta.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, ensure_ascii=False, indent=1)
    return found[0], info


def fetch_idu_red(cache_dir, refresh=False):
    return _download_geojson(IDU_RED_PACKAGE, cache_dir, "idu_red", refresh)


def fetch_idrd_ciclovia(cache_dir, refresh=False):
    return _download_geojson(IDRD_CICLOVIA_PACKAGE, cache_dir, "idrd_ciclovia", refresh)


if __name__ == "__main__":
    import sys

    cache = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), ".cache")
    os.makedirs(cache, exist_ok=True)
    print(fetch_idu_red(cache))
    print(fetch_idrd_ciclovia(cache))
    print(fetch_osm(cache))
