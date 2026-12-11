// Cuenta con Google (Firebase): los lugares favoritos, las rutas guardadas, los atajos propios y el perfil quedan en la
// nube y llegan a los otros celulares de la persona. Se carga solo si js/firebase-config.js tiene la
// configuración. Cada persona tiene un documento users/{uid} que solo ella puede leer y escribir
// (ver firestore.rules). Lo guardado se mezcla por elemento: gana el cambio más reciente, y lo borrado
// queda marcado un tiempo para que el borrado también llegue a los otros celulares.
// Ver lo que publican los demás no pide cuenta. Publicar, confirmar, votar o decir que algo ya no está, sí:
// solo con la cuenta de Google (y así lo exigen también las reglas).
const SDK = 'https://www.gstatic.com/firebasejs/13.2.0/';
const DELETED_DAYS = 120;

let fb = null, hooks = null, current = null, pushTimer = null, pushing = false, pending = false;

export function user() { return current; } // solo si entró con Google

export async function initCloud(config, h) {
  hooks = h;
  const [app, auth, fs] = await Promise.all([
    import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore-lite.js'),
  ]);
  const fapp = app.initializeApp(config);
  fb = { auth: auth.getAuth(fapp), db: fs.getFirestore(fapp), A: auth, F: fs };
  fb.auth.languageCode = 'es';
  // Si se entró con redirección (iPhone con la app instalada), aquí se completa
  auth.getRedirectResult(fb.auth).catch((e) => console.warn('Inicio de sesión', e?.code || e));
  auth.onAuthStateChanged(fb.auth, entered);
  // Al volver a la app se traen los cambios hechos en otro celular
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && current) syncNow(); });
}

async function entered(u) {
  current = u && !u.isAnonymous ? u : null;
  if (!current) { hooks.onState(''); return; }
  hooks.onState('Sincronizando…');
  await syncNow();
  hooks.onUser?.();
}
// Quien publica, confirma o vota: siempre con su cuenta de Google
function someone() {
  if (!current) throw Object.assign(new Error('Entra con Google'), { code: 'unauthenticated' });
  return current;
}

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

export async function signIn() {
  if (!fb) return;
  const { A } = fb;
  const provider = new A.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const redirect = () => A.signInWithRedirect(fb.auth, provider);
  try {
    // En el iPhone con la app instalada las ventanas emergentes no vuelven a la app: se usa redirección
    if (isIOS() && standalone()) await redirect();
    else await A.signInWithPopup(fb.auth, provider);
    hooks.toast('Listo: tus lugares y rutas quedan guardados en tu cuenta', 4000);
    return true;
  } catch (e) {
    const code = e?.code || '';
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      try { await redirect(); return true; } catch (e2) { console.warn(e2); }
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return false;
    console.warn('Inicio de sesión', e);
    hooks.toast(code === 'auth/network-request-failed' ? 'Sin internet: intenta de nuevo' : 'No se pudo iniciar sesión', 3500);
    return false;
  }
}

export async function signOutCloud() {
  if (!fb) return;
  await fb.A.signOut(fb.auth);
  hooks.toast('Saliste de tu cuenta. Lo guardado sigue en este celular', 3500);
}

// Después de cada cambio local se sube todo (agrupando los cambios seguidos)
export function schedulePush() {
  if (!current) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(push, 1500);
}

const ref = () => fb.F.doc(fb.db, 'users', current.uid);

async function push() {
  if (!current) return;
  if (pushing) { pending = true; return; }
  pushing = true;
  try {
    await fb.F.setDoc(ref(), { data: JSON.stringify(clean(hooks.getLocal())), updated: new Date().toISOString(), v: 1 });
    hooks.onState('Guardado en tu cuenta');
  } catch (e) {
    console.warn('Sincronización', e);
    hooks.onState('Sin conexión: se guardará cuando vuelva el internet');
  } finally {
    pushing = false;
    if (pending) { pending = false; schedulePush(); }
  }
}

