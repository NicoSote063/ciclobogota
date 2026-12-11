// CicloBogotá – cicloparqueaderos, talleres y mecánicos de la calle.
// Los datos oficiales vienen en data/servicios.json (pipeline/servicios.py). Además, cada ciclista puede reportar
// los mecánicos que se hacen en la calle: quedan en su celular y, si hay cuenta (js/cloud.js), se publican para
// todos; sin cuenta se pueden proponer por GitHub o enviar por otra app.
import { distM } from './graph.js';
import { fmtDist } from './nav.js';

export const TIPOS = {
  mecanico: { ico: '🔧', label: 'Mecánico de la calle' },
  taller: { ico: '🏪', label: 'Taller o tienda de bicicletas' },
  aire: { ico: '💨', label: 'Bomba de aire' },
  parq: { ico: '🅿️', label: 'Cicloparqueadero' },
};
const REPORTABLE = { mecanico: 'Mecánico de la calle', taller: 'Taller', aire: 'Bomba de aire' };
const SERV = { pinchazos: 'Pinchazos', aire: 'Aire', frenos: 'Frenos y cambios', repuestos: 'Repuestos' };
const DIAS = { semana: 'Lunes a viernes', sabado: 'Sábados', domingo: 'Domingos y festivos' };
const DIAS_CORTO = { semana: 'Lun a vie', sabado: 'Sábado', domingo: 'Dom. y festivos' };
const HORAS = { manana: 'Mañana', tarde: 'Tarde', noche: 'Noche' };
const LAYERS = ['sv-parq', 'sv-taller'];
const APP_URL = 'https://nicosote063.github.io/ciclobogota/';
const MAX_AGE = 180 * 864e5; // un reporte que nadie confirma en 6 meses deja de mostrarse

let C = null;            // lo que comparte js/app.js: S, map, $, esc, toast, showSheet…
let official = [];       // datos de servicios.json
let cloudReports = [];   // reportes de otros ciclistas (Firestore)
let items = new Map();   // todo lo visible, por id
let draft = null;        // reporte que se está llenando
let meta = null;
const hidden = () => new Set(C.store.get('cb.ocultos', []));

export function init(ctx) { C = ctx; }
export const sources = () => meta;

// ------------------------------------------------------------------ Datos
export async function load() {
  try {
    const d = await fetch('data/servicios.json', { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error(r.status); return r.json(); });
    meta = { fuentes: d.fuentes, parq: d.parq.length, talleres: d.talleres.length };
    official = [
      ...d.parq.map(([lon, lat, n, dir, h, cupos, sello, priv, src]) => ({ id: `p${lon},${lat}`, tipo: 'parq', lon, lat, n, d: dir, h, cupos, sello, priv, src })),
      ...d.talleres.filter((t) => TIPOS[t.tipo]).map((t) => ({ ...t, src: t.com ? 'c' : 'o' })),
    ];
  } catch (e) { console.warn('servicios', e); }
  refresh();
}
// Un reporte (mío o de otro ciclista) con la misma forma que los datos oficiales
const fromReport = (r, src) => ({ id: r.id, tipo: r.tipo, lon: r.lon, lat: r.lat, n: r.nombre, serv: r.serv, dias: r.dias, horas: r.horas, src, si: r.si, no: r.no, visto: r.visto });
export function refresh() {
  items = new Map();
  const off = hidden();
  for (const x of official) if (!off.has(x.id)) items.set(x.id, x);
  for (const r of cloudReports) if (TIPOS[r.tipo] && !off.has(r.id)) items.set(r.id, fromReport(r, 'n'));
  for (const r of C.S.reports) items.set(r.id, fromReport(r, 'yo'));
  const fc = (list) => ({ type: 'FeatureCollection', features: list.map((x) => ({ type: 'Feature',
    properties: { id: x.id, icon: iconOf(x), k: x.priv ? 2 : x.sello ? 0 : 1 }, geometry: { type: 'Point', coordinates: [x.lon, x.lat] } })) });
  const all = [...items.values()];
  C.setGeo('parq', fc(all.filter((x) => x.tipo === 'parq')));
  C.setGeo('talleres', fc(all.filter((x) => x.tipo !== 'parq')));
}
const iconOf = (x) => (x.tipo === 'parq' ? (x.priv ? 'sv-p-priv' : x.sello ? 'sv-p-sello' : 'sv-p') : 'sv-' + x.tipo);
function near(ll, filter, n, max = Infinity) {
  return [...items.values()].filter(filter).map((x) => ({ x, d: distM(ll, [x.lon, x.lat]) })).filter((o) => o.d <= max).sort((a, b) => a.d - b.d).slice(0, n);
}
const isRepair = (x) => x.tipo !== 'parq' && !x.venta;
const isPublicParq = (x) => x.tipo === 'parq' && !x.priv;

