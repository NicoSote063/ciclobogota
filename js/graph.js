// CicloBogotá – grafo de rutas y motor A* (corre en el celular, sin servidor).

export const RT = { CYCLEWAY: 0, SHARED: 1, RESIDENTIAL: 2, SERVICE: 3, TERTIARY: 4, SECONDARY: 5, PRIMARY: 6, TRUNK: 7, WALK: 8, TRACK: 9 };
export const BI = { NONE: 0, SEGREGATED: 1, PAINTED: 2, SHARED: 3 };
export const FL = { FWD: 1, BWD: 2, IDU: 4, UNPAVED: 8, CONNECTOR: 16, SHORTCUT: 32 };

const LAT0 = 4.65, LON0 = -74.10;
const KX = Math.cos((LAT0 * Math.PI) / 180) * 111320, KY = 110574;
export const proj = (lon, lat) => [(lon - LON0) * KX, (lat - LAT0) * KY];
export const unproj = (x, y) => [x / KX + LON0, y / KY + LAT0];
export function distM(a, b) {
  const dx = (a[0] - b[0]) * KX, dy = (a[1] - b[1]) * KY;
  return Math.hypot(dx, dy);
}

// Categorías de los tramos de la ruta (de más segura a menos segura). Sus colores son
// solo para la ruta: la red existente se pinta en verde (NET en app.js) para no confundirlas.
export const CAT = {
  ciclorruta: { label: 'Ciclorruta', color: '#1d4ed8', safe: true },
  bicicarril: { label: 'Bicicarril', color: '#0ea5e9', safe: true },
  ciclovia: { label: 'Ciclovía', color: '#7e22ce', safe: true },
  atajo: { label: 'Atajo (despacio)', color: '#db2777', safe: true },
  tranquila: { label: 'Calle tranquila', color: '#f0b400', safe: false },
  trafico: { label: 'Calle con tráfico', color: '#f2711c', safe: false },
  avenida: { label: 'Avenida sin cicloinfra', color: '#e02424', safe: false },
  pie: { label: 'A pie con la bici', color: '#6b7280', safe: false },
};

// Perfiles: multiplicador del costo por metro según el tipo de vía, y metros "equivalentes"
// que cuesta cada semáforo (sig). Un semáforo hace esperar en promedio ~20 s (≈ 90 m pedaleando).
export const PROFILES = {
  segura: {
    seg: 1.0, painted: 1.15, paintedBig: 1.4, shared: 1.35, cv: 0.95, unpaved: 1.3, shortcut: 1.1, sig: 30,
    //   cicl  comp  resi  serv  terc  secu  prim  tron  pie   trocha
    rt: [1.05, 1.4, 1.7, 1.8, 2.4, 3.3, 4.5, 8.0, 3.5, 2.2],
  },
  rapida: {
    seg: 1.0, painted: 1.0, paintedBig: 1.05, shared: 1.05, cv: 0.95, unpaved: 1.2, shortcut: 1.15, sig: 90,
    rt: [1.0, 1.15, 1.1, 1.2, 1.15, 1.25, 1.5, 2.5, 3.0, 1.4],
  },
  // Pocas paradas: evita semáforos y tramos caminando, sin dejar de lado la seguridad
  fluida: {
    seg: 1.0, painted: 1.1, paintedBig: 1.3, shared: 1.2, cv: 0.95, unpaved: 1.35, shortcut: 1.05, sig: 320,
    rt: [1.0, 1.25, 1.35, 1.45, 1.7, 2.2, 3.0, 5.0, 8.0, 1.8],
  },
};
export const PROFILE_KEYS = ['segura', 'rapida', 'fluida'];
const MIN_FACTOR = 0.95;
export const SIGNAL_WAIT = 20; // segundos promedio por semáforo

// Velocidades (km/h) para estimar el tiempo
function speedKmh(rt, bi, cvOn, unpaved, shortcut) {
  let v;
  if (rt === RT.WALK) return 4.5;
  if (shortcut) return 11;
  if (cvOn) v = 15;
  else if (bi === BI.SEGREGATED || bi === BI.PAINTED || rt === RT.CYCLEWAY) v = 16;
  else if (bi === BI.SHARED || rt === RT.SHARED) v = 13;
  else v = 15;
  return unpaved ? v * 0.75 : v;
}

