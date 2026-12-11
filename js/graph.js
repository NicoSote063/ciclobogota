// CicloBogotá – grafo de rutas y motor A* (corre en el celular, sin servidor).

export const RT = { CYCLEWAY: 0, SHARED: 1, RESIDENTIAL: 2, SERVICE: 3, TERTIARY: 4, SECONDARY: 5, PRIMARY: 6, TRUNK: 7, WALK: 8, TRACK: 9 };
export const BI = { NONE: 0, SEGREGATED: 1, PAINTED: 2, SHARED: 3 };
// SIDEWALK: la calle tiene andén a lo largo; ANDEN: el tramo es un andén o cruce peatonal dibujado aparte
export const FL = { FWD: 1, BWD: 2, IDU: 4, UNPAVED: 8, CONNECTOR: 16, SHORTCUT: 32, SIDEWALK: 64, ANDEN: 128 };
export const EVENT_ID = 100; // los corredores de un evento se numeran desde aquí (los de la Ciclovía, desde 1)
export const SHORTCUT_R = 120; // los extremos de un atajo se unen a la vía que haya a menos de estos metros
const SWB = 1 << 29; // marca en prev[]: ese tramo se recorrió por el andén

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
  anden: { label: 'Andén (despacio)', color: '#92603a', safe: false },
  pie: { label: 'A pie con la bici', color: '#6b7280', safe: false },
};

// Perfiles: multiplicador del costo por metro según el tipo de vía, y metros "equivalentes"
// que cuesta cada semáforo (sig). Un semáforo hace esperar en promedio ~20 s (≈ 90 m pedaleando).
// ev: vía cerrada por un evento; en segura y fluida se prefiere a la ciclorruta de al lado (es por donde va la gente).
// anden: ir despacio por el andén, solo como último recurso (contravía, troncales, evitar una vuelta
// grande). En "segura" cuesta un poco más que una avenida y mucho menos que una troncal.
export const PROFILES = {
  segura: {
    seg: 1.0, painted: 1.15, paintedBig: 1.4, shared: 1.35, cv: 0.95, ev: 0.65, unpaved: 1.3, shortcut: 1.1, anden: 4.6, sig: 30,
    //   cicl  comp  resi  serv  terc  secu  prim  tron  pie   trocha
    rt: [1.05, 1.4, 1.7, 1.8, 2.4, 3.3, 4.5, 8.0, 3.5, 2.2],
  },
  rapida: {
    seg: 1.0, painted: 1.0, paintedBig: 1.05, shared: 1.05, cv: 0.95, ev: 0.95, unpaved: 1.2, shortcut: 1.15, anden: 3.0, sig: 90,
    rt: [1.0, 1.15, 1.1, 1.2, 1.15, 1.25, 1.5, 2.5, 3.0, 1.4],
  },
  // Pocas paradas: evita semáforos y tramos caminando, sin dejar de lado la seguridad
  fluida: {
    seg: 1.0, painted: 1.1, paintedBig: 1.3, shared: 1.2, cv: 0.95, ev: 0.7, unpaved: 1.35, shortcut: 1.05, anden: 6.0, sig: 320,
    rt: [1.0, 1.25, 1.35, 1.45, 1.7, 2.2, 3.0, 5.0, 8.0, 1.8],
  },
};
// "Más Ciclovía": la ruta segura, pero cada metro por la Ciclovía (o por un evento) cuesta mucho menos, así que
// vale la pena desviarse por ella. De la que más se desvía a la que menos (se usa la primera sin vuelta exagerada).
export const CV_PROFILES = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7].map((f, i) => {
  const key = 'ciclovia' + (i || '');
  PROFILES[key] = { ...PROFILES.segura, cv: f, ev: f, sig: 15 };
  return key;
});
export const PROFILE_KEYS = ['segura', 'rapida', 'fluida'];
const MIN_FACTOR = 0.95;
// Costo mínimo por metro (para la estimación de A*): la Ciclovía o un evento pueden costar menos que una ciclorruta
const minFactor = (profile, cvActive) => Math.min(MIN_FACTOR, cvActive & 1 ? PROFILES[profile].cv : 1, cvActive & 2 ? PROFILES[profile].ev : 1);
export const SIGNAL_WAIT = 20; // segundos promedio por semáforo
const ANDEN_KMH = 9;
// Punto de paso de una ruta modificada: se miran los tramos a menos de VIA_R m y se elige el que deja la
// ruta más barata (así se toma la ciclorruta paralela o la calzada en el sentido correcto, sin vueltas en U).
// VIA_LAMBDA castiga alejarse de donde se soltó el punto; VIA_NOINFRA favorece la cicloinfraestructura.
export const VIA_R = 35;
const VIA_LAMBDA = 3, VIA_NOINFRA = 60;