// ------------------------------------------------------------------ Mapa
const WRENCH = 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z';
function iconImage(bg, fg, border, kind) {
  const n = 56, c = document.createElement('canvas');
  c.width = c.height = n;
  const x = c.getContext('2d');
  x.fillStyle = bg; x.strokeStyle = border; x.lineWidth = 4;
  x.beginPath();
  if (kind === 'P') x.roundRect(6, 6, n - 12, n - 12, 10); else x.arc(n / 2, n / 2, n / 2 - 5, 0, 7);
  x.fill(); x.stroke();
  x.fillStyle = x.strokeStyle = fg;
  if (kind === 'llave') {
    x.translate(n / 2, n / 2); x.scale(1.25, 1.25); x.translate(-12, -12);
    x.fill(new Path2D(WRENCH));
  } else {
    x.font = `800 ${kind === 'P' ? 34 : 17}px system-ui, sans-serif`;
    x.textAlign = 'center'; x.textBaseline = 'middle';
    x.fillText(kind, n / 2, n / 2 + 2);
  }
  return x.getImageData(0, 0, n, n);
}
const ICONS = {
  'sv-p': ['#0369a1', '#fff', '#fff', 'P'], 'sv-p-sello': ['#0369a1', '#fff', '#fbbf24', 'P'], 'sv-p-priv': ['#94a3b8', '#fff', '#fff', 'P'],
  'sv-mecanico': ['#facc15', '#1f2937', '#1f2937', 'llave'], 'sv-taller': ['#c2410c', '#fff', '#fff', 'llave'],
  'sv-aire': ['#0284c7', '#fff', '#fff', 'aire'],
};
export function addLayers() {
  const { map } = C;
  for (const [id, a] of Object.entries(ICONS)) if (!map.hasImage(id)) map.addImage(id, iconImage(...a), { pixelRatio: 2 });
  // Los cicloparqueaderos son muchos: aparecen al acercarse, y de lejos los que no caben se ocultan
  map.addLayer({ id: 'sv-parq', type: 'symbol', source: 'parq', minzoom: 13.5,
    layout: { 'icon-image': ['get', 'icon'], 'symbol-sort-key': ['get', 'k'], 'icon-padding': 1,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 13.5, 0.55, 16, 0.8, 18, 1], 'icon-allow-overlap': ['step', ['zoom'], false, 16.5, true] } });
  map.addLayer({ id: 'sv-taller', type: 'symbol', source: 'talleres', minzoom: 11.5,
    layout: { 'icon-image': ['get', 'icon'], 'icon-padding': 1,
      'icon-size': ['interpolate', ['linear'], ['zoom'], 11.5, 0.5, 14, 0.8, 17, 1.1], 'icon-allow-overlap': ['step', ['zoom'], false, 13.5, true] } });
}
export function updateVisibility() {
  const { map, $, S } = C;
  if (!map.getLayer('sv-parq')) return;
  const calm = !S.edit && !S.draw; // al ajustar la ruta o dibujar un atajo no estorban
  map.setLayoutProperty('sv-parq', 'visibility', calm && $('lyrParq').checked ? 'visible' : 'none');
  map.setLayoutProperty('sv-taller', 'visibility', calm && $('lyrTal').checked ? 'visible' : 'none');
}
// Servicio que hay bajo el dedo
export function hit(pt) {
  const layers = LAYERS.filter((id) => C.map.getLayer(id));
  if (!layers.length) return null;
  const f = C.map.queryRenderedFeatures([[pt.x - 8, pt.y - 8], [pt.x + 8, pt.y + 8]], { layers });
  const best = f.find((x) => x.layer.id === 'sv-taller') || f[0];
  return best ? items.get(best.properties.id) || null : null;
}

