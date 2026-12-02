// Configuración de Firebase para la cuenta con Google (guardar lugares y rutas en la nube).
// Mientras sea null la app funciona igual, todo queda guardado solo en el celular.
// Para activarla, pega aquí el objeto que da la consola de Firebase (Configuración del proyecto →
// Tus apps → App web → firebaseConfig). Estos datos no son secretos: identifican el proyecto, y la
// seguridad la dan las reglas de firestore.rules y los dominios autorizados en Authentication.
//
// export const FIREBASE_CONFIG = {
//   apiKey: '…',
//   authDomain: 'tu-proyecto.firebaseapp.com',
//   projectId: 'tu-proyecto',
//   appId: '…',
// };
export const FIREBASE_CONFIG = null;