// Velocidades (km/h) para estimar el tiempo
function speedKmh(rt, bi, cvOn, unpaved, shortcut, anden) {
  let v;
  if (anden) return ANDEN_KMH;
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

  // Punto del tramo e más cercano a (x, y) proyectados. "along" en metros reales del tramo desde u;
  // "geomAlong" en metros de la geometría
  _project(e, x, y) {
    const pts = this.edgeCoords(e);
    let best = null, acc = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = proj(pts[i][0], pts[i][1]), b = proj(pts[i + 1][0], pts[i + 1][1]);
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const L = Math.hypot(dx, dy);
      let t = L > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / (L * L) : 0;
      t = Math.max(0, Math.min(1, t));
      const px = a[0] + t * dx, py = a[1] + t * dy;
      const d = Math.hypot(px - x, py - y);
      if (!best || d < best.dist) best = { e, dist: d, along: acc + t * L, seg: i, px, py };
      acc += L;
    }
    best.point = unproj(best.px, best.py);
    best.geomAlong = best.along;
    best.frac = acc > 0 ? Math.min(1, best.along / acc) : 0;
    best.along = best.frac * (this.elen[e] / 10);
    return best;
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
            const p = this._project(e, x, y);
            if (!best || p.dist < best.dist) best = p;
          }
        }
      if (best && best.dist < r * C) break;
    }
    if (best && best.dist > maxR) return null;
    return best;
  }

  // Todos los tramos a menos de R m de un punto, del más cercano al más lejano
  edgesNear(lon, lat, R, filter = null) {
    const [x, y] = proj(lon, lat);
    const C = this.gridC;
    const out = [], seen = new Set();
    for (let cx = Math.floor((x - R) / C); cx <= Math.floor((x + R) / C); cx++)
      for (let cy = Math.floor((y - R) / C); cy <= Math.floor((y + R) / C); cy++) {
        const list = this.grid.get(cx * 100003 + cy);
        if (!list) continue;
        for (const e of list) {
          if (seen.has(e) || (filter && !filter(e))) continue;
          seen.add(e);
          const p = this._project(e, x, y);
          if (p.dist <= R) out.push(p);
        }
      }
    return out.sort((a, b) => a.dist - b.dist);
  }

  // Ajusta un punto a la vía más cercana (evita senderos peatonales y andenes si hay una vía cerca)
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

  // Vía a la que se une el extremo de un atajo: la más cercana, prefiriendo calles y ciclorrutas a los andenes
  snapShortcut(ll) {
    let best = null, bs = Infinity;
    for (const p of this.edgesNear(ll[0], ll[1], SHORTCUT_R, (e) => !(this.efl[e] & FL.CONNECTOR))) {
      const s = p.dist + (this.ert[p.e] === RT.WALK ? 12 : 0);
      if (s < bs) { bs = s; best = p; }
    }
    return best;
  }

  // Corredor sin carros al que pertenece el tramo. cvActive: 1 (o true) = Ciclovía de domingo, 2 = evento, 3 = ambos.
  // Devuelve 0 si ninguno, el número del corredor de Ciclovía, o EVENT_ID + k para el tramo k del evento.
  cvOf(e, cvActive) {
    if ((cvActive & 2) && this.eev && this.eev[e]) return this.eev[e];
    return (cvActive & 1) ? this.ecv[e] : 0;
  }

  /**
   * Marca los tramos del mapa que quedan cerrados a los carros por un evento (Ciclovía Nocturna, ciclopaseo…).
   * tramos = [[línea, línea, …], …] con líneas [[lon,lat],…]; null = sin evento.
   */
  setEvent(tramos) {
    this.eev = null;
    this.costCache = {};
    if (!tramos || !tramos.length) return 0;
    const ev = new Uint8Array(this.M), votes = new Map(), STEP = 8, R = 15;
    const ok = (e) => this.ert[e] !== RT.WALK && !(this.efl[e] & (FL.SHORTCUT | FL.ANDEN | FL.CONNECTOR));
    const parallel = (p, ax, ay) => {
      const pts = this.edgeCoords(p.e), a = proj(pts[p.seg][0], pts[p.seg][1]), b = proj(pts[p.seg + 1][0], pts[p.seg + 1][1]);
      const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy) || 1;
      return Math.abs(dx * ax + dy * ay) / L > 0.85;
    };
    tramos.forEach((lines, k) => {
      const id = EVENT_ID + k;
      const segs = lines.flatMap((l) => l.slice(1).map((q, i) => [...proj(l[i][0], l[i][1]), ...proj(q[0], q[1])]));
      const toLine = (ll) => {
        const [x, y] = proj(ll[0], ll[1]);
        let d = Infinity;
        for (const [ax, ay, bx, by] of segs) {
          const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
          const t = L2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / L2)) : 0;
          d = Math.min(d, Math.hypot(ax + t * dx - x, ay + t * dy - y));
        }
        return d;
      };
      // El tramo entero va pegado al corredor (no es una calle que solo lo cruza)
      const inside = new Map();
      const hugs = (e, r) => {
        if (!inside.has(e)) inside.set(e, Math.max(...this.edgeCoords(e).map(toLine)));
        return inside.get(e) <= r;
      };
      for (const line of lines) {
        for (let i = 0; i < line.length - 1; i++) {
          const a = proj(line[i][0], line[i][1]), b = proj(line[i + 1][0], line[i + 1][1]);
          const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
          if (L < 0.5) continue;
          const ux = (b[0] - a[0]) / L, uy = (b[1] - a[1]) / L;
          const n = Math.max(1, Math.round(L / STEP));
          for (let j = 0; j < n; j++) {
            const s = ((j + 0.5) / n) * L, ll = unproj(a[0] + ux * s, a[1] + uy * s);
            let voted = false;
            for (const p of this.edgesNear(ll[0], ll[1], R, ok)) {
              // Los corredores de la Ciclovía de domingo ya están ubicados con cuidado: si el evento pasa por ahí, valen
              if (this.ecv[p.e] ? hugs(p.e, 25) : !ev[p.e] && this.elen[p.e] < 250 && hugs(p.e, 7)) ev[p.e] = id; // y los pedacitos en los cruces
              if (!voted && parallel(p, ux, uy)) { votes.set(p.e, (votes.get(p.e) || 0) + L / n); voted = true; }
            }
          }
        }
      }
      for (const [e, m] of votes) if (!ev[e] && m >= 0.4 * this.elen[e] / 10) ev[e] = id;
      votes.clear();
    });
    this.eev = ev;
    let count = 0;
    for (let e = 0; e < this.M; e++) if (ev[e]) count++;
    return count;
  }

  edgeFactor(e, P, cvActive) {
    const bi = this.ebi[e], rt = this.ert[e], fl = this.efl[e];
    let f;
    if (fl & FL.SHORTCUT) f = P.shortcut;
    else if (fl & FL.ANDEN) f = P.anden;
    else if (bi === BI.SEGREGATED) f = P.seg;
    else if (bi === BI.PAINTED) f = rt === RT.PRIMARY || rt === RT.TRUNK ? P.paintedBig : P.painted;
    else if (bi === BI.SHARED) f = rt === RT.PRIMARY || rt === RT.TRUNK ? Math.max(P.shared, P.rt[rt] * 0.7) : P.shared;
    else f = P.rt[rt];
    if (cvActive && this.cvOf(e, cvActive) && rt !== RT.WALK) f = Math.min(f, this.cvOf(e, cvActive) >= EVENT_ID ? P.ev : P.cv);
    if (fl & FL.UNPAVED) f *= P.unpaved;
    return f;
  }

  costs(profile, cvActive) {
    const key = profile + (cvActive ? '+cv' + (cvActive | 0) : '');
    if (this.costCache[key]) return this.costCache[key];
    const P = PROFILES[profile];
    const c = new Float32Array(this.M);
    for (let e = 0; e < this.M; e++) c[e] = (this.elen[e] / 10) * this.edgeFactor(e, P, cvActive);
    return (this.costCache[key] = c);
  }

  // Costo de ir despacio por el andén de cada calle (en ambos sentidos); Infinity si no tiene andén
  swCosts(profile) {
    const key = 'sw:' + profile;
    if (this.costCache[key]) return this.costCache[key];
    const f = PROFILES[profile].anden;
    const c = new Float32Array(this.M).fill(Infinity);
    for (let e = 0; e < this.M; e++) if (this.efl[e] & FL.SIDEWALK) c[e] = (this.elen[e] / 10) * f;
    return (this.costCache[key] = c);
  }

  // Costo por metro de recorrer el tramo e en el sentido dir: { c, m } (m = 1: por el andén) o null si no se puede
  _perM(e, dir, cost, swc, cvActive) {
    const L = Math.max(this.elen[e] / 10, 0.1);
    let c = this.allowed(e, dir, cvActive) ? cost[e] / L : Infinity, m = 0;
    const w = swc[e] / L;
    if (w < c) { c = w; m = 1; }
    return c === Infinity ? null : { c, m };
  }

  allowed(e, dir, cvActive) {
    if (cvActive && this.cvOf(e, cvActive)) return true;
    return (this.efl[e] & (dir === 0 ? FL.FWD : FL.BWD)) !== 0;
  }

  // Semáforos al recorrer el tramo e completo en el sentido dir (0: u->v, 1: v->u)
  signalsOn(e, dir) {
    const sg = this.esg[e];
    return sg ? ((sg >> dir) & 1) + ((sg >> 2) & 3) : 0;
  }

  /**
   * Ruta entre dos puntos [lon,lat]. Devuelve null si no hay ruta.
   * opt.s / opt.t: puntos ya ubicados sobre un tramo ({e, along, point}); opt.sDir / opt.tDir obligan el
   * sentido en que se sale de s o se llega a t (0: u->v, 1: v->u), para pasar por un punto sin dar la vuelta.
   * Cada tramo se recorre en bici (si el sentido lo permite) o despacio por su andén, lo que cueste menos.
   */
  route(from, to, profile = 'segura', cvActive = false, opt = {}) {
    const s = opt.s || this.snap(from), t = opt.t || this.snap(to);
    if (!s || !t) return null;
    const sDir = opt.sDir, tDir = opt.tDir;
    const cost = this.costs(profile, cvActive), swc = this.swCosts(profile);
    const sigPen = PROFILES[profile].sig;
    const esg = this.esg;
    const N = this.N;
    const TARGET = N; // nodo virtual de llegada
    const g = new Float64Array(N + 1).fill(Infinity);
    const prev = new Int32Array(N + 1).fill(-1); // half-edge (e*2+dir, + SWB si fue por el andén) usado para llegar
    const closed = new Uint8Array(N + 1);
    const heap = new MinHeap(1 << 16);
    const [tx, ty] = proj(t.point[0], t.point[1]);
    const h = (n) => Math.hypot(this.nx[n] - tx, this.ny[n] - ty) * minFactor(profile, cvActive);
    const Ls = this.elen[s.e] / 10, Lt = this.elen[t.e] / 10;
    const sgS = esg[s.e];

    // Semillas: desde el punto de partida hacia u (sentido v->u) y hacia v (sentido u->v)
    const START_U = -2, START_V = -3;
    let mU = 0, mV = 0;
    const qU = sDir === 0 ? null : this._perM(s.e, 1, cost, swc, cvActive);
    if (qU) {
      const n = this.eu[s.e];
      g[n] = s.along * qU.c + ((sgS >> 1) & 1) * sigPen; prev[n] = START_U; mU = qU.m; heap.push(g[n] + h(n), n);
    }
    const qV = sDir === 1 ? null : this._perM(s.e, 0, cost, swc, cvActive);
    if (qV) {
      const n = this.ev[s.e], c = (Ls - s.along) * qV.c + (sgS & 1) * sigPen;
      if (c < g[n]) { g[n] = c; prev[n] = START_V; mV = qV.m; heap.push(c + h(n), n); }
    }
    // Mismo tramo: ruta directa
    let direct = null, directM = 0;
    if (s.e === t.e) {
      const dir = t.along >= s.along ? 0 : 1;
      const q = (sDir === undefined || sDir === dir) && (tDir === undefined || tDir === dir) ? this._perM(s.e, dir, cost, swc, cvActive) : null;
      if (q) { direct = Math.abs(t.along - s.along) * q.c; directM = q.m; }
    }
    // Llegada: por u (sentido u->v) o por v (sentido v->u)
    const q0 = tDir === 1 ? null : this._perM(t.e, 0, cost, swc, cvActive);
    const q1 = tDir === 0 ? null : this._perM(t.e, 1, cost, swc, cvActive);
    let targetVia = -1, tail = null;
    while (heap.n > 0) {
      const n = heap.pop();
      if (closed[n]) continue;
      closed[n] = 1;
      if (n === TARGET) break;
      if (direct !== null && g[n] >= direct) break;
      if (q0 && n === this.eu[t.e]) {
        const c = g[n] + t.along * q0.c;
        if (c < g[TARGET]) { g[TARGET] = c; targetVia = n; tail = { e: t.e, dir: 0, a: 0, b: t.along, m: q0.m }; heap.push(c, TARGET); }
      }
      if (q1 && n === this.ev[t.e]) {
        const c = g[n] + (Lt - t.along) * q1.c;
        if (c < g[TARGET]) { g[TARGET] = c; targetVia = n; tail = { e: t.e, dir: 1, a: Lt, b: t.along, m: q1.m }; heap.push(c, TARGET); }
      }
      for (let k = this.adjStart[n]; k < this.adjStart[n + 1]; k++) {
        const he = this.adj[k], e = he >> 1, dir = he & 1;
        const m = dir === 0 ? this.ev[e] : this.eu[e];
        if (closed[m]) continue;
        // Con sentido obligado no se devuelve por el mismo tramo (evita la vuelta en U en un punto de paso)
        if ((e === s.e && sDir !== undefined && dir !== sDir) || (e === t.e && tDir !== undefined && dir !== tDir)) continue;
        let ce = this.allowed(e, dir, cvActive) ? cost[e] : Infinity, sw = 0;
        if (swc[e] < ce) { ce = swc[e]; sw = SWB; }
        if (ce === Infinity) continue;
        let c = g[n] + ce;
        const sg = esg[e];
        if (sg) c += (((sg >> dir) & 1) + ((sg >> 2) & 3)) * sigPen;
        if (c < g[m]) { g[m] = c; prev[m] = he | sw; heap.push(c + h(m), m); }
      }
    }

    // Reconstrucción
    const pieces = []; // {e, dir, a, b, m} con a,b en metros desde u; m = 1 si va por el andén
    if (direct !== null && direct <= g[TARGET]) {
      pieces.push({ e: s.e, dir: t.along >= s.along ? 0 : 1, a: s.along, b: t.along, m: directM });
    } else {
      if (targetVia < 0) return null;
      const rev = [tail];
      let n = targetVia;
      for (let guard = 0; guard < N; guard++) {
        const pv = prev[n];
        if (pv === START_U) { rev.push({ e: s.e, dir: 1, a: s.along, b: 0, m: mU }); break; }
        if (pv === START_V) { rev.push({ e: s.e, dir: 0, a: s.along, b: Ls, m: mV }); break; }
        if (pv < 0) return null;
        const he = pv & ~SWB, e = he >> 1, dir = he & 1;
        rev.push({ e, dir, a: dir === 0 ? 0 : this.elen[e] / 10, b: dir === 0 ? this.elen[e] / 10 : 0, m: pv & SWB ? 1 : 0 });
        n = dir === 0 ? this.eu[e] : this.ev[e];
      }
      pieces.push(...rev.reverse());
    }
    return this._describe(pieces, from, to, profile, cvActive);
  }

  /**
   * Costo mínimo desde el punto src a cada nodo de `want` (o desde cada nodo hasta src si reverse).
   * A* hacia el círculo de radio R alrededor de (cx, cy), donde están los nodos buscados.
   */
  _field(src, want, reverse, profile, cvActive, cx, cy, R) {
    const cost = this.costs(profile, cvActive), swc = this.swCosts(profile);
    const sigPen = PROFILES[profile].sig, esg = this.esg;
    const N = this.N;
    const g = new Float64Array(N).fill(Infinity), closed = new Uint8Array(N);
    const heap = new MinHeap(1 << 14);
    const h = (n) => Math.max(0, Math.hypot(this.nx[n] - cx, this.ny[n] - cy) - R) * minFactor(profile, cvActive);
    const push = (n, c) => { if (c < g[n]) { g[n] = c; heap.push(c + h(n), n); } };
    const L0 = this.elen[src.e] / 10;
    // Ida: de src hacia u (sentido v->u) o hacia v (u->v). Vuelta: llegar a src desde u (u->v) o desde v (v->u).
    const qa = this._perM(src.e, reverse ? 0 : 1, cost, swc, cvActive);
    if (qa) push(this.eu[src.e], src.along * qa.c);
    const qb = this._perM(src.e, reverse ? 1 : 0, cost, swc, cvActive);
    if (qb) push(this.ev[src.e], (L0 - src.along) * qb.c);
    const out = new Map();
    let left = want.size, limit = Infinity;
    while (heap.n > 0 && left > 0) {
      const n = heap.pop();
      if (closed[n]) continue;
      closed[n] = 1;
      if (g[n] > limit) break;
      if (want.has(n)) { out.set(n, g[n]); left--; if (limit === Infinity) limit = g[n] + 5000; }
      for (let k = this.adjStart[n]; k < this.adjStart[n + 1]; k++) {
        const he = this.adj[k], e = he >> 1, d = he & 1;
        const m = d === 0 ? this.ev[e] : this.eu[e];
        if (closed[m]) continue;
        const td = reverse ? 1 - d : d; // sentido real de viaje por el tramo
        let ce = this.allowed(e, td, cvActive) ? cost[e] : Infinity;
        if (swc[e] < ce) ce = swc[e];
        if (ce === Infinity) continue;
        let c = g[n] + ce;
        const sg = esg[e];
        if (sg) c += (((sg >> td) & 1) + ((sg >> 2) & 3)) * sigPen;
        if (c < g[m]) { g[m] = c; heap.push(c + h(m), m); }
      }
    }
    return out;
  }

  /**
   * Ubica un punto de paso (ll) entre prevLL y nextLL: entre los tramos a menos de R m elige el tramo y el
   * sentido que dejan la ruta más barata, con preferencia por la cicloinfraestructura y por lo más cercano.
   * Devuelve {e, along, point, dist, dir} (para route()) o null.
   */
  resolveVia(prevLL, ll, nextLL, profile = 'segura', cvActive = false, R = VIA_R) {
    const cands = this.edgesNear(ll[0], ll[1], R, (e) => !(this.efl[e] & FL.CONNECTOR)).slice(0, 16);
    if (!cands.length) return this.snap(ll);
    const ps = this.snap(prevLL), ns = this.snap(nextLL);
    if (!ps || !ns) return null;
    const cost = this.costs(profile, cvActive), swc = this.swCosts(profile);
    const nodes = new Set();
    for (const c of cands) { nodes.add(this.eu[c.e]); nodes.add(this.ev[c.e]); }
    const [cx, cy] = proj(ll[0], ll[1]);
    const F = this._field(ps, nodes, false, profile, cvActive, cx, cy, R);
    const B = this._field(ns, nodes, true, profile, cvActive, cx, cy, R);
    let best = null;
    for (const c of cands) {
      const L = this.elen[c.e] / 10, e = c.e;
      const infra = this.ebi[e] === BI.SEGREGATED || this.ebi[e] === BI.PAINTED || this.ert[e] === RT.CYCLEWAY
        || (this.efl[e] & FL.SHORTCUT) || (cvActive && this.cvOf(e, cvActive) > 0);
      for (const dir of [0, 1]) {
        const q = this._perM(e, dir, cost, swc, cvActive);
        if (!q) continue;
        const nIn = dir === 0 ? this.eu[e] : this.ev[e], nOut = dir === 0 ? this.ev[e] : this.eu[e];
        const toP = dir === 0 ? c.along : L - c.along, fromP = L - toP; // metros de tramo antes y después del punto
        let a = F.has(nIn) ? F.get(nIn) + toP * q.c : Infinity;
        if (ps.e === e && (dir === 0 ? ps.along <= c.along : ps.along >= c.along)) a = Math.min(a, Math.abs(c.along - ps.along) * q.c);
        let b = B.has(nOut) ? B.get(nOut) + fromP * q.c : Infinity;
        if (ns.e === e && (dir === 0 ? ns.along >= c.along : ns.along <= c.along)) b = Math.min(b, Math.abs(ns.along - c.along) * q.c);
        const score = a + b + VIA_LAMBDA * c.dist + (infra ? 0 : VIA_NOINFRA);
        if (score < Infinity && (!best || score < best.score)) best = { ...c, dir, score };
      }
    }
    return best || this.snap(ll);
  }

  // Ruta que pasa por varias paradas en orden: [partida, parada1, ..., destino].
  // isVia[i] = true: el punto i es un punto de paso (se pasa por él sin detenerse ni dar la vuelta) y se
  // ubica con resolveVia. cache (Map opcional) guarda cada tramo y cada punto ubicado: al arrastrar la ruta
  // solo se recalcula lo que cambia. r.resolved[i] = dónde quedó cada punto de paso sobre la vía.
  routeVia(points, profile = 'segura', cvActive = false, cache = null, isVia = null) {
    const k6 = (p) => p[0].toFixed(6) + ',' + p[1].toFixed(6);
    const memo = (key, fn) => {
      if (!cache) return fn();
      let r = cache.get(key);
      if (r === undefined) { r = fn(); if (cache.size > 400) cache.clear(); cache.set(key, r); }
      return r;
    };
    const pc = `${profile}|${cvActive | 0}`;
    const res = points.map((p, i) => (isVia && isVia[i] && i > 0 && i < points.length - 1
      ? memo(`via|${pc}|${k6(points[i - 1])}|${k6(p)}|${k6(points[i + 1])}`, () => this.resolveVia(points[i - 1], p, points[i + 1], profile, cvActive))
      : null));
    const tag = (x) => (x ? `${x.e}:${x.along.toFixed(1)}:${x.dir ?? ''}` : '');
    const legs = [];
    for (let i = 0; i < points.length - 1; i++) {
      const a = res[i], b = res[i + 1];
      const r = memo(`leg|${pc}|${k6(points[i])}|${k6(points[i + 1])}|${tag(a)}|${tag(b)}`,
        // Si el punto está en un callejón sin salida no hay cómo pasar sin devolverse: se permite la vuelta
        () => this.route(points[i], points[i + 1], profile, cvActive, { s: a || undefined, sDir: a?.dir, t: b || undefined, tDir: b?.dir })
          || ((a || b) ? this.route(points[i], points[i + 1], profile, cvActive, { s: a || undefined, t: b || undefined }) : null));
      if (!r) return null;
      legs.push(r);
    }
    const out = legs.length === 1 ? { ...legs[0], legs: [{ endIdx: legs[0].coords.length - 1, length: legs[0].length, time: legs[0].time }] } : mergeLegs(legs);
    out.resolved = res.map((x) => (x ? x.point : null));
    return out;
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
      const cat = p.m ? 'anden' : this.category(p.e, cvActive);
      const cvId = !p.m && cvActive ? this.cvOf(p.e, cvActive) : 0, cvOn = cvId > 0;
      const fl = this.efl[p.e];
      const sec = (len / 1000 / speedKmh(this.ert[p.e], this.ebi[p.e], cvOn, fl & FL.UNPAVED, fl & FL.SHORTCUT, p.m || (fl & FL.ANDEN))) * 3600;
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
      segs.push({ e: p.e, cat, len, name: this.ename[p.e], cv: cvId, i0: startIdx, i1: coords.length - 1 });
    }
    if (coords.length < 2) return null;
    time += signals * SIGNAL_WAIT;
    return finishRoute({ profile, cv: cvActive, coords, segs, length, time, signals, sigPts, byCat, from, to });
  }

  category(e, cvActive) {
    const bi = this.ebi[e], rt = this.ert[e];
    if (this.efl[e] & FL.SHORTCUT) return 'atajo';
    if (this.efl[e] & FL.ANDEN) return 'anden';
    if (cvActive && this.cvOf(e, cvActive) && rt !== RT.WALK) return 'ciclovia';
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
      // ow = 1: un solo sentido (las coordenadas quedan en el sentido permitido, para dibujar flechas)
      const one = cat !== 'atajo' && ((fl & FL.FWD) === 0) !== ((fl & FL.BWD) === 0);
      let coords = this.edgeCoords(e);
      if (one && !(fl & FL.FWD)) coords = coords.reverse();
      feats.push({ type: 'Feature', properties: { cat, ow: one ? 1 : 0, n: this.ename[e] }, geometry: { type: 'LineString', coordinates: coords } });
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
      const a = this.snapShortcut(c[0]);
      const b = this.snapShortcut(c[c.length - 1]);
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