// ------------------------------------------------------------------ Textos
const list = (o, keys) => (keys || []).filter((k) => o[k]).map((k) => o[k]);
const whenText = (x) => [list(DIAS, x.dias).join(', '), list(HORAS, x.horas).join(', ').toLowerCase()].filter(Boolean).join(' · ');
function titleOf(x) {
  if (x.n) return x.n;
  if (x.tipo === 'parq') return x.src === 'm' && !x.priv ? 'Cicloparqueadero público' : 'Cicloparqueadero';
  return TIPOS[x.tipo].label;
}
const placeOf = (x) => x.d || C.nearbyLabel([x.lon, x.lat]);
function ago(ms) {
  const d = Math.floor((Date.now() - ms) / 864e5);
  return d < 1 ? 'hoy' : d === 1 ? 'ayer' : d < 60 ? `hace ${d} días` : `hace ${Math.round(d / 30)} meses`;
}
// Desde dónde se mide "cerca": mi ubicación o, si no se sabe, el centro del mapa
function here() {
  const me = C.S.me?.ll;
  if (me && C.inBogota(me)) return { ll: me, mine: true };
  const c = C.map.getCenter();
  return { ll: [c.lng, c.lat], mine: false };
}

// ------------------------------------------------------------------ Hojas
export function showItem(x) {
  const { S, esc } = C;
  if (!x) return;
  const t = TIPOS[x.tipo], h = here();
  const sub = [placeOf(x), h.mine ? 'a ' + fmtDist(distM(h.ll, [x.lon, x.lat])) : ''].filter(Boolean).join(' · ');
  S.tapped = { lon: x.lon, lat: x.lat, label: titleOf(x), sub: placeOf(x) };
  const rows = [];
  if (x.tipo === 'parq') {
    if (x.sello) rows.push(`🏅 Con sello de calidad ${x.sello === 1 ? 'Oro' : 'Plata'}`);
    if (x.h) rows.push(`🕒 ${esc(x.h)}`);
    if (x.cupos) rows.push(`🚲 ${x.cupos} cupos`);
    if (x.priv) rows.push('🔒 Solo para quienes estudian, trabajan o van a ese lugar');
  } else {
    const sv = list(SERV, x.serv);
    if (sv.length) rows.push(`🛠️ ${esc(sv.join(', '))}`);
    const w = whenText(x) || x.h;
    if (w) rows.push(`🕒 ${esc(w)}`);
    if (x.tel) rows.push(`📞 <a href="tel:${esc(x.tel.replace(/[^\d+]/g, ''))}">${esc(x.tel)}</a>`);
    if (x.src === 'n' && x.visto) rows.push(`✓ Confirmado ${ago(x.visto)}${x.si ? ` · ${x.si} ciclista${x.si === 1 ? '' : 's'} dice${x.si === 1 ? '' : 'n'} que sigue ahí` : ''}`);
  }
  const src = { m: 'Secretaría de Movilidad', o: 'OpenStreetMap', c: 'Reportado por un ciclista', n: 'Reportado por un ciclista', yo: 'Lo reportaste tú' }[x.src];
  const go = S.nav ? '<button class="btn-primary" data-act="svdetour">Ir allá ahora</button><button class="btn-secondary" data-act="closesheet">Seguir mi ruta</button>'
    : `<button class="btn-primary" data-act="goto">Ir aquí</button>${S.to && S.stops.length < C.MAX_STOPS ? '<button class="btn-secondary" data-act="addstop">+ Parada</button>' : ''}`;
  const id = esc(x.id);
  const links = x.src === 'yo'
    ? `<button class="link" data-act="svedit" data-id="${id}">✎ Editar</button><button class="link" data-act="svshare" data-id="${id}">Compartir</button><button class="link danger" data-act="svdel" data-id="${id}">Eliminar</button>`
    : `${x.src === 'n' ? `<button class="link" data-act="svyes" data-id="${id}">👍 Sigue ahí</button>` : ''}<button class="link" data-act="svgone" data-id="${id}">👎 Ya no está</button>`;
  C.showSheet(`<div class="place sv-place"><div class="sv-kind">${t.ico} ${t.label}</div>
    <div><div class="title">${esc(titleOf(x))}</div><div class="sub">${esc(sub)}</div></div>
    ${rows.length ? `<ul class="sv-rows">${rows.map((r) => `<li>${r}</li>`).join('')}</ul>` : ''}
    <div class="row">${go}</div><div class="sv-links">${links}</div><p class="small sv-src">${src ? 'Fuente: ' + src : ''}</p></div>`);
}
export function openItem(id) {
  const x = items.get(id);
  if (!x) return;
  C.map.easeTo({ center: [x.lon, x.lat], zoom: Math.max(C.map.getZoom(), 16), padding: { bottom: window.innerWidth < 700 ? 240 : 0 }, duration: 500 });
  showItem(x);
}
const rowHtml = ({ x, d }) => `<li><button class="main" data-act="svopen" data-id="${C.esc(x.id)}"><span class="ico">${TIPOS[x.tipo].ico}</span>
  <span class="txt"><div class="t">${C.esc(titleOf(x))}</div><div class="s"><b>${fmtDist(d)}</b> · ${C.esc([x.n ? (x.tipo === 'parq' ? '' : TIPOS[x.tipo].label) : '', placeOf(x)].filter(Boolean).join(' · '))}</div></span></button></li>`;