export async function loadGraph(url, onProgress) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('No se pudo descargar el mapa de rutas (' + res.status + ')');
  let bytes;
  const total = +res.headers.get('content-length') || 0;
  if (res.body && onProgress) {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      onProgress(got, total);
    }
    bytes = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { bytes.set(c, o); o += c.length; }
  } else {
    bytes = new Uint8Array(await res.arrayBuffer());
  }
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const ds = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(ds).arrayBuffer());
  }
  return Graph.fromBuffer(bytes.buffer);
}

class MinHeap {
  constructor(cap) { this.k = new Float64Array(cap); this.v = new Int32Array(cap); this.n = 0; }
  push(key, val) {
    if (this.n >= this.k.length) {
      const k2 = new Float64Array(this.k.length * 2); k2.set(this.k); this.k = k2;
      const v2 = new Int32Array(this.v.length * 2); v2.set(this.v); this.v = v2;
    }
    let i = this.n++;
    const k = this.k, v = this.v;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop() {
    const k = this.k, v = this.v;
    const top = v[0];
    const lastK = k[--this.n], lastV = v[this.n];
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= this.n) break;
      if (c + 1 < this.n && k[c + 1] < k[c]) c++;
      if (k[c] >= lastK) break;
      k[i] = k[c]; v[i] = v[c]; i = c;
    }
    k[i] = lastK; v[i] = lastV;
    return top;
  }
}

const grow = (Arr, old, extra) => { const a = new Arr(old.length + extra); a.set(old); return a; };

export class Graph {
  static fromBuffer(ab) {
    const dv = new DataView(ab);
    const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
    if (magic !== 'CBG1') throw new Error('Formato de mapa desconocido');
    const version = dv.getUint32(4, true);
    const N = dv.getUint32(8, true), M = dv.getUint32(12, true), S = dv.getUint32(16, true);
    let o = 32;
    const a = {};
    a.nodes = new Int32Array(ab, o, 2 * N); o += 8 * N;
    a.eu = new Uint32Array(ab, o, M); o += 4 * M;
    a.ev = new Uint32Array(ab, o, M); o += 4 * M;
    a.elen = new Uint32Array(ab, o, M); o += 4 * M;
    a.ename = new Uint32Array(ab, o, M); o += 4 * M;
    const eshape = new Uint32Array(ab, o, M + 1); o += 4 * (M + 1);
    a.shape = new Int32Array(ab, o, 2 * S); o += 8 * S;
    a.ert = new Uint8Array(ab, o, M); o += M;
    a.ebi = new Uint8Array(ab, o, M); o += M;
    a.efl = new Uint8Array(ab, o, M); o += M;
    a.ecv = new Uint8Array(ab, o, M); o += M;
    a.esg = version >= 2 ? new Uint8Array(ab, o, M) : new Uint8Array(M);
    // Forma de cada tramo como (inicio, cantidad) para poder partir tramos sin copiar
    a.es0 = eshape.subarray(0, M);
    a.esn = new Uint32Array(M);
    for (let e = 0; e < M; e++) a.esn[e] = eshape[e + 1] - eshape[e];
    return new Graph(a);
  }