async function syncNow() {
  try {
    const snap = await fb.F.getDoc(ref());
    let remote = null;
    if (snap.exists()) { try { remote = JSON.parse(snap.data().data || '{}'); } catch { remote = null; } }
    const local = hooks.getLocal();
    const merged = merge(local, remote || {});
    if (JSON.stringify(merged) !== JSON.stringify(clean(local))) hooks.apply(merged);
    if (!remote || JSON.stringify(merged) !== JSON.stringify(clean(remote))) await push();
    else hooks.onState('Guardado en tu cuenta');
  } catch (e) {
    console.warn('Sincronización', e);
    hooks.onState('Sin conexión: se guardará cuando vuelva el internet');
  }
}

// ---------------------------------------------------------------- talleres: reportes y confirmaciones
// Colección reportes/{id}: la lee todo el mundo. Hay dos clases de documento:
//   - un mecánico o taller que reportó un ciclista (con sus datos), y
//   - con `base: true`, solo las confirmaciones de un taller que ya viene en el mapa (el id es el de OpenStreetMap).
// `visto` = última vez que alguien confirmó que sigue ahí; `no` = personas seguidas que dicen que ya no está.
// `cambio` es la hora del servidor: cada celular pide solo lo que cambió desde la última vez.
const REP = (id) => fb.F.doc(fb.db, 'reportes', id);
const repData = (r) => ({ tipo: r.tipo, lon: r.lon, lat: r.lat, nombre: (r.nombre || '').slice(0, 60), serv: r.serv || [], dias: r.dias || [], horas: r.horas || [] });

export async function loadReports(since) {
  const { F, db } = fb;
  const q = F.query(F.collection(db, 'reportes'), F.where('cambio', '>', F.Timestamp.fromMillis(since || 0)), F.orderBy('cambio'), F.limit(3000));
  return (await F.getDocs(q)).docs.map((s) => {
    const d = s.data();
    return { id: s.id, ...(d.base ? { base: true } : repData(d)), si: d.si || 0, no: d.no || 0, borrado: !!d.borrado, cambio: d.cambio?.toMillis() || 0, visto: d.visto?.toMillis() || 0 };
  });
}
// Publica o corrige un reporte propio. Corregirlo también cuenta como decir que sigue ahí
export async function publishReport(r) {
  const me = someone(), now = fb.F.serverTimestamp(), snap = await fb.F.getDoc(REP(r.id));
  const fresh = { ...repData(r), no: 0, ultNo: '', borrado: false, visto: now, cambio: now };
  if (!snap.exists()) await fb.F.setDoc(REP(r.id), { ...fresh, uid: me.uid, si: 0, creado: now });
  else await fb.F.updateDoc(REP(r.id), fresh);
}
export async function removeReport(id) { someone(); await fb.F.updateDoc(REP(id), { borrado: true, cambio: fb.F.serverTimestamp() }); }
// "Sigue ahí" / "ya no está". La primera vez que se confirma un taller del mapa se crea su documento
export async function confirmPlace(id, yes) {
  const { F } = fb, me = someone(), now = F.serverTimestamp(), snap = await F.getDoc(REP(id));
  if (!snap.exists()) {
    await F.setDoc(REP(id), { base: true, si: yes ? 1 : 0, no: yes ? 0 : 1, ultNo: yes ? '' : me.uid, visto: yes ? now : null, cambio: now });
    return;
  }
  const d = snap.data(), mine = d.uid === me.uid;
  if (yes) await F.updateDoc(REP(id), { si: mine ? d.si : F.increment(1), no: 0, ultNo: '', visto: now, cambio: now });
  else if (mine) await removeReport(id);
  else if (d.ultNo !== me.uid) await F.updateDoc(REP(id), { no: F.increment(1), ultNo: me.uid, cambio: now });
}