// Lo más cercano: talleres (¿se pinchó?) y cicloparqueaderos (del destino, si hay ruta)
export function showNear() {
  const { S } = C, h = here();
  const tal = near(h.ll, isRepair, 5, 5000), dest = S.to ? [S.to.lon, S.to.lat] : null;
  const par = near(dest || h.ll, isPublicParq, 3);
  C.showSheet(`<div class="sheet-head"><h3>🔧 ¿Se pinchó?</h3></div>
    <button class="btn-primary sv-report" data-act="report">📣 Reportar un mecánico o taller</button>
    <h4>Talleres ${h.mine ? 'cerca de ti' : 'cerca del centro del mapa'}</h4><ul class="list">${tal.map(rowHtml).join('') || '<p class="empty">No conocemos talleres a menos de 5 km. Si ves uno, repórtalo.</p>'}</ul>
    <h4>Cicloparqueaderos ${dest ? 'cerca de tu destino' : h.mine ? 'cerca de ti' : ''}</h4><ul class="list">${par.map(rowHtml).join('')}</ul>
    <div class="sheet-actions"><button class="btn-secondary" data-act="closesheet">Cerrar</button></div>`);
}
// Para la hoja de la ruta lista: dónde dejar la bici al llegar
export function parkingNote() {
  const { S, esc } = C;
  if (!S.to) return '';
  const o = near([S.to.lon, S.to.lat], isPublicParq, 1, 300)[0];
  return o ? `<button class="sv-note" data-act="svopen" data-id="${esc(o.x.id)}">🅿️ Cicloparqueadero a ${fmtDist(o.d)} de tu destino${o.x.n ? `: ${esc(o.x.n)}` : ''}${o.x.h && o.x.h.length < 45 ? ` <small>(${esc(o.x.h.toLowerCase())})</small>` : ''} ›</button>` : '';
}

