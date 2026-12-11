// Configuración de Firebase: talleres que reportan los ciclistas y cuenta con Google (lugares y rutas en la nube).
// Con null la app funciona igual, pero todo queda guardado solo en el celular.
// Sale de la consola de Firebase (Configuración del proyecto → Tus apps → App web → firebaseConfig).
// Estos datos no son secretos: identifican el proyecto, y la seguridad la dan las reglas de
// firestore.rules y los dominios autorizados en Authentication.
export const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCe6KL77bLEuaUfO_MfWmHu1xak895sGZ4',
  authDomain: 'ciclobgt.firebaseapp.com',
  projectId: 'ciclobgt',
  appId: '1:687817870616:web:b598824ce5b52d47d4a26d',
};
