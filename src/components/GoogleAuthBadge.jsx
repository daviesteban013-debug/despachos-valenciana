import React, { useState } from 'react';
import { GoogleLogin, googleLogout } from '@react-oauth/google';
import { jwtDecode } from 'jwt-decode';
import { Loader2, LogOut, ShieldX } from 'lucide-react';
import { guardarSesion, borrarSesion } from '../utils/sesion';

const API_URL = import.meta.env.VITE_API_URL || '';

// VITE_GOOGLE_ALLOWED_DOMAIN es SOLO una ayuda visual de UX para que el
// selector de Google priorice las cuentas del dominio corporativo.
// ⚠️  NO es una validación de seguridad real: el parámetro "hd" del lado
// cliente puede ser ignorado o bypaseado. La validación obligatoria está
// en el backend (ALLOWED_EMAIL_DOMAIN / ALLOWED_EMAILS en wmsAuth.js).
const HINT_DOMAIN = import.meta.env.VITE_GOOGLE_ALLOWED_DOMAIN || undefined;

export default function GoogleAuthBadge({ user, setUser }) {
  const [authError, setAuthError] = useState(null); // null | '401' | '403' | '503'
  const [credencial, setCredencial] = useState(null); // la de Google, por si hay que volver a comprobarla
  const [reintentando, setReintentando] = useState(false);

  const handleSuccess = async (credentialResponse) => {
    setAuthError(null);
    setCredencial(credentialResponse);
    try {
      const decoded = jwtDecode(credentialResponse.credential);

      // Verificar con el backend ANTES de guardar al usuario en estado local.
      // Usamos el endpoint dedicado /api/auth/verify (con fallback a /api/despachos)
      let res = await fetch(`${API_URL}/api/auth/verify`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${credentialResponse.credential}` }
      });

      if (res.status === 404) {
        // Fallback por si el backend remoto aún no tiene /api/auth/verify
        res = await fetch(`${API_URL}/api/despachos`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${credentialResponse.credential}` }
        });
      }

      if (res.status === 403) {
        // Cuenta de Google válida pero no autorizada por el administrador
        setAuthError('403');
        return;
      }

      if (res.status >= 500) {
        // Servidor arrancando (o su base): no dice nada de la cuenta ni del token
        setAuthError('503');
        return;
      }

      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        console.error('Backend rechazó el token de Google:', res.status, errorData);
        setAuthError('401');
        return;
      }

      const backendData = await res.json().catch(() => ({}));

      // Acceso concedido → guardar sesión
      const userData = {
        name: backendData.user?.name || decoded.name,
        email: backendData.user?.email || decoded.email,
        picture: backendData.user?.picture || decoded.picture,
        preferencias: backendData.user?.preferencias || {},
        borrador_despacho: backendData.user?.borrador_despacho || null,
        // Sesión de 12 horas del servidor. Si no la entrega (sin SESSION_SECRET o versión
        // anterior), se sigue con el token de Google, que vence a la hora.
        token: backendData.sesion || credentialResponse.credential
      };
      setUser(userData);
      // Guardamos en localStorage para persistencia básica
      guardarSesion(userData);
      window.dispatchEvent(new CustomEvent('wms:auth-login'));
    } catch (error) {
      console.error('Error decodificando el token de Google:', error);
      setAuthError('401');
    }
  };

  const handleReintentar = async () => {
    setReintentando(true);
    await handleSuccess(credencial);
    setReintentando(false);
  };

  const handleError = () => {
    console.warn('[AUTH] Google Sign-In prompt cerrado o no completado.');
  };

  const handleLogout = () => {
    googleLogout();
    setUser(null);
    setAuthError(null);
    borrarSesion();
  };

  // ─── Pantalla de cuenta no autorizada (403) ───────────────────────────────
  if (authError === '403') {
    return (
      <div className="flex flex-col items-center gap-4 w-full text-center">
        <div className="w-14 h-14 bg-red-100 rounded-full flex items-center justify-center border border-red-200">
          <ShieldX className="w-7 h-7 text-red-600" />
        </div>
        <div>
          <p className="text-sm font-black text-slate-800">Cuenta no autorizada</p>
          <p className="text-xs text-slate-500 mt-1 max-w-xs">
            Tu cuenta de Google no tiene permisos para acceder al panel de logística de La Valenciana.
            Contacta al administrador si crees que esto es un error.
          </p>
        </div>
        <button
          onClick={handleLogout}
          className="mt-1 h-9 px-4 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 text-sm font-bold hover:bg-slate-200 transition-all active:scale-95"
        >
          Intentar con otra cuenta
        </button>
      </div>
    );
  }

  // ─── Pantalla de servidor arrancando (503) ────────────────────────────────
  if (authError === '503' || reintentando) {
    return (
      <div className="flex flex-col items-center gap-4 w-full text-center">
        <div>
          <p className="text-sm font-black text-slate-800">El servidor está arrancando</p>
          <p className="text-xs text-slate-500 mt-1 max-w-xs">
            Todavía no se puede comprobar tu cuenta. Espera unos segundos e intenta de nuevo.
          </p>
        </div>
        <button
          onClick={handleReintentar}
          disabled={reintentando}
          className="h-9 px-4 rounded-xl bg-slate-100 border border-slate-200 text-slate-700 text-sm font-bold hover:bg-slate-200 transition-all active:scale-95 disabled:opacity-60 flex items-center gap-2"
        >
          {reintentando && <Loader2 className="w-4 h-4 animate-spin" />}
          {reintentando ? 'Comprobando...' : 'Intentar de nuevo'}
        </button>
      </div>
    );
  }

  // ─── Pantalla de sesión expirada / token inválido (401) ───────────────────
  if (authError === '401') {
    return (
      <div className="flex flex-col items-center gap-4 w-full text-center">
        <p className="text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-xl px-3 py-2 max-w-xs">
          Tu sesión ha expirado o el token es inválido. Por favor inicia sesión nuevamente.
        </p>
        <GoogleLogin
          onSuccess={handleSuccess}
          onError={handleError}
          useOneTap
          theme="outline"
          shape="pill"
          {...(HINT_DOMAIN ? { hosted_domain: HINT_DOMAIN } : {})}
        />
      </div>
    );
  }

  // ─── Usuario ya logueado ──────────────────────────────────────────────────
  if (user) {
    const firstName = user.name ? user.name.split(' ')[0] : 'Usuario';
    const dateStr = new Date().toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'short' });
    const capitalizedDate = dateStr.charAt(0).toUpperCase() + dateStr.slice(1);

    return (
      <div className="flex items-center gap-3 bg-slate-50/80 hover:bg-white border border-slate-200/60 hover:border-slate-300 px-3 py-1.5 rounded-2xl shadow-sm hover:shadow transition-all group">
        <img
          src={user.picture}
          alt={user.name}
          className="w-9 h-9 rounded-xl shadow-sm border border-slate-100 group-hover:scale-105 transition-transform"
          referrerPolicy="no-referrer"
        />
        <div className="flex-col hidden sm:flex justify-center mr-1">
          <span className="text-[13px] font-black text-slate-800 leading-tight flex items-center gap-1 min-w-0">
            <span className="truncate max-w-[130px]">¡Hola, {firstName}!</span> <span className="text-sm origin-bottom-right group-hover:animate-bounce shrink-0">👋</span>
          </span>
          <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider mt-0.5">
            {capitalizedDate}
          </span>
        </div>
        <button
          onClick={handleLogout}
          className="p-2 hover:bg-red-50 text-slate-400 hover:text-red-600 rounded-xl transition-colors"
          title="Cerrar Sesión"
          aria-label="Cerrar Sesión"
        >
          <LogOut className="w-4 h-4" />
        </button>
      </div>
    );
  }

  // ─── Pantalla de login ────────────────────────────────────────────────────
  return (
    <div className="flex items-center justify-center">
      <GoogleLogin
        onSuccess={handleSuccess}
        onError={handleError}
        useOneTap
        theme="outline"
        shape="pill"
        // hosted_domain filtra visualmente las cuentas sugeridas al dominio corporativo.
        // ⚠️  Solo es una sugerencia de UX; la validación real está en el backend.
        {...(HINT_DOMAIN ? { hosted_domain: HINT_DOMAIN } : {})}
      />
    </div>
  );
}