// ------------------------------------------------------------------ Reportar
export function startReport(ll = null) {
  const { S } = C;
  draft = { ll, tipo: 'mecanico', serv: ['pinchazos'], dias: [], horas: [], nombre: '' };
  if (!ll && S.me && C.inBogota(S.me.ll)) draft.ll = [...S.me.ll];
  if (draft.ll) showForm(); else pickPlace();
}
function pickPlace() {
  readForm();
  if (C.S.nav) { C.toast('Aún no tenemos tu ubicación'); return; }
  C.hideSheet();
  C.S.pick = 'report';
  C.toast('Toca el mapa donde está el mecánico', 4000);
}
export function picked(ll) {
  if (!draft) startReport(ll);
  else { draft.ll = ll; showForm(); }
}
const seg = (key, opts, on) => `<div class="seg" data-rep="${key}">${Object.entries(opts).map(([k, v]) => `<button data-v="${k}" class="${on.includes(k) ? 'on' : ''}" aria-pressed="${on.includes(k)}">${v}</button>`).join('')}</div>`;
function readForm() { const i = C.$('repName'); if (i && draft) draft.nombre = i.value.trim(); }
function showForm() {
  const { esc, S } = C, d = draft;
  C.tempMarker.setLngLat(d.ll).addTo(C.map);
  const dup = near(d.ll, (x) => x.tipo !== 'parq' && x.id !== d.id, 1, 30)[0];
  const tipos = Object.fromEntries(Object.entries(REPORTABLE).map(([k, v]) => [k, `${TIPOS[k].ico} ${v}`]));
  C.map.easeTo({ center: d.ll, zoom: Math.max(C.map.getZoom(), 15.5), padding: { bottom: window.innerWidth < 700 ? window.innerHeight * 0.55 : 0 }, duration: 400 });
  C.showSheet(`<div class="place sv-form"><div><div class="title">${d.id ? 'Editar reporte' : 'Reportar un mecánico o taller'}</div>
      <div class="sub">📍 ${esc(C.nearbyLabel(d.ll))} ${S.nav ? '' : '<button class="link inline" data-act="repmove">Cambiar lugar</button>'}</div></div>
    ${dup ? `<div class="sv-dup">Ya hay uno a ${fmtDist(dup.d)}: <b>${esc(titleOf(dup.x))}</b>. <button class="link inline" data-act="svopen" data-id="${esc(dup.x.id)}">¿Es el mismo?</button></div>` : ''}
    ${seg('tipo', tipos, [d.tipo])}
    <input id="repName" class="input" maxlength="60" placeholder="Nombre o seña (p. ej. don Luis, frente al parque)" value="${esc(d.nombre)}">
    <div class="sv-only-rep"><div class="form-label">¿Qué arregla?</div>${seg('serv', SERV, d.serv)}</div>
    <div class="form-label">¿Cuándo está? (si lo sabes)</div>${seg('dias', DIAS_CORTO, d.dias)}${seg('horas', HORAS, d.horas)}
    <div class="sheet-actions"><button class="btn-primary" data-act="repsave">Guardar</button><button class="btn-secondary" data-act="closesheet">Cancelar</button></div></div>`);
  syncForm();
}
const syncForm = () => C.$('sheetBody').querySelector('.sv-only-rep')?.classList.toggle('hidden', draft.tipo === 'aire');
// Toque en una opción del formulario
export function formTap(btn) {
  const key = btn.parentElement.dataset.rep, v = btn.dataset.v;
  if (!draft || !key) return;
  if (key === 'tipo') draft.tipo = v;
  else draft[key] = draft[key].includes(v) ? draft[key].filter((k) => k !== v) : [...draft[key], v];
  for (const b of btn.parentElement.children) {
    const on = key === 'tipo' ? b.dataset.v === draft.tipo : draft[key].includes(b.dataset.v);
    b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
  }
  syncForm();
}
function saveForm() {
  readForm();
  const { S } = C, d = draft, now = new Date().toISOString();
  const old = d.id && S.reports.find((r) => r.id === d.id);
  const r = old || { id: 'r' + C.uid(), created: now };
  Object.assign(r, { tipo: d.tipo, lon: +d.ll[0].toFixed(5), lat: +d.ll[1].toFixed(5), nombre: d.nombre, serv: d.tipo === 'aire' ? [] : d.serv, dias: d.dias, horas: d.horas });
  if (old) { r.updated = now; r.pub = false; } else S.reports.push(r);
  C.saveReports();
  draft = null;
  C.tempMarker.remove();
  refresh();
  C.hideSheet();
  if (C.cloud()?.user()) publish(r);
  else if (S.nav) C.toast('Guardado. ¡Gracias! Sigue pedaleando', 3000);
  else showShare(r);
}
// Compartirlo con los demás ciclistas
function showShare(r) {
  const { esc } = C, id = esc(r.id), conCuenta = !!C.cloud();
  C.showSheet(`<div class="place"><div class="title">¿Lo compartimos con todos?</div>
    <div class="sub">Ya quedó en tu mapa. ${conCuenta ? 'Entra con tu cuenta de Google y lo verán todos los ciclistas.' : 'Si lo propones y se aprueba, lo verán todos los ciclistas.'}</div>
    <div class="row">${conCuenta ? '<button class="btn-primary" data-act="signin">Entrar con Google</button>' : `<button class="btn-primary" data-act="svgithub" data-id="${id}">Proponer en GitHub</button>`}
      <button class="btn-secondary" data-act="svtext" data-id="${id}">Enviar por otra app</button></div>
    <button class="link" data-act="closesheet">Ahora no</button></div>`);
}
const summary = (r) => [r.nombre, list(SERV, r.serv).join(', '), whenText(r)].filter(Boolean).join(' · ');
function issueText(r) {
  const f = { type: 'Feature', properties: { id: r.id, tipo: r.tipo, nombre: r.nombre, serv: r.serv, dias: r.dias, horas: r.horas }, geometry: { type: 'Point', coordinates: [r.lon, r.lat] } };
  return `${REPORTABLE[r.tipo]} reportado desde la app CicloBogotá.\n\n**Qué es:** ${summary(r) || '—'}\n**Mapa:** https://www.openstreetmap.org/?mlat=${r.lat}&mlon=${r.lon}#map=19/${r.lat}/${r.lon}\n\n`
    + '```geojson\n' + JSON.stringify(f) + '\n```\n\nPara incluirlo para todos, un mantenedor del proyecto agrega la etiqueta `aprobado`.';
}
async function shareText(r) {
  const text = `${TIPOS[r.tipo].ico} ${REPORTABLE[r.tipo]}${summary(r) ? ': ' + summary(r) : ''}\n📍 ${C.nearbyLabel([r.lon, r.lat])}\n${APP_URL}?to=${r.lon},${r.lat}`;
  try {
    if (navigator.share) { await navigator.share({ text }); return; }
    await navigator.clipboard.writeText(text);
    C.toast('Copiado: pégalo en WhatsApp');
  } catch (e) { if (e.name !== 'AbortError') C.toast('No se pudo compartir'); }
}

