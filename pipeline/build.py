#!/usr/bin/env python3
"""
CicloBogotá – construcción del grafo de rutas.

Une tres fuentes en un solo grafo que la app usa en el celular:
  1. Calles de OpenStreetMap (para poder llegar a cualquier dirección).
  2. Red de Biciusuarios del IDU (tipo oficial de cada tramo de cicloinfraestructura).
     Los tramos oficiales que no existen en OSM se agregan como vías nuevas.
  3. Corredores de la Ciclovía del IDRD (domingos y festivos).
  4. Atajos de la comunidad (pipeline/atajos.geojson): cruces prácticos por parques,
     plazoletas o andenes que no aparecen en los mapas oficiales.
  Además marca los semáforos de OSM para la ruta "Más fluida" y los andenes, que la app
  usa solo como último recurso (despacio, el peatón tiene prioridad): los dibujados aparte
  en OSM (footway=sidewalk / crossing) y, en las calles sin andén dibujado, uno "virtual"
  a lo largo de la calle que se puede recorrer en ambos sentidos.

Uso:
    python pipeline/build.py [--cache DIR] [--out data] [--refresh]
"""
import argparse
import collections
import datetime
import gzip
import heapq
import json
import math
import os
import re
import struct
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fetch  # noqa: E402

FORMAT_VERSION = 2
ATAJOS_PATH = os.path.join(HERE, "atajos.geojson")

# --- Proyección local en metros (suficiente para Bogotá) -------------------
LAT0, LON0 = 4.65, -74.10
KX = math.cos(math.radians(LAT0)) * 111320.0
KY = 110574.0


def proj(lon, lat):
    return (lon - LON0) * KX, (lat - LAT0) * KY


def unproj(x, y):
    return x / KX + LON0, y / KY + LAT0


# --- Clasificación ----------------------------------------------------------
# rt: tipo de vía
(RT_CYCLEWAY, RT_SHARED, RT_RESIDENTIAL, RT_SERVICE, RT_TERTIARY,
 RT_SECONDARY, RT_PRIMARY, RT_TRUNK, RT_WALK, RT_TRACK) = range(10)
ROAD_TYPES = {RT_RESIDENTIAL, RT_SERVICE, RT_TERTIARY, RT_SECONDARY, RT_PRIMARY, RT_TRUNK, RT_SHARED, RT_TRACK}
PATH_TYPES = {RT_CYCLEWAY, RT_WALK, RT_SHARED, RT_TRACK}
# bi: cicloinfraestructura
BI_NONE, BI_SEGREGATED, BI_PAINTED, BI_SHARED = range(4)
# flags
FL_FWD, FL_BWD, FL_IDU, FL_UNPAVED, FL_CONNECTOR, FL_SHORTCUT = 1, 2, 4, 8, 16, 32
# FL_SIDEWALK: la calle tiene andén a lo largo (se puede ir despacio por él, en ambos sentidos).
# FL_ANDEN: el tramo es un andén o cruce peatonal dibujado aparte en OSM (rt = RT_WALK, así las
# versiones anteriores de la app lo tratan como "a pie").
FL_SIDEWALK, FL_ANDEN = 64, 128
# Semáforos: un nodo con semáforo a menos de SIG_R m de una intersección la marca;
# las intersecciones marcadas a menos de SIG_CLUSTER m entre sí cuentan como una sola.
SIG_R, SIG_CLUSTER, SIG_MID = 20.0, 35.0, 25.0
# Una cebra a menos de SIG_CROSS m de una intersección con semáforo también lo tiene
SIG_CROSS = 30.0
# Una ciclorruta que se corta en un cruce y sigue a menos de GAP_M m se une por la cebra o el andén que las conecta
GAP_M = 60.0

# Dominio RBiClase del IDU -> bi
IDU_CLASS = {
    2: BI_SEGREGATED,   # Ciclorruta
    4: BI_SEGREGATED,   # Intersección (cruce de ciclorruta)
    6: BI_SEGREGATED,   # CicloTúnel
    7: BI_SEGREGATED,   # Pompeyano
    8: BI_SEGREGATED,   # Ciclo-puente
    3: BI_PAINTED,      # Bicicarril
    5: BI_PAINTED,      # Carril BusBici
    1: BI_SHARED,       # Espacio compartido
    9: BI_SHARED,       # Ciclo-peatonal
    10: BI_SHARED,      # Peatonal
    11: BI_SHARED,      # Vehicular
    12: BI_SHARED,      # Ciclobarrio
    13: BI_SHARED,      # Vía compartida
}

YES = {"yes", "designated", "permissive", "official"}
UNPAVED = {"unpaved", "gravel", "dirt", "ground", "grass", "sand", "mud", "earth",
           "fine_gravel", "compacted", "pebblestone", "rock", "woodchips"}
ROADS = {
    "residential": RT_RESIDENTIAL, "unclassified": RT_RESIDENTIAL, "road": RT_RESIDENTIAL,
    "living_street": RT_SHARED, "service": RT_SERVICE,
    "tertiary": RT_TERTIARY, "tertiary_link": RT_TERTIARY,
    "secondary": RT_SECONDARY, "secondary_link": RT_SECONDARY,
    "primary": RT_PRIMARY, "primary_link": RT_PRIMARY,
    "trunk": RT_TRUNK, "trunk_link": RT_TRUNK,
    "track": RT_TRACK,
}


SW_ROADS = {"residential", "unclassified", "road", "living_street", "tertiary", "secondary", "primary", "trunk"}
NO_SW = ("no", "none", "separate")


def has_sidewalk(t, hw):
    """¿La calle tiene andén que no está dibujado aparte? (en Bogotá casi todas las calles lo tienen)"""
    if hw not in SW_ROADS or t.get("foot") in ("no", "use_sidepath") or t.get("motorroad") == "yes":
        return False
    s = t.get("sidewalk", t.get("sidewalk:both", ""))
    if s in NO_SW:
        return False
    left, right = t.get("sidewalk:left", ""), t.get("sidewalk:right", "")
    if left in NO_SW and right in NO_SW:
        return False
    explicit = s in ("both", "left", "right", "yes") or left == "yes" or right == "yes"
    # Puentes y túneles de avenidas suelen no tener andén
    if not explicit and hw in ("trunk", "primary") and (t.get("bridge") or t.get("tunnel") or "no") != "no":
        return False
    return True


STREET_NAME = re.compile(r"(Avenida|Calle|Carrera|Transversal|Diagonal|Autopista|Av\.|AK|AC|Cl\.?|Kr\.?|Tv\.?|Dg\.?)\s", re.I)