  constructor(a, grid = null) {
    Object.assign(this, a);
    this.N = this.nodes.length / 2;
    this.M = this.eu.length;
    const N = this.N, M = this.M;
    // Coordenadas proyectadas de los nodos
    this.nx = new Float64Array(N);
    this.ny = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const p = proj(this.nodes[2 * i] / 1e6, this.nodes[2 * i + 1] / 1e6);
      this.nx[i] = p[0]; this.ny[i] = p[1];
    }
    // Adyacencia (CSR) con ambos sentidos; el permiso se revisa al buscar
    const deg = new Uint32Array(N + 1);
    for (let e = 0; e < M; e++) { deg[this.eu[e] + 1]++; deg[this.ev[e] + 1]++; }
    for (let i = 0; i < N; i++) deg[i + 1] += deg[i];
    this.adjStart = deg;
    this.adj = new Int32Array(2 * M);
    const fill = deg.slice(0, N);
    for (let e = 0; e < M; e++) {
      this.adj[fill[this.eu[e]]++] = e * 2;       // u -> v
      this.adj[fill[this.ev[e]]++] = e * 2 + 1;   // v -> u
    }
    this.gridC = 120;
    if (grid) this.grid = grid; else this._buildEdgeGrid();
    this.costCache = {};
  }

  nodeLL(i) { return [this.nodes[2 * i] / 1e6, this.nodes[2 * i + 1] / 1e6]; }

  // Coordenadas [lon,lat] del tramo en sentido u -> v
  edgeCoords(e) {
    const out = [this.nodeLL(this.eu[e])];
    const k0 = this.es0[e], k1 = k0 + this.esn[e];
    for (let k = k0; k < k1; k++) out.push([this.shape[2 * k] / 1e6, this.shape[2 * k + 1] / 1e6]);
    out.push(this.nodeLL(this.ev[e]));
    return out;
  }

  _edgeCells(e) {
    const C = this.gridC;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of this.edgeCoords(e)) {
      const q = proj(p[0], p[1]);
      if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0];
      if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1];
    }
    const keys = [];
    for (let cx = Math.floor(x0 / C); cx <= Math.floor(x1 / C); cx++)
      for (let cy = Math.floor(y0 / C); cy <= Math.floor(y1 / C); cy++) keys.push(cx * 100003 + cy);
    return keys;
  }

  _buildEdgeGrid() {
    const cells = new Map();
    for (let e = 0; e < this.M; e++) {
      for (const key of this._edgeCells(e)) {
        let a = cells.get(key);
        if (!a) cells.set(key, (a = []));
        a.push(e);
      }
    }
    this.grid = cells;
  }

  // Tramo más cercano a un punto; filtro opcional por tramo
  nearestEdge(lon, lat, maxR = 600, filter = null) {
    const [x, y] = proj(lon, lat);
    const C = this.gridC;
    let best = null;
    for (let r = 0; r * C <= maxR; r++) {
      const cx0 = Math.floor(x / C), cy0 = Math.floor(y / C);
      for (let cx = cx0 - r; cx <= cx0 + r; cx++)
        for (let cy = cy0 - r; cy <= cy0 + r; cy++) {
          if (Math.max(Math.abs(cx - cx0), Math.abs(cy - cy0)) !== r) continue;
          const list = this.grid.get(cx * 100003 + cy);
          if (!list) continue;
          for (const e of list) {
            if (filter && !filter(e)) continue;
            const pts = this.edgeCoords(e);
            let acc = 0;
            for (let i = 0; i < pts.length - 1; i++) {
              const a = proj(pts[i][0], pts[i][1]), b = proj(pts[i + 1][0], pts[i + 1][1]);
              const dx = b[0] - a[0], dy = b[1] - a[1];
              const L = Math.hypot(dx, dy);
              let t = L > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / (L * L) : 0;
              t = Math.max(0, Math.min(1, t));
              const px = a[0] + t * dx, py = a[1] + t * dy;
              const d = Math.hypot(px - x, py - y);
              if (!best || d < best.dist) best = { e, dist: d, along: acc + t * L, seg: i, point: unproj(px, py) };
              acc += L;
            }
          }
        }
      if (best && best.dist < r * C) break;
    }
    if (best && best.dist > maxR) return null;
    if (best) {
      // "along" en metros reales del tramo; "geomAlong" en metros de la geometría
      const total = this.elen[best.e] / 10;
      const geomLen = polyLen(this.edgeCoords(best.e));
      best.geomAlong = best.along;
      best.frac = geomLen > 0 ? Math.min(1, best.along / geomLen) : 0;
      best.along = best.frac * total;
    }
    return best;
  }

  // Ajusta un punto a la vía más cercana (evita senderos peatonales si hay una vía cerca)
  snap(ll) {
    const notWalk = (e) => this.ert[e] !== RT.WALK && !(this.efl[e] & FL.CONNECTOR);
    // Vías cómodas para empezar/terminar: cicloinfraestructura o calles locales
    const friendly = (e) => notWalk(e) && (this.ebi[e] !== BI.NONE || this.ert[e] <= RT.SERVICE);
    let a = this.nearestEdge(ll[0], ll[1], 600, notWalk);
    const b = this.nearestEdge(ll[0], ll[1], 300);
    if (a && this.ebi[a.e] === BI.NONE && this.ert[a.e] >= RT.SECONDARY) {
      // Si el punto cae sobre una avenida, preferir la ciclorruta o calle que va al lado
      const c = this.nearestEdge(ll[0], ll[1], 150, friendly);
      if (c && c.dist < a.dist + 40) a = c;
    }
    if (!a) return b;
    if (b && b.dist + 40 < a.dist) return b;
    return a;
  }

  edgeFactor(e, P, cvActive) {
    const bi = this.ebi[e], rt = this.ert[e], fl = this.efl[e];
    let f;
    if (fl & FL.SHORTCUT) f = P.shortcut;
    else if (bi === BI.SEGREGATED) f = P.seg;
    else if (bi === BI.PAINTED) f = rt === RT.PRIMARY || rt === RT.TRUNK ? P.paintedBig : P.painted;
    else if (bi === BI.SHARED) f = rt === RT.PRIMARY || rt === RT.TRUNK ? Math.max(P.shared, P.rt[rt] * 0.7) : P.shared;
    else f = P.rt[rt];
    if (cvActive && this.ecv[e] && rt !== RT.WALK) f = Math.min(f, P.cv);
    if (fl & FL.UNPAVED) f *= P.unpaved;
    return f;
  }

  costs(profile, cvActive) {
    const key = profile + (cvActive ? '+cv' : '');
    if (this.costCache[key]) return this.costCache[key];
    const P = PROFILES[profile];
    const c = new Float32Array(this.M);
    for (let e = 0; e < this.M; e++) c[e] = (this.elen[e] / 10) * this.edgeFactor(e, P, cvActive);
    return (this.costCache[key] = c);
  }

  allowed(e, dir, cvActive) {
    if (cvActive && this.ecv[e]) return true;
    return (this.efl[e] & (dir === 0 ? FL.FWD : FL.BWD)) !== 0;
  }

  // Semáforos al recorrer el tramo e completo en el sentido dir (0: u->v, 1: v->u)
  signalsOn(e, dir) {
    const sg = this.esg[e];
    return sg ? ((sg >> dir) & 1) + ((sg >> 2) & 3) : 0;
  }

  /**
   * Ruta entre dos puntos [lon,lat].
   * Devuelve null si no hay ruta.
   */
  route(from, to, profile = 'segura', cvActive = false) {
    const s = this.snap(from), t = this.snap(to);
    if (!s || !t) return null;
    const cost = this.costs(profile, cvActive);
    const sigPen = PROFILES[profile].sig;
    const esg = this.esg;
    const N = this.N;
    const TARGET = N; // nodo virtual de llegada
    const g = new Float64Array(N + 1).fill(Infinity);
    const prev = new Int32Array(N + 1).fill(-1); // half-edge (e*2+dir) usado para llegar
    const closed = new Uint8Array(N + 1);
    const heap = new MinHeap(1 << 16);
    const [tx, ty] = proj(t.point[0], t.point[1]);
    const h = (n) => Math.hypot(this.nx[n] - tx, this.ny[n] - ty) * MIN_FACTOR;
    const Ls = this.elen[s.e] / 10, Lt = this.elen[t.e] / 10;
    const cs = cost[s.e] / Math.max(Ls, 0.1), ct = cost[t.e] / Math.max(Lt, 0.1); // costo por metro
    const sgS = esg[s.e];

    // Semillas: desde el punto de partida hacia u (sentido v->u) y hacia v (sentido u->v)
    const START_U = -2, START_V = -3;
    if (this.allowed(s.e, 1, cvActive)) {
      const n = this.eu[s.e];
      g[n] = s.along * cs + ((sgS >> 1) & 1) * sigPen; prev[n] = START_U; heap.push(g[n] + h(n), n);
    }
    if (this.allowed(s.e, 0, cvActive)) {
      const n = this.ev[s.e], c = (Ls - s.along) * cs + (sgS & 1) * sigPen;
      if (c < g[n]) { g[n] = c; prev[n] = START_V; heap.push(c + h(n), n); }
    }
    // Mismo tramo: ruta directa
    let direct = null;
    if (s.e === t.e) {
      const dir = t.along >= s.along ? 0 : 1;
      if (this.allowed(s.e, dir, cvActive)) direct = Math.abs(t.along - s.along) * cs;
    }
    let targetVia = -1, tail = null;
    while (heap.n > 0) {
      const n = heap.pop();
      if (closed[n]) continue;
      closed[n] = 1;
      if (n === TARGET) break;
      if (direct !== null && g[n] >= direct) break;
      // ¿Este nodo es un extremo del tramo de llegada?
      if (n === this.eu[t.e] && this.allowed(t.e, 0, cvActive)) {
        const c = g[n] + t.along * ct;
        if (c < g[TARGET]) { g[TARGET] = c; targetVia = n; tail = { e: t.e, dir: 0, a: 0, b: t.along }; heap.push(c, TARGET); }
      }
      if (n === this.ev[t.e] && this.allowed(t.e, 1, cvActive)) {
        const c = g[n] + (Lt - t.along) * ct;
        if (c < g[TARGET]) { g[TARGET] = c; targetVia = n; tail = { e: t.e, dir: 1, a: Lt, b: t.along }; heap.push(c, TARGET); }
      }
      for (let k = this.adjStart[n]; k < this.adjStart[n + 1]; k++) {
        const he = this.adj[k], e = he >> 1, dir = he & 1;
        if (!this.allowed(e, dir, cvActive)) continue;
        const m = dir === 0 ? this.ev[e] : this.eu[e];
        if (closed[m]) continue;
        let c = g[n] + cost[e];
        const sg = esg[e];
        if (sg) c += (((sg >> dir) & 1) + ((sg >> 2) & 3)) * sigPen;
        if (c < g[m]) { g[m] = c; prev[m] = he; heap.push(c + h(m), m); }
      }
    }

    // Reconstrucción
    const pieces = []; // {e, dir, a, b} con a,b en metros desde u
    if (direct !== null && direct <= g[TARGET]) {
      pieces.push({ e: s.e, dir: t.along >= s.along ? 0 : 1, a: s.along, b: t.along });
    } else {
      if (targetVia < 0) return null;
      const rev = [tail];
      let n = targetVia;
      for (let guard = 0; guard < N; guard++) {
        const he = prev[n];
        if (he === START_U) { rev.push({ e: s.e, dir: 1, a: s.along, b: 0 }); break; }
        if (he === START_V) { rev.push({ e: s.e, dir: 0, a: s.along, b: Ls }); break; }
        if (he < 0) return null;
        const e = he >> 1, dir = he & 1;
        rev.push({ e, dir, a: dir === 0 ? 0 : this.elen[e] / 10, b: dir === 0 ? this.elen[e] / 10 : 0 });
        n = dir === 0 ? this.eu[e] : this.ev[e];
      }
      pieces.push(...rev.reverse());
    }
    return this._describe(pieces, from, to, profile, cvActive);
  }

  // Ruta que pasa por varias paradas en orden: [partida, parada1, ..., destino].
  // cache (Map opcional) guarda cada tramo: al arrastrar la ruta solo se recalculan los dos tramos que cambian.
  routeVia(points, profile = 'segura', cvActive = false, cache = null) {
    const legs = [];
    const k6 = (p) => p[0].toFixed(6) + ',' + p[1].toFixed(6);
    for (let i = 0; i < points.length - 1; i++) {
      const key = cache && `${profile}|${cvActive ? 1 : 0}|${k6(points[i])}|${k6(points[i + 1])}`;
      let r = cache ? cache.get(key) : undefined;
      if (r === undefined) {
        r = this.route(points[i], points[i + 1], profile, cvActive);
        if (cache) { if (cache.size > 300) cache.clear(); cache.set(key, r); }
      }
      if (!r) return null;
      legs.push(r);
    }
    return legs.length === 1 ? { ...legs[0], legs: [{ endIdx: legs[0].coords.length - 1, length: legs[0].length, time: legs[0].time }] } : mergeLegs(legs);
  }

  _describe(pieces, from, to, profile, cvActive) {
    const coords = [];
    const segs = []; // tramos para dibujar y para la navegación
    let length = 0, time = 0, signals = 0;
    const sigPts = [];
    const byCat = {};
    for (const p of pieces) {
      const L = this.elen[p.e] / 10;
      const len = Math.abs(p.b - p.a);
      if (len < 0.01) continue;
      const geom = this.edgeCoords(p.e);
      const gl = polyLen(geom);
      const scale = L > 0 ? gl / L : 1;
      let part = cutPolyline(geom, Math.min(p.a, p.b) * scale, Math.max(p.a, p.b) * scale);
      if (p.b < p.a) part = part.reverse();
      const cat = this.category(p.e, cvActive);
      const cvOn = cvActive && this.ecv[p.e] > 0;
      const sec = (len / 1000 / speedKmh(this.ert[p.e], this.ebi[p.e], cvOn, this.efl[p.e] & FL.UNPAVED, this.efl[p.e] & FL.SHORTCUT)) * 3600;
      length += len; time += sec;
      byCat[cat] = (byCat[cat] || 0) + len;
      // Semáforos: al llegar al extremo del tramo y a mitad de cuadra si se recorre casi completo
      const sg = this.esg[p.e];
      if (sg) {
        const endsAtNode = p.dir === 0 ? p.b >= L - 0.05 : p.b <= 0.05;
        if (endsAtNode && ((sg >> p.dir) & 1)) { signals++; sigPts.push(this.nodeLL(p.dir === 0 ? this.ev[p.e] : this.eu[p.e])); }
        const mid = (sg >> 2) & 3;
        if (mid && len >= 0.6 * L) { signals += mid; sigPts.push(part[Math.floor(part.length / 2)]); }
      }
      if (coords.length) part = part.slice(1);
      const startIdx = Math.max(0, coords.length - 1);
      coords.push(...part);
      segs.push({ e: p.e, cat, len, name: this.ename[p.e], cv: cvOn ? this.ecv[p.e] : 0, i0: startIdx, i1: coords.length - 1 });
    }
    if (coords.length < 2) return null;
    time += signals * SIGNAL_WAIT;
    return finishRoute({ profile, cv: cvActive, coords, segs, length, time, signals, sigPts, byCat, from, to });
  }

  category(e, cvActive) {
    const bi = this.ebi[e], rt = this.ert[e];
    if (this.efl[e] & FL.SHORTCUT) return 'atajo';
    if (cvActive && this.ecv[e] && rt !== RT.WALK) return 'ciclovia';
    if (bi === BI.SEGREGATED || (rt === RT.CYCLEWAY && bi === BI.NONE)) return 'ciclorruta';
    if (bi === BI.PAINTED) return 'bicicarril';
    if (rt === RT.WALK) return 'pie';
    if (bi === BI.SHARED) return 'tranquila';
    if (rt === RT.PRIMARY || rt === RT.TRUNK) return 'avenida';
    if (rt === RT.TERTIARY || rt === RT.SECONDARY) return 'trafico';
    return 'tranquila';
  }

  // GeoJSON de la cicloinfraestructura (y atajos) para la capa del mapa
  bikeNetworkGeoJSON() {
    const feats = [];
    for (let e = 0; e < this.M; e++) {
      const bi = this.ebi[e], rt = this.ert[e], fl = this.efl[e];
      if (fl & FL.CONNECTOR) continue;
      let cat = null;
      if (fl & FL.SHORTCUT) cat = 'atajo';
      else if (bi === BI.SEGREGATED || rt === RT.CYCLEWAY) cat = 'ciclorruta';
      else if (bi === BI.PAINTED) cat = 'bicicarril';
      else if (bi === BI.SHARED) cat = 'tranquila';
      if (!cat) continue;
      feats.push({ type: 'Feature', properties: { cat }, geometry: { type: 'LineString', coordinates: this.edgeCoords(e) } });
    }
    return { type: 'FeatureCollection', features: feats };
  }

  /**
   * Copia del grafo con atajos propios agregados: cada atajo es { name, coords: [[lon,lat],...] }.
   * Sus extremos se unen a la vía más cercana (a menos de 40 m), partiendo el tramo si hace falta.
   * Devuelve { graph, added: [ids de atajos agregados], failed: [ids] }.
   */
  withShortcuts(list, names) {
    if (!list.length) return { graph: this, added: [], failed: [] };
    const okEdge = (e) => !(this.efl[e] & FL.CONNECTOR);
    // 1) Ubicar los extremos sobre el grafo base
    const splits = new Map(); // tramo -> [{d (m de geometría), point, node}]
    const ends = [];
    const failed = [];
    let N = this.N;
    const newNodes = [];
    const nodeAt = (snap) => {
      const e = snap.e;
      const gl = polyLen(this.edgeCoords(e));
      if (snap.geomAlong < 3) return this.eu[e];
      if (gl - snap.geomAlong < 3) return this.ev[e];
      let lst = splits.get(e);
      if (!lst) splits.set(e, (lst = []));
      const near = lst.find((q) => Math.abs(q.d - snap.geomAlong) < 3);
      if (near) return near.node;
      const node = N++;
      newNodes.push(snap.point);
      lst.push({ d: snap.geomAlong, point: snap.point, node });
      return node;
    };
    for (const sc of list) {
      const c = sc.coords;
      if (!c || c.length < 2) { failed.push(sc.id); continue; }
      const a = this.nearestEdge(c[0][0], c[0][1], 40, okEdge);
      const b = this.nearestEdge(c[c.length - 1][0], c[c.length - 1][1], 40, okEdge);
      if (!a || !b) { failed.push(sc.id); continue; }
      ends.push({ sc, na: nodeAt(a), nb: nodeAt(b) });
    }
    if (!ends.length) return { graph: this, added: [], failed };

    // 2) Arreglos nuevos
    const nSplitEdges = [...splits.values()].reduce((s, l) => s + l.length, 0);
    const addM = nSplitEdges + ends.length;
    const M0 = this.M;
    const a = {
      nodes: grow(Int32Array, this.nodes, 2 * newNodes.length),
      eu: grow(Uint32Array, this.eu, addM), ev: grow(Uint32Array, this.ev, addM),
      elen: grow(Uint32Array, this.elen, addM), ename: grow(Uint32Array, this.ename, addM),
      es0: grow(Uint32Array, this.es0, addM), esn: grow(Uint32Array, this.esn, addM),
      ert: grow(Uint8Array, this.ert, addM), ebi: grow(Uint8Array, this.ebi, addM),
      efl: grow(Uint8Array, this.efl, addM), ecv: grow(Uint8Array, this.ecv, addM), esg: grow(Uint8Array, this.esg, addM),
    };
    newNodes.forEach((p, i) => { a.nodes[2 * (this.N + i)] = Math.round(p[0] * 1e6); a.nodes[2 * (this.N + i) + 1] = Math.round(p[1] * 1e6); });
    const extraShape = [];
    const S0 = this.shape.length / 2;
    let m = M0;
    const touched = [];
    // Partir tramos: e queda como el primer pedazo; los demás se agregan al final
    for (const [e, lst] of splits) {
      lst.sort((p, q) => p.d - q.d);
      const geom = this.edgeCoords(e);
      const cum = [0];
      for (let i = 1; i < geom.length; i++) cum.push(cum[i - 1] + distM(geom[i - 1], geom[i]));
      const gl = cum[cum.length - 1] || 1;
      const L = this.elen[e];
      const sg = this.esg[e];
      const cuts = lst.map((q) => {
        let i = 0;
        while (i < geom.length - 2 && cum[i + 1] < q.d) i++;
        return { ...q, i }; // el punto cae en el segmento geométrico i (entre geom[i] y geom[i+1])
      });
      const pieces = []; // {from node, to node, shapeStart, shapeCount, d0, d1}
      let prevNode = this.eu[e], prevI = 0, prevD = 0;
      for (const q of cuts) {
        pieces.push({ u: prevNode, v: q.node, k0: this.es0[e] + prevI, kn: Math.max(0, q.i - prevI), d0: prevD, d1: q.d });
        prevNode = q.node; prevI = q.i; prevD = q.d;
      }
      pieces.push({ u: prevNode, v: this.ev[e], k0: this.es0[e] + prevI, kn: this.esn[e] - prevI, d0: prevD, d1: gl });
      pieces.forEach((pc, j) => {
        const id = j === 0 ? e : m++;
        a.eu[id] = pc.u; a.ev[id] = pc.v;
        a.es0[id] = pc.k0; a.esn[id] = pc.kn;
        a.elen[id] = Math.max(1, Math.round((L * (pc.d1 - pc.d0)) / gl));
        if (id !== e) {
          a.ename[id] = this.ename[e]; a.ert[id] = this.ert[e]; a.ebi[id] = this.ebi[e]; a.efl[id] = this.efl[e]; a.ecv[id] = this.ecv[e];
        }
        // semáforo al llegar a v solo en el último pedazo, al llegar a u solo en el primero
        let b = 0;
        if (j === pieces.length - 1) b |= sg & 1;
        if (j === 0) b |= sg & 2 | (sg & 12);
        a.esg[id] = b;
        touched.push(id);
      });
    }
    // Atajos
    const added = [];
    for (const { sc, na, nb } of ends) {
      const id = m++;
      const nm = names.n.length;
      names.n.push(sc.name || 'Atajo');
      a.eu[id] = na; a.ev[id] = nb;
      a.es0[id] = S0 + extraShape.length; a.esn[id] = sc.coords.length;
      for (const p of sc.coords) extraShape.push(p);
      const pa = na < this.N ? this.nodeLL(na) : newNodes[na - this.N];
      const pb = nb < this.N ? this.nodeLL(nb) : newNodes[nb - this.N];
      a.elen[id] = Math.max(1, Math.round(polyLen([pa, ...sc.coords, pb]) * 10));
      a.ename[id] = nm; a.ert[id] = RT.SHARED; a.ebi[id] = BI.NONE; a.efl[id] = FL.FWD | FL.BWD | FL.SHORTCUT; a.ecv[id] = 0; a.esg[id] = 0;
      touched.push(id);
      added.push(sc.id);
    }
    a.shape = grow(Int32Array, this.shape, 2 * extraShape.length);
    extraShape.forEach((p, i) => { a.shape[2 * (S0 + i)] = Math.round(p[0] * 1e6); a.shape[2 * (S0 + i) + 1] = Math.round(p[1] * 1e6); });
    // Rejilla: copia superficial y agrega los tramos nuevos (los partidos siguen en sus celdas)
    const grid = new Map(this.grid);
    const g2 = new Graph(a, grid);
    for (const id of touched) {
      if (id < M0) continue;
      for (const key of g2._edgeCells(id)) {
        const cur = grid.get(key);
        grid.set(key, cur ? [...cur, id] : [id]);
      }
    }
    return { graph: g2, added, failed };
  }
}