// ------------------------------------------------------------------ Reportes de todos (con cuenta)
async function publish(r) {
  try {
    await C.cloud().publishReport(r);
    r.pub = true; C.saveReports();
    C.toast('Publicado: ya lo ven los demás ciclistas. ¡Gracias!', 4000);
  } catch (e) { console.warn('reporte', e); C.toast('Guardado en tu celular; se publicará cuando haya internet', 4000); }
}
// Trae lo nuevo de los demás y publica lo que quedó pendiente
export async function syncCloud() {
  const cl = C.cloud();
  if (!cl) return;
  const saved = C.store.get('cb.repNube', { t: 0, list: [] });
  cloudReports = saved.list;
  refresh();
  try {
    const news = await cl.loadReports(saved.t);
    const byId = new Map(saved.list.map((r) => [r.id, r]));
    let t = saved.t;
    for (const r of news) { byId.set(r.id, r); t = Math.max(t, r.cambio); }
    cloudReports = [...byId.values()].filter((r) => !r.borrado && !(r.no >= 3 && r.no > r.si) && Date.now() - (r.visto || 0) < MAX_AGE);
    C.store.set('cb.repNube', { t, list: cloudReports });
    refresh();
    if (cl.user()) for (const r of C.S.reports) if (!r.pub) await publish(r);
  } catch (e) { console.warn('reportes', e); }
}
function hide(x) {
  C.store.set('cb.ocultos', [...hidden(), x.id]);
  refresh();
  C.hideSheet();
  C.restoreSheet();
  C.toast('Listo: ya no lo verás en tu mapa', 5000, { label: 'Deshacer', fn: () => { C.store.set('cb.ocultos', [...hidden()].filter((k) => k !== x.id)); refresh(); } });
}
async function vote(x, yes) {
  const cl = C.cloud();
  if (!cl?.user()) { if (yes) C.toast('Entra con tu cuenta de Google para confirmar', 3500); return; }
  try { await cl.voteReport(x.id, yes); if (yes) C.toast('¡Gracias por confirmar!'); } catch (e) { console.warn('voto', e); if (yes) C.toast('Ya lo habías confirmado'); }
}
export function reportsHtml() {
  const { S, esc } = C;
  if (!S.reports.length) return '';
  return `<h4>Mis reportes</h4><ul class="list">${S.reports.map((r) => `<li><button class="main" data-act="svopen" data-id="${esc(r.id)}"><span class="ico">${TIPOS[r.tipo]?.ico || '🔧'}</span>
    <span class="txt"><div class="t">${esc(r.nombre || REPORTABLE[r.tipo])}</div><div class="s">${esc(C.nearbyLabel([r.lon, r.lat]))}${r.pub ? ' · publicado' : ''}</div></span></button>
    <button class="mini danger" data-act="svdel" data-id="${esc(r.id)}" aria-label="Eliminar">🗑</button></li>`).join('')}</ul>`;
}