def classify(t):
    """Devuelve (rt, bi, fwd, bwd, unpaved, flags extra) o None si la bici no puede usar la vía."""
    hw = t.get("highway")
    bic = t.get("bicycle", "")
    acc = t.get("access", "")
    if acc in ("no", "private", "customers", "delivery", "agricultural", "forestry") or t.get("vehicle") in ("no", "private"):
        if bic not in YES:
            return None
    if hw in ROADS and bic in ("no", "use_sidepath"):
        return None
    if hw == "service" and t.get("service") in ("parking_aisle", "drive-through", "emergency_access"):
        return None
    unpaved = t.get("surface") in UNPAVED or (hw == "track" and "surface" not in t)

    cw_vals = [t.get(k, "") for k in ("cycleway", "cycleway:both", "cycleway:right", "cycleway:left")]
    bi = BI_NONE
    if hw == "cycleway" or (hw in ("path", "footway", "pedestrian", "bridleway", "track", "service") and bic == "designated"):
        rt, bi = RT_CYCLEWAY, BI_SEGREGATED
    elif hw in ROADS:
        rt = ROADS[hw]
        if any(v in ("track", "opposite_track") for v in cw_vals):
            bi = BI_SEGREGATED
        elif any(v in ("lane", "opposite_lane", "share_busway", "opposite_share_busway") for v in cw_vals):
            bi = BI_PAINTED
        elif any(v == "shared_lane" for v in cw_vals) or t.get("cyclestreet") == "yes" or t.get("bicycle_road") == "yes":
            bi = BI_SHARED
    elif hw == "pedestrian":
        rt = RT_SHARED if bic in YES else RT_WALK
    elif hw == "footway":
        fw = t.get("footway")
        if fw == "access_aisle" and bic not in YES:
            return None
        # Andén o cruce peatonal: solo como último recurso, despacio. Muchos andenes de avenidas (p. ej. la NQS)
        # están dibujados como sendero sin footway=sidewalk pero con el nombre de la vía: también son andén.
        if bic not in YES and (fw in ("sidewalk", "crossing", "traffic_island") or (fw is None and STREET_NAME.match(t.get("name", "")))):
            return RT_WALK, BI_NONE, True, True, unpaved, FL_ANDEN
        rt = RT_SHARED if bic in YES else RT_WALK
    elif hw in ("path", "bridleway"):
        rt = RT_WALK if bic == "no" else RT_SHARED
    else:
        return None

    ow = t.get("oneway", "")
    if t.get("junction") in ("roundabout", "circular") and ow == "":
        ow = "yes"
    fwd = bwd = True
    if ow in ("yes", "1", "true"):
        bwd = False
    elif ow in ("-1", "reverse"):
        fwd = False
    if t.get("oneway:bicycle") == "no" or any(v.startswith("opposite") for v in cw_vals):
        fwd = bwd = True
    if rt == RT_WALK:
        fwd = bwd = True
    extra = FL_SIDEWALK if hw in ROADS and has_sidewalk(t, hw) else 0
    return rt, bi, fwd, bwd, unpaved, extra


# --- Índice espacial simple ---------------------------------------------------
class SegGrid:
    """Rejilla de segmentos (x1,y1,x2,y2) para búsquedas por cercanía."""

    def __init__(self, x1, y1, x2, y2, cell=15.0):
        self.x1, self.y1, self.x2, self.y2 = x1, y1, x2, y2
        self.cell = cell
        self.cells = collections.defaultdict(list)
        cx1 = np.floor(np.minimum(x1, x2) / cell).astype(np.int64)
        cx2 = np.floor(np.maximum(x1, x2) / cell).astype(np.int64)
        cy1 = np.floor(np.minimum(y1, y2) / cell).astype(np.int64)
        cy2 = np.floor(np.maximum(y1, y2) / cell).astype(np.int64)
        cells = self.cells
        for i in range(len(x1)):
            for cx in range(cx1[i], cx2[i] + 1):
                for cy in range(cy1[i], cy2[i] + 1):
                    cells[(cx, cy)].append(i)
        self.dx = x2 - x1
        self.dy = y2 - y1
        self.len2 = np.maximum(self.dx * self.dx + self.dy * self.dy, 1e-9)
        self.ang = np.degrees(np.arctan2(self.dy, self.dx)) % 180.0

    def candidates(self, x, y, r):
        c = self.cell
        n = int(math.ceil(r / c))
        cx, cy = int(math.floor(x / c)), int(math.floor(y / c))
        out = []
        for i in range(cx - n, cx + n + 1):
            for j in range(cy - n, cy + n + 1):
                v = self.cells.get((i, j))
                if v:
                    out.extend(v)
        return np.unique(np.array(out, dtype=np.int64)) if out else None

    def nearest(self, x, y, r, ang=None, angtol=30.0, mask=None):
        """Índices de segmentos a menos de r m (y paralelos si se da ang), ordenados por distancia."""
        cand = self.candidates(x, y, r)
        if cand is None:
            return [], []
        if mask is not None:
            cand = cand[mask[cand]]
            if len(cand) == 0:
                return [], []
        t = ((x - self.x1[cand]) * self.dx[cand] + (y - self.y1[cand]) * self.dy[cand]) / self.len2[cand]
        t = np.clip(t, 0.0, 1.0)
        px = self.x1[cand] + t * self.dx[cand] - x
        py = self.y1[cand] + t * self.dy[cand] - y
        d = np.sqrt(px * px + py * py)
        ok = d <= r
        if ang is not None:
            da = np.abs(self.ang[cand] - ang) % 180.0
            da = np.minimum(da, 180.0 - da)
            ok &= da <= angtol
        if not ok.any():
            return [], []
        cand, d = cand[ok], d[ok]
        order = np.argsort(d)
        return cand[order], d[order]


def sample_polyline(xs, ys, step):
    """Puntos cada `step` m a lo largo de la polilínea: (x, y, ángulo, distancia acumulada)."""
    out = []
    acc = 0.0
    nxt = step / 2.0
    for i in range(len(xs) - 1):
        dx, dy = xs[i + 1] - xs[i], ys[i + 1] - ys[i]
        L = math.hypot(dx, dy)
        if L < 1e-6:
            continue
        a = math.degrees(math.atan2(dy, dx)) % 180.0
        while nxt <= acc + L:
            t = (nxt - acc) / L
            out.append((xs[i] + t * dx, ys[i] + t * dy, a, nxt))
            nxt += step
        acc += L
    if not out and acc > 0:
        dx, dy = xs[-1] - xs[0], ys[-1] - ys[0]
        out.append(((xs[0] + xs[-1]) / 2, (ys[0] + ys[-1]) / 2, math.degrees(math.atan2(dy, dx)) % 180.0, acc / 2))
    return out, acc