// Completa estadísticas de una ruta
function finishRoute(r) {
  const safeM = Object.entries(r.byCat).filter(([k]) => CAT[k]?.safe).reduce((s, [, v]) => s + v, 0);
  r.safePct = r.length > 0 ? safeM / r.length : 0;
  return r;
}

// Une varios tramos de viaje (con paradas) en una sola ruta
function mergeLegs(legs) {
  const coords = [], segs = [], sigPts = [], byCat = {}, out = [];
  let length = 0, time = 0, signals = 0;
  for (const L of legs) {
    const off = coords.length ? coords.length - 1 : 0;
    coords.push(...(coords.length ? L.coords.slice(1) : L.coords));
    for (const s of L.segs) segs.push({ ...s, i0: s.i0 + off, i1: s.i1 + off });
    for (const [k, v] of Object.entries(L.byCat)) byCat[k] = (byCat[k] || 0) + v;
    sigPts.push(...L.sigPts);
    length += L.length; time += L.time; signals += L.signals;
    out.push({ endIdx: coords.length - 1, length: L.length, time: L.time });
  }
  return finishRoute({ profile: legs[0].profile, cv: legs[0].cv, coords, segs, length, time, signals, sigPts, byCat,
    from: legs[0].from, to: legs[legs.length - 1].to, legs: out });
}

export function polyLen(pts) {
  let L = 0;
  for (let i = 0; i < pts.length - 1; i++) L += distM(pts[i], pts[i + 1]);
  return L;
}

export function cutPolyline(pts, s0, s1) {
  const out = [];
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const L = distM(pts[i], pts[i + 1]);
    const a = acc, b = acc + L;
    if (L > 0 && b >= s0 && a <= s1) {
      const ta = Math.max(0, (s0 - a) / L), tb = Math.min(1, (s1 - a) / L);
      const lerp = (t) => [pts[i][0] + t * (pts[i + 1][0] - pts[i][0]), pts[i][1] + t * (pts[i + 1][1] - pts[i][1])];
      if (!out.length) out.push(lerp(ta));
      out.push(lerp(tb));
    }
    acc = b;
  }
  if (out.length === 1) out.push(out[0]);
  if (!out.length) { out.push(pts[0], pts[0]); }
  return out;
}