// ------------------------------------------------------------------ Botones de las hojas (data-act); devuelve true si era suyo
export function act(name, id) {
  const { S } = C;
  const mine = () => S.reports.find((r) => r.id === id);
  if (name === 'near') showNear();
  else if (name === 'report') startReport();
  else if (name === 'reporthere') startReport(S.tapped ? [S.tapped.lon, S.tapped.lat] : null);
  else if (name === 'repmove') pickPlace();
  else if (name === 'repsave') saveForm();
  else if (name === 'svopen') { C.tempMarker.remove(); openItem(id); }
  else if (name === 'svdetour') C.detour(S.tapped);
  else if (name === 'svshare') { const r = mine(); if (r) showShare(r); }
  else if (name === 'svgithub') { const r = mine(); if (r) { window.open(`https://github.com/${C.REPO}/issues/new?labels=taller&title=${encodeURIComponent('Taller: ' + (r.nombre || REPORTABLE[r.tipo]))}&body=${encodeURIComponent(issueText(r))}`, '_blank', 'noopener'); C.hideSheet(); C.restoreSheet(); } }
  else if (name === 'svtext') { const r = mine(); if (r) shareText(r); }
  else if (name === 'svedit') { const r = mine(); if (r) { draft = { id: r.id, ll: [r.lon, r.lat], tipo: r.tipo, serv: r.serv || [], dias: r.dias || [], horas: r.horas || [], nombre: r.nombre || '' }; showForm(); } }
  else if (name === 'svdel') {
    const r = mine();
    if (r?.pub) { r.pub = false; C.cloud()?.removeReport(id).catch((e) => console.warn('reporte', e)); } // si se deshace, se vuelve a publicar
    const fromSaved = C.$('sheet').dataset.view === 'saved';
    C.removeWithUndo(S.reports, id, C.saveReports, 'Reporte', () => { refresh(); if (fromSaved) C.showSavedSheet(); else { C.hideSheet(); C.restoreSheet(); } });
  } else if (name === 'svyes') { const x = items.get(id); if (x) vote(x, true); }
  else if (name === 'svgone') { const x = items.get(id); if (x) { if (x.src === 'n') vote(x, false); hide(x); } }
  else return false;
  return true;
}
// Al cerrar una hoja a medio llenar se quita el marcador
export function cancelForm() { if (draft && C.S.pick !== 'report') { draft = null; C.tempMarker.remove(); } }