def cut_polyline(xs, ys, s0, s1):
    """Sub-polilínea entre las distancias s0 y s1."""
    pts = []
    acc = 0.0
    for i in range(len(xs) - 1):
        dx, dy = xs[i + 1] - xs[i], ys[i + 1] - ys[i]
        L = math.hypot(dx, dy)
        if L < 1e-9:
            continue
        a, b = acc, acc + L
        if b >= s0 and a <= s1:
            ta = max(0.0, (s0 - a) / L)
            tb = min(1.0, (s1 - a) / L)
            p0 = (xs[i] + ta * dx, ys[i] + ta * dy)
            p1 = (xs[i] + tb * dx, ys[i] + tb * dy)
            if not pts:
                pts.append(p0)
            pts.append(p1)
        acc = b
    return pts


def seg_intersection(ax, ay, bx, by, cx, cy, dx, dy):
    """Intersección propia de AB con CD: (t en AB, u en CD) o None."""
    rx, ry = bx - ax, by - ay
    sx, sy = dx - cx, dy - cy
    den = rx * sy - ry * sx
    if abs(den) < 1e-9:
        return None
    qx, qy = cx - ax, cy - ay
    t = (qx * sy - qy * sx) / den
    u = (qx * ry - qy * rx) / den
    if 0.0 <= t <= 1.0 and 0.0 <= u <= 1.0:
        return t, u
    return None


def simplify(xs, ys, tol):
    """Douglas-Peucker; devuelve índices a conservar."""
    n = len(xs)
    if n <= 2:
        return list(range(n))
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    while stack:
        a, b = stack.pop()
        if b - a < 2:
            continue
        ax, ay, bx, by = xs[a], ys[a], xs[b], ys[b]
        dx, dy = bx - ax, by - ay
        L2 = dx * dx + dy * dy
        best, bi = -1.0, -1
        for i in range(a + 1, b):
            if L2 < 1e-12:
                d = math.hypot(xs[i] - ax, ys[i] - ay)
            else:
                t = max(0.0, min(1.0, ((xs[i] - ax) * dx + (ys[i] - ay) * dy) / L2))
                d = math.hypot(xs[i] - (ax + t * dx), ys[i] - (ay + t * dy))
            if d > best:
                best, bi = d, i
        if best > tol:
            keep[bi] = True
            stack.append((a, bi))
            stack.append((bi, b))
    return [i for i in range(n) if keep[i]]


# --- Construcción --------------------------------------------------------------
def load_lines(path):
    with open(path, encoding="utf-8") as f:
        g = json.load(f)
    for feat in g["features"]:
        geom = feat.get("geometry")
        if not geom:
            continue
        lines = geom["coordinates"] if geom["type"] == "MultiLineString" else [geom["coordinates"]]
        for line in lines:
            if len(line) >= 2:
                yield feat["properties"], line


