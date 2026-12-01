// CicloBogotá – búsqueda de direcciones al estilo bogotano ("Calle 72 # 10-34")
// usando los nombres de las calles del grafo, más búsqueda de lugares con Photon (OSM).

import { proj, unproj, distM } from './graph.js';

const BBOX = [-74.25, 4.45, -73.98, 4.84];

const strip = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

const TYPES = [
  [/^(?:avenida|av|avda)\s*(?:carrera|cra|kra|kr|cr|k)\b\s*/, 'KR'],
  [/^(?:avenida|av|avda)\s*(?:calle|cll|clle|cl)\b\s*/, 'CL'],
  [/^ak\s*(?=\d)/, 'KR'], [/^ac\s*(?=\d)/, 'CL'],
  [/^ak\b\s*/, 'KR'], [/^ac\b\s*/, 'CL'],
  [/^(?:carrera|carerra|karrera|cra|kra|crr|kr|cr|k)\b\s*/, 'KR'],
  [/^(?:carrera|cra|kra|kr|cr|k)(?=\d)/, 'KR'],
  [/^(?:calle|cll|clle|cl|c)\b\s*/, 'CL'],
  [/^(?:calle|cll|clle|cl)(?=\d)/, 'CL'],
  [/^(?:diagonal|diag|dg)\b\s*/, 'DG'],
  [/^(?:diagonal|diag|dg)(?=\d)/, 'DG'],
  [/^(?:transversal|transv|trans|trv|tv|tr)\b\s*/, 'TV'],
  [/^(?:transversal|transv|trv|tv|tr)(?=\d)/, 'TV'],
];
// Avenidas con nombre que equivalen a una calle/carrera numerada
const NAMED = [
  [/^(?:avenida |av )?boyaca\b\s*/, 'KR', '72'],
  [/^(?:avenida |av )?ciudad de cali\b\s*/, 'KR', '86'],
  [/^(?:avenida |av )?caracas\b\s*/, 'KR', '14'],
  [/^(?:autopista norte|autonorte|auto norte)\b\s*/, 'KR', '45'],
  [/^(?:avenida |av )?(?:nqs|norte quito sur)\b\s*/, 'KR', '30'],
  [/^(?:avenida |av )?chile\b\s*/, 'CL', '72'],
  [/^(?:avenida |av )?(?:el )?dorado\b\s*/, 'CL', '26'],
  [/^(?:avenida |av )?jimenez\b\s*/, 'CL', '13'],
  [/^(?:avenida |av )?pepe sierra\b\s*/, 'CL', '116'],
  [/^(?:avenida |av )68\b\s*/, 'KR', '68', true],
];
const GROUP = { CL: 'C', DG: 'C', KR: 'K', TV: 'K' };
const ALT_TYPES = { CL: ['CL', 'DG'], DG: ['DG', 'CL'], KR: ['KR', 'TV'], TV: ['TV', 'KR'] };
const TYPE_LABEL = { CL: 'Calle', KR: 'Carrera', DG: 'Diagonal', TV: 'Transversal' };

const NUM = '(\\d{1,3})\\s*([a-h])?\\s*(bis)?\\s*([a-h])?\\s*(sur|este)?';

