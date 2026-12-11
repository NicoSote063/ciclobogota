// Cuenta con Google (Firebase): los lugares favoritos, las rutas guardadas y los atajos propios quedan en la
// nube y llegan a los otros celulares de la persona. Se carga solo si js/firebase-config.js tiene la
// configuración. Cada persona tiene un documento users/{uid} que solo ella puede leer y escribir
// (ver firestore.rules). Lo guardado se mezcla por elemento: gana el cambio más reciente, y lo borrado
// queda marcado un tiempo para que el borrado también llegue a los otros celulares.
const SDK = 'https://www.gstatic.com/firebasejs/13.2.0/';
const DELETED_DAYS = 120;

let fb = null, hooks = null, current = null, pushTimer = null, pushing = false, pending = false;

export function user() { return current; }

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
  auth.onAuthStateChanged(fb.auth, async (u) => {
    current = u;
    if (!u) { hooks.onState(''); return; }
    hooks.onState('Sincronizando…');
    await syncNow();
    hooks.onUser?.();
  });
  // Al volver a la app se traen los cambios hechos en otro celular
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && current) syncNow(); });
}

const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

export async function signIn() {
  if (!fb) return;
  const { A } = fb;
  const provider = new A.GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    // En el iPhone con la app instalada las ventanas emergentes no vuelven a la app: se usa redirección
    if (isIOS() && standalone()) await A.signInWithRedirect(fb.auth, provider);
    else await A.signInWithPopup(fb.auth, provider);
    hooks.toast('Listo: tus lugares y rutas quedan guardados en tu cuenta', 4000);
  } catch (e) {
    const code = e?.code || '';
    if (code === 'auth/popup-blocked' || code === 'auth/operation-not-supported-in-this-environment') {
      try { await A.signInWithRedirect(fb.auth, provider); return; } catch (e2) { console.warn(e2); }
    }
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
    console.warn('Inicio de sesión', e);
    hooks.toast(code === 'auth/network-request-failed' ? 'Sin internet: intenta de nuevo' : 'No se pudo iniciar sesión', 3500);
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

// ---------------------------------------------------------------- reportes de mecánicos
// Colección reportes/{id}: la lee todo el mundo; publica, corrige o confirma quien entró con su cuenta.
// `cambio` es la hora del servidor: cada celular pide solo lo que cambió desde la última vez.
const REP = (id) => fb.F.doc(fb.db, 'reportes', id);
const repData = (r) => ({ tipo: r.tipo, lon: r.lon, lat: r.lat, nombre: (r.nombre || '').slice(0, 60), serv: r.serv || [], dias: r.dias || [], horas: r.horas || [] });

export async function loadReports(since) {
  const { F, db } = fb;
  const q = F.query(F.collection(db, 'reportes'), F.where('cambio', '>', F.Timestamp.fromMillis(since || 0)), F.orderBy('cambio'), F.limit(3000));
  return (await F.getDocs(q)).docs.map((s) => {
    const d = s.data();
    return { id: s.id, ...repData(d), si: d.si, no: d.no, borrado: d.borrado, cambio: d.cambio?.toMillis() || 0, visto: d.visto?.toMillis() || 0 };
  });
}
export async function publishReport(r) {
  const now = fb.F.serverTimestamp(), snap = await fb.F.getDoc(REP(r.id));
  if (snap.exists()) await fb.F.updateDoc(REP(r.id), { ...repData(r), borrado: false, cambio: now });
  else await fb.F.setDoc(REP(r.id), { ...repData(r), uid: current.uid, si: 0, no: 0, borrado: false, creado: now, visto: now, cambio: now });
}
export async function removeReport(id) { await fb.F.updateDoc(REP(id), { borrado: true, cambio: fb.F.serverTimestamp() }); }
// "Sigue ahí" / "ya no está": un voto por persona y reporte (lo garantizan las reglas)
export async function voteReport(id, yes) {
  const { F, db } = fb, now = F.serverTimestamp(), b = F.writeBatch(db);
  b.set(F.doc(db, 'reportes', id, 'votos', current.uid), { v: yes ? 1 : -1, t: now });
  b.update(REP(id), yes ? { si: F.increment(1), visto: now, cambio: now } : { no: F.increment(1), cambio: now });
  await b.commit();
}

// ---------------------------------------------------------------- mezcla
const stamp = (x) => x?.updated || x?.created || '';
function clean(d) {
  const cut = new Date(Date.now() - DELETED_DAYS * 864e5).toISOString();
  const deleted = {};
  for (const [id, t] of Object.entries(d.deleted || {})) if (t > cut) deleted[id] = t;
  return { favs: d.favs || [], trips: d.trips || [], atajos: d.atajos || [], reportes: d.reportes || [], deleted };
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
  return { favs: list(a.favs, b.favs), trips: list(a.trips, b.trips), atajos: list(a.atajos, b.atajos), reportes: list(a.reportes, b.reportes), deleted };
}
