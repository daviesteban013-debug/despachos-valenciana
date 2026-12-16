import { useEffect } from 'react';

// El plan gratis de Render duerme el servidor tras 15 minutos sin peticiones y tarda cerca de un
// minuto en despertar. Mientras la pantalla de conteo esté a la vista se le hace una petición cada
// 10 minutos, para que una pausa no deje esperando al siguiente artículo.
//
// Solo con la pantalla a la vista: una pestaña olvidada de noche gastaría las horas gratis del mes
// de Render y, sobre todo, las de la base en Neon.
const CADA_MS = 10 * 60 * 1000;
const URL_SALUD = `${import.meta.env.VITE_API_URL || ''}/api/health`;

export function useServidorDespierto() {
  useEffect(() => {
    const llamar = () => {
      if (document.visibilityState === 'visible') fetch(URL_SALUD, { cache: 'no-store' }).catch(() => {});
    };
    llamar(); // al abrir: el servidor va despertando mientras la persona inicia sesión
    const intervalo = setInterval(llamar, CADA_MS);
    document.addEventListener('visibilitychange', llamar); // al volver o desbloquear el celular
    return () => {
      clearInterval(intervalo);
      document.removeEventListener('visibilitychange', llamar);
    };
  }, []);
}