function cleanText(s) {
  return strip(s)
    .replace(/n[°º]|nro\.?|numero|#/g, ' # ')
    .replace(/[.,;:]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseType(s) {
  for (const [re, t, num, consumed] of NAMED) {
    const m = s.match(re);
    if (m) return { type: t, rest: consumed ? `${num} ${s.slice(m[0].length)}` : `${num} ${s.slice(m[0].length)}`, named: true };
  }
  for (const [re, t] of TYPES) {
    const m = s.match(re);
    if (m) return { type: t, rest: s.slice(m[0].length) };
  }
  return null;
}

const mkStreet = (type, m, i) => ({ type, num: m[i], l1: m[i + 1] || '', bis: m[i + 2] ? 'bis' : '', l2: m[i + 3] || '', quad: m[i + 4] || '' });
export const streetKey = (s) => `${s.type}|${+s.num}|${s.l1}|${s.bis}|${s.l2}|${s.quad}`;
export function streetLabel(s) {
  const q = s.quad ? ' ' + s.quad[0].toUpperCase() + s.quad.slice(1) : '';
  return `${TYPE_LABEL[s.type]} ${+s.num}${s.l1.toUpperCase()}${s.bis ? ' Bis' : ''}${s.l2 ? ' ' + s.l2.toUpperCase() : ''}${q}`;
}
function numLabel(s) {
  return `${+s.num}${s.l1.toUpperCase()}${s.bis ? ' Bis' : ''}${s.l2 ? ' ' + s.l2.toUpperCase() : ''}`;
}

/** Interpreta un nombre de calle ("Avenida Calle 63A Bis Sur"). */
export function parseStreetName(name) {
  const s = cleanText(name);
  const t = parseType(s);
  if (!t) return null;
  const m = t.rest.match(new RegExp('^' + NUM + '(?:\\s|$)'));
  if (!m) return null;
  return mkStreet(t.type, m, 1);
}

/** Interpreta una dirección: "Calle 72 # 10-34", "Cra 7 No. 45-10", "Calle 26 sur # 68-20", "Calle 72 con Carrera 10". */
export function parseAddress(text) {
  const s = cleanText(text);
  // Cruce: "calle 72 con carrera 10"
  const parts = s.split(/\s+(?:con|y|x|&|esquina)\s+/);
  if (parts.length === 2) {
    const a = parseStreetName(parts[0]), b = parseStreetName(parts[1]);
    if (a && b && GROUP[a.type] !== GROUP[b.type]) return { via: a, cross: b, placa: 0, corner: true };
  }
  const t = parseType(s);
  if (!t) return null;
  const re = new RegExp('^' + NUM + '\\s*(?:#|no|n)?\\s*' + NUM + '(?:\\s*(?:-|\\s)\\s*(\\d{1,3}))?\\s*(sur|este)?\\b');
  const m = t.rest.match(re);
  if (!m) return null;
  const via = mkStreet(t.type, m, 1);
  const crossType = GROUP[t.type] === 'C' ? 'KR' : 'CL';
  const cross = mkStreet(crossType, m, 6);
  const placa = m[11] ? +m[11] : 0;
  const endQuad = m[12] || '';
  if (endQuad === 'sur') { if (GROUP[via.type] === 'C') via.quad = via.quad || 'sur'; else cross.quad = 'sur'; }
  if (endQuad === 'este') { if (GROUP[via.type] === 'K') via.quad = via.quad || 'este'; else cross.quad = 'este'; }
  return { via, cross, placa, named: !!t.named };
}

export class StreetIndex {
  constructor(graph, names) {
    this.g = graph;
    this.map = new Map();
    const memo = new Map();
    const keysFor = (id) => {
      if (memo.has(id)) return memo.get(id);
      const list = [names.n[id], ...((names.alt && names.alt[id]) || [])];
      const keys = new Set();
      for (const nm of list) {
        if (!nm) continue;
        const p = parseStreetName(nm);
        if (p) keys.add(streetKey(p));
      }
      const arr = [...keys];
      memo.set(id, arr);
      return arr;
    };
    for (let e = 0; e < graph.M; e++) {
      const id = graph.ename[e];
      if (!id) continue;
      for (const k of keysFor(id)) {
        let a = this.map.get(k);
        if (!a) this.map.set(k, (a = []));
        a.push(e);
      }
    }
  }

  edgesFor(st, relaxLetters = false) {
    for (const type of ALT_TYPES[st.type]) {
      const exact = this.map.get(streetKey({ ...st, type }));
      if (exact && exact.length) return exact;
    }
    if (relaxLetters && (st.l1 || st.bis || st.l2)) {
      return this.edgesFor({ ...st, l1: '', bis: '', l2: '' }, false);
    }
    return null;
  }

  segs(edges) {
    const out = [];
    for (const e of edges) {
      const pts = this.g.edgeCoords(e).map((p) => proj(p[0], p[1]));
      for (let i = 0; i < pts.length - 1; i++) out.push([pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]]);
    }
    return out;
  }

  // Puntos donde se cruzan dos calles (agrupados si están cerca)
  intersections(aEdges, bEdges, maxD = 35) {
    const A = this.segs(aEdges), B = this.segs(bEdges);
    let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
    for (const s of B) {
      bx0 = Math.min(bx0, s[0], s[2]); bx1 = Math.max(bx1, s[0], s[2]);
      by0 = Math.min(by0, s[1], s[3]); by1 = Math.max(by1, s[1], s[3]);
    }
    const hits = [];
    for (const a of A) {
      if (Math.max(a[0], a[2]) < bx0 - maxD || Math.min(a[0], a[2]) > bx1 + maxD || Math.max(a[1], a[3]) < by0 - maxD || Math.min(a[1], a[3]) > by1 + maxD) continue;
      for (const b of B) {
        const r = segSegClosest(a, b);
        if (r.d <= maxD) hits.push({ x: r.x, y: r.y, d: r.d, tx: a[2] - a[0], ty: a[3] - a[1] });
      }
    }
    hits.sort((p, q) => p.d - q.d);
    const groups = [];
    for (const h of hits) if (!groups.some((g) => Math.hypot(g.x - h.x, g.y - h.y) < 400)) groups.push(h);
    return groups;
  }

  /** Geocodifica una dirección; devuelve una lista de resultados (puede haber varias zonas). */
  geocode(text) {
    const p = parseAddress(text);
    if (!p) return [];
    const viaE = this.edgesFor(p.via, true);
    if (!viaE) return [];
    let crossE = this.edgesFor(p.cross, true);
    let approx = false;
    let pts = crossE ? this.intersections(viaE, crossE) : [];
    if (!pts.length && p.cross.type === 'KR') {
      const alt = this.edgesFor({ ...p.cross, type: 'TV' }, true);
      if (alt) pts = this.intersections(viaE, alt);
    }
    if (!pts.length) {
      // probar calles vecinas (la numeración a veces salta)
      for (const dn of [1, -1, 2, -2]) {
        const n2 = { ...p.cross, num: String(+p.cross.num + dn), l1: '', bis: '', l2: '' };
        const e2 = this.edgesFor(n2, true);
        if (e2) pts = this.intersections(viaE, e2);
        if (pts.length) { approx = true; break; }
      }
    }
    if (!pts.length && crossE) {
      // las calles no se tocan en el mapa: usar el punto donde pasan más cerca
      pts = this.intersections(viaE, crossE, 200);
      approx = pts.length > 0;
    }
    if (!pts.length) return [];
    const viaSegs = this.segs(viaE);
    const label = p.corner
      ? `${streetLabel(p.via)} con ${streetLabel(p.cross)}`
      : `${streetLabel(p.via).replace(/ (Sur|Este)$/, '')} # ${numLabel(p.cross)}${p.placa ? '-' + p.placa : ''}${p.via.quad ? ' ' + cap(p.via.quad) : p.cross.quad ? ' ' + cap(p.cross.quad) : ''}`;
    return pts.slice(0, 3).map((h) => {
      let x = h.x, y = h.y;
      if (p.placa) {
        // dirección en la que crece la numeración de la calle que cruza
        let dir = null;
        const next = this.edgesFor({ ...p.cross, num: String(+p.cross.num + 1), l1: '', bis: '', l2: '' }, true);
        if (next) {
          const q = this.intersections(viaE, next).filter((g) => Math.hypot(g.x - h.x, g.y - h.y) < 600)[0];
          if (q) dir = [q.x - h.x, q.y - h.y];
        }
        if (!dir) {
          if (GROUP[p.via.type] === 'C') dir = p.cross.quad === 'este' ? [1, 0] : [-1, 0];
          else dir = p.cross.quad === 'sur' ? [0, -1] : [0, 1];
        }
        const tl = Math.hypot(h.tx, h.ty) || 1;
        let ux = h.tx / tl, uy = h.ty / tl;
        if (ux * dir[0] + uy * dir[1] < 0) { ux = -ux; uy = -uy; }
        const dist = Math.min(p.placa, 150);
        x += ux * dist; y += uy * dist;
        // pegar el punto a la calle
        let best = null;
        for (const s of viaSegs) {
          const r = pointSeg(x, y, s);
          if (!best || r.d < best.d) best = r;
        }
        if (best && best.d < 60) { x = best.x; y = best.y; }
      }
      const [lon, lat] = unproj(x, y);
      return { lon, lat, label, sub: approx ? 'Dirección (aproximada)' : 'Dirección', kind: 'address' };
    });
  }
}

const cap = (s) => s[0].toUpperCase() + s.slice(1);

function pointSeg(x, y, s) {
  const dx = s[2] - s[0], dy = s[3] - s[1];
  const L2 = dx * dx + dy * dy;
  let t = L2 > 0 ? ((x - s[0]) * dx + (y - s[1]) * dy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = s[0] + t * dx, py = s[1] + t * dy;
  return { x: px, y: py, d: Math.hypot(px - x, py - y) };
}

function segSegClosest(a, b) {
  // ¿se cruzan?
  const rx = a[2] - a[0], ry = a[3] - a[1], sx = b[2] - b[0], sy = b[3] - b[1];
  const den = rx * sy - ry * sx;
  if (Math.abs(den) > 1e-9) {
    const qx = b[0] - a[0], qy = b[1] - a[1];
    const t = (qx * sy - qy * sx) / den, u = (qx * ry - qy * rx) / den;
    if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return { x: a[0] + t * rx, y: a[1] + t * ry, d: 0 };
  }
  const c = [pointSeg(a[0], a[1], b), pointSeg(a[2], a[3], b), pointSeg(b[0], b[1], a), pointSeg(b[2], b[3], a)];
  let best = c[0];
  for (const r of c) if (r.d < best.d) best = r;
  return best;
}

/** Lugares (centros comerciales, parques, universidades…) con Photon, basado en OpenStreetMap. */
export async function searchPlaces(q, near, signal) {
  const url = new URL('https://photon.komoot.io/api/');
  url.searchParams.set('q', q);
  url.searchParams.set('limit', '8');
  url.searchParams.set('bbox', BBOX.join(','));
  if (near) { url.searchParams.set('lon', near[0].toFixed(4)); url.searchParams.set('lat', near[1].toFixed(4)); }
  const res = await fetch(url, { signal });
  if (!res.ok) return [];
  const data = await res.json();
  const seen = new Set();
  const out = [];
  for (const f of data.features || []) {
    const [lon, lat] = f.geometry.coordinates;
    if (lon < BBOX[0] || lon > BBOX[2] || lat < BBOX[1] || lat > BBOX[3]) continue;
    const p = f.properties || {};
    const label = p.name || [p.street, p.housenumber].filter(Boolean).join(' ') || 'Lugar';
    const sub = [p.name && p.street ? [p.street, p.housenumber].filter(Boolean).join(' ') : '', p.district || p.locality || '', p.city || '']
      .filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(', ');
    const key = label + '|' + Math.round(lon * 1000) + '|' + Math.round(lat * 1000);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ lon, lat, label, sub, kind: 'place', d: near ? distM(near, [lon, lat]) : 0 });
  }
  return out;
}