def join_bike_gaps(edges, coords):
    """Une las ciclorrutas que en el mapa se cortan en un cruce: donde una termina y otra sigue a menos de GAP_M m,
    los pedazos de cebra, andén o sendero que las conectan pasan a ser ciclorruta. Devuelve (tramos, índices unidos)."""
    def infra(e):
        return e[3] == RT_CYCLEWAY or e[4] in (BI_SEGREGATED, BI_PAINTED)

    xy = {}
    for e in edges:
        for n in e[:2]:
            if n not in xy:
                xy[n] = proj(*coords[n])
    inf_adj, oth_adj = collections.defaultdict(list), collections.defaultdict(list)
    for i, e in enumerate(edges):
        for a, b in ((e[0], e[1]), (e[1], e[0])):
            (inf_adj if infra(e) else oth_adj)[a].append((i, b, e[2]))

    def search(src, adj, limit):
        """Dijkstra corto: {nodo: (distancia, tramo, nodo anterior)}"""
        dist, heap = {src: (0.0, None, None)}, [(0.0, src)]
        while heap:
            d, n = heapq.heappop(heap)
            if d > dist[n][0]:
                continue
            for (i, m, L) in adj.get(n, ()):
                # por la calzada solo si no hay cebra o andén
                nd = d + (L if edges[i][3] == RT_WALK else 1.5 * L)
                if nd <= limit and (m not in dist or nd < dist[m][0]):
                    dist[m] = (nd, i, n)
                    heapq.heappush(heap, (nd, m))
        return dist

    promoted = set()
    for d, lst in list(inf_adj.items()):
        if len(lst) != 1:
            continue
        i, other, L = lst[0]
        e = edges[i]
        shp = [proj(*q) for q in e[8]]
        before = (shp[-1] if e[1] == d else shp[0]) if shp else xy[other]
        dx, dy = xy[d][0] - before[0], xy[d][1] - before[1]
        dl = math.hypot(dx, dy) or 1.0
        found = search(d, oth_adj, GAP_M)
        near = sorted((v[0], n) for n, v in found.items() if n != d and n in inf_adj)
        if not near:
            continue
        own = search(d, inf_adj, 1.5 * (3 * near[-1][0] + 80))  # lo que ya se alcanza por la misma ciclorruta
        for dd, t in near:
            if t in own and own[t][0] <= 1.5 * (3 * dd + 80):
                continue
            tx, ty = xy[t][0] - xy[d][0], xy[t][1] - xy[d][1]
            tl = math.hypot(tx, ty) or 1.0
            if dd > 15 and (dx * tx + dy * ty) / (dl * tl) < 0.2:
                continue  # se devuelve: no es la continuación
            n = t
            while n != d:
                _, k, n = found[n]
                if edges[k][3] == RT_WALK:
                    promoted.add(k)
            break
    out = [(e[0], e[1], e[2], RT_CYCLEWAY, BI_SEGREGATED, e[5] & ~FL_ANDEN) + e[6:] if i in promoted else e
           for i, e in enumerate(edges)]
    return out, promoted


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--cache", default=os.path.join(HERE, ".cache"))
    ap.add_argument("--out", default=os.path.join(HERE, "..", "data"))
    ap.add_argument("--refresh", action="store_true", help="volver a descargar todas las fuentes")
    args = ap.parse_args()
    os.makedirs(args.cache, exist_ok=True)
    os.makedirs(args.out, exist_ok=True)

    print("1/7 Descargando fuentes", flush=True)
    idu_path, idu_meta = fetch.fetch_idu_red(args.cache, args.refresh)
    cv_path, cv_meta = fetch.fetch_idrd_ciclovia(args.cache, args.refresh)
    osm_path = fetch.fetch_osm(args.cache, args.refresh)

    # ---- OSM -------------------------------------------------------------------
    print("2/7 Leyendo OpenStreetMap", flush=True)
    with open(osm_path, encoding="utf-8") as f:
        osm = json.load(f)
    osm_ts = (osm.get("osm3s") or {}).get("timestamp_osm_base")
    coords = {}           # node id -> (lon, lat)
    signal_pts = {}       # node id -> (lon, lat) de semáforos
    ways = []             # dicts: nodes, rt, bi, fwd, bwd, unp, name, seg_bi, seg_cv, idu, conn
    names = [""]
    name_idx = {"": 0}
    alt_names = {}

    def name_id(t):
        n = t.get("name") or t.get("official_name") or t.get("alt_name") or t.get("ref") or ""
        alts = [t[k] for k in ("alt_name", "official_name", "old_name", "short_name", "name:es") if t.get(k) and t[k] != n]
        if not n and alts:
            n = alts.pop(0)
        if not n:
            return 0
        key = n + "\x00" + "|".join(alts)
        if key not in name_idx:
            name_idx[key] = len(names)
            names.append(n)
            if alts:
                alt_names[len(names) - 1] = alts
        return name_idx[key]

    for el in osm["elements"]:
        if el.get("type") == "node":
            if fetch.is_signal(el.get("tags", {})):
                signal_pts[el["id"]] = (el["lon"], el["lat"])
            continue
        if el.get("type") != "way" or "geometry" not in el:
            continue
        t = el.get("tags", {})
        c = classify(t)
        if c is None:
            continue
        nodes = el["nodes"]
        geom = el["geometry"]
        if len(nodes) < 2 or len(geom) != len(nodes) or any(g is None for g in geom):
            continue
        rt, bi, fwd, bwd, unp, xfl = c
        for nid, g in zip(nodes, geom):
            coords[nid] = (g["lon"], g["lat"])
            # cruce de ciclorruta con semáforo (los cruces peatonales ya traen el semáforo en su nodo)
            if fetch.is_signal(t) and not xfl & FL_ANDEN:
                signal_pts[nid] = (g["lon"], g["lat"])
        ways.append({
            "nodes": list(nodes), "rt": rt, "bi": bi, "fwd": fwd, "bwd": bwd, "unp": unp, "xfl": xfl,
            "name": name_id(t), "seg_bi": [0] * (len(nodes) - 1), "seg_cv": [0] * (len(nodes) - 1),
            "idu": False, "conn": False, "atajo": False,
        })
    del osm
    print(f"   {len(ways)} vías utilizables, {len(coords)} nodos, {len(signal_pts)} semáforos", flush=True)

    # Segmentos OSM en un arreglo global
    seg_way, seg_i = [], []
    X1, Y1, X2, Y2 = [], [], [], []
    for wi, w in enumerate(ways):
        ns = w["nodes"]
        for i in range(len(ns) - 1):
            x1, y1 = proj(*coords[ns[i]])
            x2, y2 = proj(*coords[ns[i + 1]])
            seg_way.append(wi)
            seg_i.append(i)
            X1.append(x1); Y1.append(y1); X2.append(x2); Y2.append(y2)
    seg_way = np.array(seg_way, dtype=np.int64)
    seg_i = np.array(seg_i, dtype=np.int64)
    X1, Y1, X2, Y2 = (np.array(a) for a in (X1, Y1, X2, Y2))
    seg_rt = np.array([ways[w]["rt"] for w in seg_way], dtype=np.int8)
    seg_len = np.hypot(X2 - X1, Y2 - Y1)
    grid = SegGrid(X1, Y1, X2, Y2, cell=15.0)
    # Los andenes no participan en el cruce con el IDU ni en las conexiones de tramos nuevos y atajos
    not_anden = np.array([not (ways[w]["xfl"] & FL_ANDEN) for w in seg_way], dtype=bool)
    is_path = np.isin(seg_rt, list(PATH_TYPES)) & not_anden
    is_road = np.isin(seg_rt, list(ROAD_TYPES - {RT_TRACK}))
    print(f"   {len(seg_way)} segmentos indexados", flush=True)

    # ---- IDU: asignar tipo oficial a segmentos OSM --------------------------------
    print("3/7 Cruzando la red oficial del IDU con OSM", flush=True)
    STEP = 5.0
    votes = collections.defaultdict(collections.Counter)  # seg -> Counter(bi)
    idu_lines = []
    km_total = km_matched = 0.0
    uncovered_runs = []  # (xs, ys, s0, s1, bi)
    for props, line in load_lines(idu_path):
        bi = IDU_CLASS.get(props.get("RBiClase"), BI_SHARED)
        xs, ys = zip(*(proj(p[0], p[1]) for p in line))
        samples, L = sample_polyline(xs, ys, STEP)
        km_total += L / 1000
        covered = []
        for (x, y, a, s) in samples:
            # Prioridad: vías tipo sendero/cicloruta en OSM; si no, la calle (bicicarril o ciclorruta en andén).
            idx, _ = grid.nearest(x, y, 9.0, a, 30.0, is_path)
            if len(idx) == 0:
                r = 10.0 if bi in (BI_PAINTED, BI_SHARED) else 6.0
                idx, _ = grid.nearest(x, y, r, a, 30.0, is_road)
            if len(idx):
                votes[int(idx[0])][bi] += 1
                covered.append(True)
            else:
                covered.append(False)
        km_matched += STEP * sum(covered) / 1000
        # tramos no cubiertos por OSM (se agregan como vías nuevas)
        i = 0
        while i < len(samples):
            if covered[i]:
                i += 1
                continue
            j = i
            while j + 1 < len(samples) and not covered[j + 1]:
                j += 1
            s0 = max(0.0, samples[i][3] - STEP / 2)
            s1 = min(L, samples[j][3] + STEP / 2)
            if s1 - s0 >= 20.0:
                uncovered_runs.append((xs, ys, s0, s1, bi))
            i = j + 1

    for s, cnt in votes.items():
        if cnt and STEP * sum(cnt.values()) >= 0.5 * seg_len[s]:
            ways[seg_way[s]]["seg_bi"][seg_i[s]] = cnt.most_common(1)[0][0]
    # Rellenar huecos cortos dentro de una vía
    for w in ways:
        sb = w["seg_bi"]
        for i in range(1, len(sb) - 1):
            if sb[i] == 0 and sb[i - 1] and sb[i - 1] == sb[i + 1]:
                sb[i] = sb[i - 1]
    print(f"   Red IDU: {km_total:.0f} km; {km_matched:.0f} km encontrados en OSM; "
          f"{sum(r[3] - r[2] for r in uncovered_runs) / 1000:.0f} km se agregan como vías nuevas ({len(uncovered_runs)} tramos)", flush=True)

    # ---- Ciclovía -------------------------------------------------------------------
    print("4/7 Ubicando los corredores de Ciclovía", flush=True)
    with open(cv_path, encoding="utf-8") as f:
        cv_geo = json.load(f)
    cv_info = []
    cv_votes = collections.defaultdict(collections.Counter)
    road_or_shared = np.isin(seg_rt, [RT_RESIDENTIAL, RT_SERVICE, RT_TERTIARY, RT_SECONDARY, RT_PRIMARY, RT_TRUNK, RT_SHARED])
    cv_features_out = []
    for k, feat in enumerate(cv_geo["features"]):
        p = feat["properties"]
        get = lambda pref: next((v for kk, v in p.items() if kk.lower().startswith(pref)), "")  # noqa: E731
        info = {
            "id": get("identificador"), "nombre": get("nombre"), "direccion": get("direcci"),
            "horario": get("horario"), "estado": get("estado"),
        }
        cv_info.append(info)
        geom = feat["geometry"]
        lines = geom["coordinates"] if geom["type"] == "MultiLineString" else [geom["coordinates"]]
        out_lines = []
        for line in lines:
            xs, ys = zip(*(proj(q[0], q[1]) for q in line))
            samples, _ = sample_polyline(xs, ys, STEP)
            for (x, y, a, s) in samples:
                idx, _ = grid.nearest(x, y, 15.0, a, 30.0, road_or_shared)
                if len(idx):
                    cv_votes[int(idx[0])][k + 1] += 1
            out_lines.append([[round(q[0], 6), round(q[1], 6)] for q in line])
        cv_features_out.append({"type": "Feature", "properties": {**info, "cv": k + 1},
                                "geometry": {"type": "MultiLineString", "coordinates": out_lines}})
    n_cv = 0
    for s, cnt in cv_votes.items():
        if STEP * sum(cnt.values()) >= 0.4 * seg_len[s]:
            ways[seg_way[s]]["seg_cv"][seg_i[s]] = cnt.most_common(1)[0][0]
            n_cv += 1
    for w in ways:
        sc = w["seg_cv"]
        for i in range(1, len(sc) - 1):
            if sc[i] == 0 and sc[i - 1] and sc[i - 1] == sc[i + 1]:
                sc[i] = sc[i - 1]
    print(f"   {len(cv_info)} corredores, {n_cv} segmentos de calle marcados", flush=True)

    # ---- Agregar tramos IDU que faltan en OSM -----------------------------------------
    print("5/7 Agregando tramos oficiales que faltan en OSM y atajos de la comunidad", flush=True)
    next_id = [1 << 40]

    def new_node(x, y):
        nid = next_id[0]
        next_id[0] += 1
        coords[nid] = unproj(x, y)
        return nid

    insertions = collections.defaultdict(list)   # global seg -> [(t, nid)]
    endpoint_grid = {}                            # celda 3 m -> nid (para unir extremos)

    def find_endpoint(x, y):
        key = (round(x / 3.0), round(y / 3.0))
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                nid = endpoint_grid.get((key[0] + dx, key[1] + dy))
                if nid is not None:
                    return nid
        return None

    def nearest_osm_node(x, y, r):
        idx, d = grid.nearest(x, y, r, mask=not_anden)
        best, bd = None, r
        for s in idx[:12]:
            for (px, py, nid) in ((X1[s], Y1[s], ways[seg_way[s]]["nodes"][seg_i[s]]),
                                  (X2[s], Y2[s], ways[seg_way[s]]["nodes"][seg_i[s] + 1])):
                dd = math.hypot(px - x, py - y)
                if dd < bd:
                    best, bd = nid, dd
        return best, bd

    def node_on_segment(s, u, x, y):
        """Nodo en el segmento OSM s a la fracción u (reusa el extremo si está a menos de 3 m)."""
        w = ways[seg_way[s]]
        L = seg_len[s]
        if u * L < 3.0:
            return w["nodes"][seg_i[s]]
        if (1 - u) * L < 3.0:
            return w["nodes"][seg_i[s] + 1]
        nid = new_node(x, y)
        insertions[s].append((u, nid))
        return nid

    added_ways = []
    n_conn = n_cross = 0

    def add_run(pts, kind, bi=BI_NONE, name=0):
        """Agrega una polilínea nueva (tramo IDU o atajo) cruzándola con las calles OSM."""
        nonlocal n_conn, n_cross
        if len(pts) < 2:
            return False
        seq = []  # (x, y, nid or None)
        for i in range(len(pts) - 1):
            (ax, ay), (bx, by) = pts[i], pts[i + 1]
            seq.append((ax, ay, None))
            mx, my = (ax + bx) / 2, (ay + by) / 2
            r = math.hypot(bx - ax, by - ay) / 2 + 1
            cand = grid.candidates(mx, my, r)
            hits = []
            if cand is not None:
                for s in cand:
                    if seg_rt[s] == RT_WALK or not not_anden[s]:
                        continue
                    res = seg_intersection(ax, ay, bx, by, X1[s], Y1[s], X2[s], Y2[s])
                    if res:
                        hits.append((res[0], res[1], int(s)))
            for (t, u, s) in sorted(hits):
                ix, iy = ax + t * (bx - ax), ay + t * (by - ay)
                seq.append((ix, iy, node_on_segment(s, u, ix, iy)))
                n_cross += 1
        seq.append((pts[-1][0], pts[-1][1], None))
        node_list = []
        for k, (x, y, nid) in enumerate(seq):
            if nid is None:
                if k == 0 or k == len(seq) - 1:
                    nid = find_endpoint(x, y)
                    if nid is None and kind == "atajo":
                        # El atajo empieza o termina sobre una vía: se inserta un nodo en ella
                        idx, d = grid.nearest(x, y, 120.0, mask=not_anden)
                        if len(idx):
                            s = int(idx[0])
                            u = ((x - X1[s]) * (X2[s] - X1[s]) + (y - Y1[s]) * (Y2[s] - Y1[s])) / max(seg_len[s] ** 2, 1e-9)
                            u = min(1.0, max(0.0, u))
                            px, py = X1[s] + u * (X2[s] - X1[s]), Y1[s] + u * (Y2[s] - Y1[s])
                            nid = node_on_segment(s, u, px, py)
                            if d[0] > 1.0:  # tramo corto hasta la vía
                                ep = new_node(x, y)
                                added_ways.append({"nodes": [ep, nid], "kind": "conn"})
                                n_conn += 1
                                nid = ep
                    if nid is None:
                        onid, d = nearest_osm_node(x, y, 20.0 if kind == "idu" else 40.0)
                        if onid is not None and d < 1.0:
                            nid = onid  # coincide con un nodo OSM: se usa directamente
                        else:
                            nid = new_node(x, y)
                            if onid is not None:
                                added_ways.append({"nodes": [nid, onid], "kind": "conn"})
                                n_conn += 1
                        endpoint_grid[(round(x / 3.0), round(y / 3.0))] = nid
                else:
                    nid = new_node(x, y)
            if not node_list or node_list[-1] != nid:
                node_list.append(nid)
        if len(node_list) >= 2:
            added_ways.append({"nodes": node_list, "kind": kind, "bi": bi, "name": name})
            return True
        return False

    for (xs, ys, s0, s1, bi) in uncovered_runs:
        add_run(cut_polyline(xs, ys, s0, s1), "idu", bi)
    n_idu_new = sum(1 for a in added_ways if a["kind"] == "idu")

    # Atajos de la comunidad
    atajos_info = []
    if os.path.exists(ATAJOS_PATH):
        for props, line in load_lines(ATAJOS_PATH):
            nombre = (props.get("nombre") or "").strip()
            pts = [proj(p[0], p[1]) for p in line]
            if add_run(pts, "atajo", BI_NONE, name_id({"name": nombre}) if nombre else 0):
                atajos_info.append({"nombre": nombre, "nota": props.get("nota", "")})

    # Insertar nodos nuevos dentro de las vías OSM cruzadas
    by_way = collections.defaultdict(list)
    for s, lst in insertions.items():
        for (u, nid) in lst:
            by_way[int(seg_way[s])].append((int(seg_i[s]), u, nid))
    for wi, lst in by_way.items():
        w = ways[wi]
        lst.sort()
        nodes, sbi, scv = [w["nodes"][0]], [], []
        j = 0
        for i in range(len(w["nodes"]) - 1):
            while j < len(lst) and lst[j][0] == i:
                nodes.append(lst[j][2]); sbi.append(w["seg_bi"][i]); scv.append(w["seg_cv"][i])
                j += 1
            nodes.append(w["nodes"][i + 1]); sbi.append(w["seg_bi"][i]); scv.append(w["seg_cv"][i])
        w["nodes"], w["seg_bi"], w["seg_cv"] = nodes, sbi, scv

    for aw in added_ways:
        n = len(aw["nodes"]) - 1
        base = {"nodes": aw["nodes"], "fwd": True, "bwd": True, "unp": False, "xfl": 0, "seg_cv": [0] * n,
                "idu": False, "conn": False, "atajo": False}
        if aw["kind"] == "conn":
            ways.append({**base, "rt": RT_SHARED, "bi": BI_NONE, "name": 0, "seg_bi": [0] * n, "conn": True})
        elif aw["kind"] == "atajo":
            ways.append({**base, "rt": RT_SHARED, "bi": BI_NONE, "name": aw["name"], "seg_bi": [0] * n, "atajo": True})
        else:
            ways.append({**base, "rt": RT_CYCLEWAY, "bi": aw["bi"], "name": 0, "seg_bi": [aw["bi"]] * n, "idu": True})
    print(f"   {n_idu_new} tramos nuevos del IDU, {len(atajos_info)} atajos, {n_conn} conexiones, {n_cross} cruces con calles", flush=True)

    # ---- Nombrar ciclorrutas sin nombre con la calle paralela ---------------------------
    # (así la navegación dice "por Avenida Calle 80 (ciclorruta)" en vez de "por la ciclorruta")
    named_road = is_road & np.array([ways[w]["name"] > 0 for w in seg_way], dtype=bool)
    n_named = n_side = 0
    for w in ways:
        if w["name"] or w["conn"] or w["atajo"] or w["rt"] not in (RT_CYCLEWAY, RT_SHARED, RT_WALK):
            continue
        xy = [proj(*coords[n]) for n in w["nodes"]]
        samples, _ = sample_polyline([p[0] for p in xy], [p[1] for p in xy], 20.0)
        cnt = collections.Counter()
        for (x, y, a, s) in samples:
            idx, _ = grid.nearest(x, y, 30.0, a, 25.0, named_road)
            if len(idx):
                cnt[ways[seg_way[idx[0]]]["name"]] += 1
        if cnt:
            nid, c = cnt.most_common(1)[0]
            if c >= 0.6 * len(samples):
                w["name"] = nid
                n_named += 1
                # Un sendero peatonal que va junto a una calle es su andén (p. ej. los de la NQS, dibujados
                # aparte sin footway=sidewalk): se puede rodar por él despacio, no solo caminar
                if w["rt"] == RT_WALK and not w["idu"] and not (w["xfl"] & FL_ANDEN) and not any(w["seg_bi"]):
                    w["xfl"] |= FL_ANDEN
                    n_side += 1
    print(f"   {n_named} ciclorrutas/senderos sin nombre toman el nombre de la calle paralela"
          f" ({n_side} senderos junto a una calle quedan como andén)", flush=True)

    # ---- Topología ------------------------------------------------------------------
    print("6/7 Construyendo el grafo", flush=True)
    use = collections.Counter()
    use_road = collections.Counter()  # lo mismo sin contar los andenes
    for w in ways:
        ns = w["nodes"]
        cnt = (use,) if w["xfl"] & FL_ANDEN else (use, use_road)
        for c in cnt:
            for nid in ns:
                c[nid] += 1
            c[ns[0]] += 1
            c[ns[-1]] += 1
    vertex = {nid for nid, c in use.items() if c >= 2}
    road_vertex = {nid for nid, c in use_road.items() if c >= 2}
    # cortar también donde cambia el tipo de tramo
    for w in ways:
        sb, sc, ns = w["seg_bi"], w["seg_cv"], w["nodes"]
        for i in range(1, len(ns) - 1):
            if sb[i] != sb[i - 1] or sc[i] != sc[i - 1]:
                vertex.add(ns[i])
                road_vertex.add(ns[i])

    edges = []  # (u_nid, v_nid, length, rt, bi, flags, cv, name, shape[(lon,lat)], semáforos internos[nid])
    for w in ways:
        ns = w["nodes"]
        start = 0
        for i in range(1, len(ns)):
            if ns[i] in vertex or i == len(ns) - 1:
                piece = ns[start:i + 1]
                if len(piece) >= 2 and piece[0] != piece[-1] or len(piece) > 2:
                    xy = [proj(*coords[n]) for n in piece]
                    L = sum(math.hypot(xy[k + 1][0] - xy[k][0], xy[k + 1][1] - xy[k][1]) for k in range(len(xy) - 1))
                    if L > 0.05:
                        bi_seg = w["seg_bi"][start] or w["bi"]
                        # tipo OSM en la vía tiene prioridad si es mejor que el del IDU
                        if w["bi"] and w["seg_bi"][start]:
                            bi_seg = min(w["bi"], w["seg_bi"][start])
                        fl = (FL_FWD if w["fwd"] else 0) | (FL_BWD if w["bwd"] else 0)
                        if w["idu"] or w["seg_bi"][start]:
                            fl |= FL_IDU
                        if w["unp"]:
                            fl |= FL_UNPAVED
                        if w["conn"]:
                            fl |= FL_CONNECTOR
                        if w["atajo"]:
                            fl |= FL_SHORTCUT
                        fl |= w["xfl"]
                        keep = simplify([p[0] for p in xy], [p[1] for p in xy], 1.0)
                        shape = [coords[piece[k]] for k in keep[1:-1]]
                        sig_in = [n for n in piece[1:-1] if n in signal_pts]
                        edges.append((piece[0], piece[-1], L, w["rt"], bi_seg, fl, w["seg_cv"][start], w["name"], shape, sig_in))
                start = i

    # Componente conexa más grande
    parent = {}

    def find(a):
        while parent.setdefault(a, a) != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    for e in edges:
        ra, rb = find(e[0]), find(e[1])
        if ra != rb:
            parent[ra] = rb
    comp = collections.Counter(find(e[0]) for e in edges)
    main_root = comp.most_common(1)[0][0]
    edges = [e for e in edges if find(e[0]) == main_root]
    edges, crossings = join_bike_gaps(edges, coords)
    print(f"   {len(crossings)} cebras y andenes cortos unen ciclorrutas que se cortaban en un cruce", flush=True)

    # ---- Semáforos ------------------------------------------------------------------
    # Cada tramo guarda: bit 0 = hay semáforo al llegar a v (sentido u->v), bit 1 = al llegar a u
    # (sentido v->u), bits 2-3 = semáforos a mitad de cuadra (p. ej. cruces peatonales).
    # Solo cuentan las vías (no los andenes): si no, los nodos de los andenes unirían cruces vecinos en uno
    deg = collections.Counter()
    for e in edges:
        if e[5] & FL_ANDEN:
            continue
        deg[e[0]] += 1
        deg[e[1]] += 1
    sig_cells = collections.defaultdict(list)
    for nid, (lon, lat) in signal_pts.items():
        x, y = proj(lon, lat)
        sig_cells[(int(x // SIG_R), int(y // SIG_R))].append((x, y))

    def near_signal(x, y, r):
        cx, cy = int(x // SIG_R), int(y // SIG_R)
        n = int(math.ceil(r / SIG_R))
        for i in range(cx - n, cx + n + 1):
            for j in range(cy - n, cy + n + 1):
                for (px, py) in sig_cells.get((i, j), ()):
                    if math.hypot(px - x, py - y) <= r:
                        return True
        return False

    # Los cruces peatonales parten las calles en nodos nuevos: esos nodos no son intersecciones (no se
    # agrupan con las esquinas vecinas); su semáforo cuenta como uno a mitad de cuadra.
    flagged, split_sig = set(), set()
    for v, dg in deg.items():
        if v not in road_vertex:
            if v in signal_pts:
                split_sig.add(v)
        elif v in signal_pts or (dg >= 3 and near_signal(*proj(*coords[v]), SIG_R)):
            flagged.add(v)
    # Intersecciones marcadas muy cercanas (calzadas dobles) = un solo semáforo
    fl_cells = collections.defaultdict(list)
    for v in flagged:
        x, y = proj(*coords[v])
        fl_cells[(int(x // SIG_CLUSTER), int(y // SIG_CLUSTER))].append((v, x, y))
    cl_parent = {v: v for v in flagged}

    def cl_find(a):
        while cl_parent[a] != a:
            cl_parent[a] = cl_parent[cl_parent[a]]
            a = cl_parent[a]
        return a

    for (cx, cy), lst in fl_cells.items():
        near = [q for i in (cx - 1, cx, cx + 1) for j in (cy - 1, cy, cy + 1) for q in fl_cells.get((i, j), ())]
        for (v, x, y) in lst:
            for (w2, x2, y2) in near:
                if v != w2 and math.hypot(x - x2, y - y2) <= SIG_CLUSTER:
                    ra, rb = cl_find(v), cl_find(w2)
                    if ra != rb:
                        cl_parent[ra] = rb

    def near_flagged(x, y, r):
        cx, cy = int(x // SIG_CLUSTER), int(y // SIG_CLUSTER)
        for i in (cx - 1, cx, cx + 1):
            for j in (cy - 1, cy, cy + 1):
                for (_, px, py) in fl_cells.get((i, j), ()):
                    if math.hypot(px - x, py - y) <= r:
                        return True
        return False

    split_sig = {v for v in split_sig if not near_flagged(*proj(*coords[v]), SIG_MID)}
    # Cebras de una intersección con semáforo: quien se baja al andén y cruza por ellas también espera. Sin esto,
    # a la ruta le salía "más barato" rodear cada esquina por el andén que seguir derecho por la ciclorruta.
    on_walk, on_road = set(), set()
    for e in edges:
        (on_walk if e[3] == RT_WALK else on_road).update(e[:2])
    for i in crossings:
        on_walk.update(edges[i][:2])
    cross_cl = {}
    for v in on_walk & on_road:
        if v in flagged or v in split_sig:
            continue
        x, y = proj(*coords[v])
        cx, cy = int(x // SIG_CLUSTER), int(y // SIG_CLUSTER)
        near = [(math.hypot(px - x, py - y), q) for i in (cx - 1, cx, cx + 1) for j in (cy - 1, cy, cy + 1)
                for (q, px, py) in fl_cells.get((i, j), ())]
        near = [t for t in near if t[0] <= SIG_CROSS]
        if near:
            cross_cl[v] = cl_find(min(near)[1])

    # Los nodos del separador, entre las dos calzadas de una misma intersección, son parte de ella: si no, la
    # ciclorruta que cruza una avenida doble contaba dos semáforos y la calzada solo uno.
    road_adj = collections.defaultdict(list)
    for i, e in enumerate(edges):
        if e[3] != RT_WALK:
            road_adj[e[0]].append((e[1], e[2]))
            road_adj[e[1]].append((e[0], e[2]))
    inner = {}
    for f in flagged:
        dist, heap = {f: (0.0, None)}, [(0.0, f)]
        while heap:
            d, n = heapq.heappop(heap)
            if d > dist[n][0]:
                continue
            if n in flagged and n != f:
                if cl_find(n) == cl_find(f):
                    q = dist[n][1]
                    while q != f:
                        inner[q] = cl_find(f)
                        q = dist[q][1]
                continue
            for (m, L) in road_adj[n]:
                if d + L <= 45.0 and (m not in dist or d + L < dist[m][0]):
                    dist[m] = (d + L, n)
                    heapq.heappush(heap, (d + L, m))

    # El semáforo se cuenta una vez: al entrar a la zona de la intersección (esquinas, separador y cebras)
    def sig_zone(n):
        return cl_find(n) if n in flagged else inner.get(n) or cross_cl.get(n)

    esg_list = []
    n_mid = len(split_sig)
    for e in edges:
        u, v = e[0], e[1]
        zu, zv = sig_zone(u), sig_zone(v)
        b = 0
        if (zv is not None and zv != zu) or v in split_sig:
            b |= 1
        if (zu is not None and zu != zv) or u in split_sig:
            b |= 2
        mid = sum(1 for n in e[9] if not near_flagged(*proj(*coords[n]), SIG_MID))
        n_mid += mid
        b |= min(3, mid) << 2
        esg_list.append(b)
    n_sig_clusters = len({cl_find(v) for v in flagged})
    print(f"   Semáforos: {n_sig_clusters} intersecciones, {n_mid} a mitad de cuadra, {len(cross_cl)} cebras", flush=True)

    # Ordenar nodos espacialmente (mejor compresión y localidad)
    vids = sorted({e[0] for e in edges} | {e[1] for e in edges},
                  key=lambda n: (round(coords[n][1] * 200), coords[n][0]))
    vindex = {n: i for i, n in enumerate(vids)}
    N, M = len(vids), len(edges)
    S = sum(len(e[8]) for e in edges)
    print(f"   {N} nodos, {M} tramos, {S} puntos de forma", flush=True)

    # ---- Escritura --------------------------------------------------------------------
    print("7/7 Escribiendo archivos", flush=True)
    nodes_arr = np.zeros(2 * N, dtype="<i4")
    for i, n in enumerate(vids):
        lon, lat = coords[n]
        nodes_arr[2 * i] = round(lon * 1e6)
        nodes_arr[2 * i + 1] = round(lat * 1e6)
    eu = np.array([vindex[e[0]] for e in edges], dtype="<u4")
    ev = np.array([vindex[e[1]] for e in edges], dtype="<u4")
    elen = np.array([max(1, round(e[2] * 10)) for e in edges], dtype="<u4")
    ename = np.array([e[7] for e in edges], dtype="<u4")
    eshape = np.zeros(M + 1, dtype="<u4")
    shape = np.zeros(2 * S, dtype="<i4")
    k = 0
    for i, e in enumerate(edges):
        eshape[i] = k
        for (lon, lat) in e[8]:
            shape[2 * k] = round(lon * 1e6)
            shape[2 * k + 1] = round(lat * 1e6)
            k += 1
    eshape[M] = k
    ert = np.array([e[3] for e in edges], dtype="u1")
    ebi = np.array([e[4] for e in edges], dtype="u1")
    efl = np.array([e[5] for e in edges], dtype="u1")
    ecv = np.array([e[6] for e in edges], dtype="u1")
    esg = np.array(esg_list, dtype="u1")
    header = struct.pack("<4sIIII12x", b"CBG1", FORMAT_VERSION, N, M, S)
    blob = b"".join([header, nodes_arr.tobytes(), eu.tobytes(), ev.tobytes(), elen.tobytes(), ename.tobytes(),
                     eshape.tobytes(), shape.tobytes(), ert.tobytes(), ebi.tobytes(), efl.tobytes(), ecv.tobytes(),
                     esg.tobytes()])
    with open(os.path.join(args.out, "graph.bin.gz"), "wb") as f:
        f.write(gzip.compress(blob, compresslevel=9, mtime=0))

    with open(os.path.join(args.out, "names.json"), "w", encoding="utf-8") as f:
        json.dump({"n": names, "alt": {str(k): v for k, v in alt_names.items()}}, f, ensure_ascii=False, separators=(",", ":"))
    with open(os.path.join(args.out, "ciclovia.geojson"), "w", encoding="utf-8") as f:
        json.dump({"type": "FeatureCollection", "features": cv_features_out}, f, ensure_ascii=False, separators=(",", ":"))

    km = collections.Counter()
    for e in edges:
        km[("bi", e[4])] += e[2] / 1000
        if e[5] & FL_ANDEN:
            km["anden"] += e[2] / 1000
        if e[5] & FL_SIDEWALK:
            km["sidewalk"] += e[2] / 1000
    now = datetime.datetime.now(datetime.timezone.utc)
    meta = {
        "version": now.strftime("%Y%m%d%H%M"),
        "generado": now.isoformat(timespec="seconds"),
        "formato": FORMAT_VERSION,
        "fuentes": {
            "osm": {"nombre": "OpenStreetMap", "licencia": "ODbL", "fecha": osm_ts, "url": "https://www.openstreetmap.org/copyright"},
            "idu": idu_meta,
            "idrd": cv_meta,
        },
        "estadisticas": {
            "nodos": N, "tramos": M,
            "km_segregada": round(km[("bi", BI_SEGREGATED)]), "km_bicicarril": round(km[("bi", BI_PAINTED)]),
            "km_compartida": round(km[("bi", BI_SHARED)]),
            "km_andenes": round(km["anden"]), "km_calles_con_anden": round(km["sidewalk"]),
            "km_idu_agregados": round(sum(r[3] - r[2] for r in uncovered_runs) / 1000),
            "semaforos": n_sig_clusters + n_mid, "atajos": len(atajos_info),
        },
        "ciclovia": cv_info,
        "atajos": atajos_info,
        "bytes": {"graph": os.path.getsize(os.path.join(args.out, "graph.bin.gz"))},
    }
    with open(os.path.join(args.out, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    print(f"   graph.bin.gz: {meta['bytes']['graph'] / 1e6:.1f} MB (sin comprimir {len(blob) / 1e6:.1f} MB)", flush=True)
    print("Listo.", json.dumps(meta["estadisticas"], ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