// ---------------------------------------------------------------- atajos y recorridos compartidos
// Los publica y los vota quien entró con Google; los lee todo el mundo. atajos/{id} lleva el alias; rutas/{id} no dice de quién es:
// el dueño queda en duenos/{id}, que nadie más puede leer. Los votos van en {col}/{id}/votos/{uid}: uno por persona.
export async function loadShared(col, since) {
  const { F, db } = fb;
  const q = F.query(F.collection(db, col), F.where('cambio', '>', F.Timestamp.fromMillis(since || 0)), F.orderBy('cambio'), F.limit(2000));
  return (await F.getDocs(q)).docs.map((s) => {
    const d = s.data(), x = { id: s.id, linea: String(d.linea || ''), si: d.si || 0, no: d.no || 0, borrado: !!d.borrado, cambio: d.cambio?.toMillis() || 0 };
    return col === 'atajos' ? { ...x, nombre: String(d.nombre || '').slice(0, 40), nota: String(d.nota || '').slice(0, 120), autor: String(d.autor || '').slice(0, 24) } : { ...x, largo: d.largo || 0 };
  });
}
export async function publishRuta(id, linea, largo) {
  const { F, db } = fb, b = F.writeBatch(db);
  if ((await F.getDoc(F.doc(db, 'rutas', id))).exists()) return; // ya había alcanzado a llegar
  b.set(F.doc(db, 'duenos', id), { uid: current.uid });
  b.set(F.doc(db, 'rutas', id), { linea, largo, si: 0, no: 0, borrado: false, cambio: F.serverTimestamp() });
  await b.commit();
}
export async function publishAtajo(id, a) {
  const r = fb.F.doc(fb.db, 'atajos', id);
  if ((await fb.F.getDoc(r)).exists()) return;
  await fb.F.setDoc(r, { ...a, uid: current.uid, si: 0, no: 0, borrado: false, cambio: fb.F.serverTimestamp() });
}
export async function editAtajo(id, fields) { await fb.F.updateDoc(fb.F.doc(fb.db, 'atajos', id), { ...fields, cambio: fb.F.serverTimestamp() }); }
// Queda la marca de borrado (para que se quite de los otros celulares) pero sin el recorrido
export async function removeShared(col, id) {
  await fb.F.updateDoc(fb.F.doc(fb.db, col, id), { linea: '', borrado: true, cambio: fb.F.serverTimestamp() });
}
export async function voteShared(col, id, yes) {
  const { F, db } = fb, me = someone(), b = F.writeBatch(db);
  b.set(F.doc(db, col, id, 'votos', me.uid), { si: yes, t: F.serverTimestamp() });
  b.update(F.doc(db, col, id), { [yes ? 'si' : 'no']: F.increment(1), cambio: F.serverTimestamp() });
  await b.commit();
}

// ---------------------------------------------------------------- mezcla
const stamp = (x) => x?.updated || x?.created || '';
function clean(d) {
  const cut = new Date(Date.now() - DELETED_DAYS * 864e5).toISOString();
  const deleted = {};
  for (const [id, t] of Object.entries(d.deleted || {})) if (t > cut) deleted[id] = t;
  return { favs: d.favs || [], trips: d.trips || [], atajos: d.atajos || [], reportes: d.reportes || [], perfil: d.perfil || {}, zonas: d.zonas || [], deleted };
}
export function merge(a, b) {
  a = clean(a); b = clean(b);
  const deleted = { ...a.deleted };
  for (const [id, t] of Object.entries(b.deleted)) if (!deleted[id] || t > deleted[id]) deleted[id] = t;
  const list = (la, lb) => {
    const out = [], seen = new Set();
    const pick = (x) => {
      if (seen.has(x.id)) return;
      seen.add(x.id);
      const other = (x === la.find((y) => y.id === x.id) ? lb : la).find((y) => y.id === x.id);
      const best = other && stamp(other) > stamp(x) ? other : x;
      if (deleted[x.id] && deleted[x.id] >= stamp(best)) return; // se borró después del último cambio
      out.push(best);
    };
    // Orden: lo de este celular primero (como lo ve la persona), luego lo nuevo que llegó
    la.forEach(pick); lb.forEach(pick);
    return out;
  };
  return { favs: list(a.favs, b.favs), trips: list(a.trips, b.trips), atajos: list(a.atajos, b.atajos), reportes: list(a.reportes, b.reportes),
    perfil: (b.perfil.updated || '') > (a.perfil.updated || '') ? b.perfil : a.perfil, zonas: list(a.zonas, b.zonas), deleted };
}
