import { jwtDecode } from 'jwt-decode';

// Sesión guardada en el navegador (localStorage `wms_google_user`): datos del usuario y su token.
// El token es la sesión de 12 horas que entrega /api/auth/verify o, si el servidor no la tiene
// configurada, el ID token de Google (1 hora). Los dos son JWT con vencimiento y se leen igual, así
// que las sesiones guardadas antes de este cambio siguen sirviendo.
const CLAVE = 'wms_google_user';
const MARGEN_AL_ABRIR_SEG = 5 * 60;

function leer(margenSeg = 0) {
  try {
    const usuario = JSON.parse(localStorage.getItem(CLAVE));
    const token = usuario?.token || usuario?.credential;
    if (!token) return null;
    const { exp } = jwtDecode(token);
    const vencida = Boolean(exp) && exp - margenSeg < Math.floor(Date.now() / 1000);
    return { usuario, token, vencida };
  } catch {
    return null;
  }
}

export function guardarSesion(usuario) {
  localStorage.setItem(CLAVE, JSON.stringify(usuario));
}

export function borrarSesion() {
  localStorage.removeItem(CLAVE);
}

/** Borra la sesión y avisa (`wms:auth-expired`) para mostrar el login. Sin sesión guardada no hace nada. */
export function cerrarSesionVencida() {
  if (!localStorage.getItem(CLAVE)) return;
  borrarSesion();
  window.dispatchEvent(new CustomEvent('wms:auth-expired'));
}

/** Usuario guardado al abrir la pantalla, o null si no hay o le quedan menos de 5 minutos. */
export function usuarioGuardado() {
  const sesion = leer(MARGEN_AL_ABRIR_SEG);
  if (sesion && !sesion.vencida) return sesion.usuario;
  borrarSesion();
  return null;
}

/** Token vigente para la cabecera Authorization, o null. Si ya venció, cierra la sesión. */
export function tokenVigente() {
  const sesion = leer();
  if (!sesion?.vencida) return sesion?.token || null;
  cerrarSesionVencida();
  return null;
}
