import { tokenVigente, cerrarSesionVencida } from '../../../utils/sesion';

// Cliente HTTP del módulo Cuadre de Inventario.
// Sin datos de respaldo: si el servidor falla, se lanza el error para mostrarlo.
const API_BASE = `${import.meta.env.VITE_API_URL || ''}/api`;
const API = `${API_BASE}/cuadre`;

// Recién despertado, el servidor responde 503 con código ARRANCANDO mientras no pueda comprobar la
// cuenta en la base. Se espera hasta 20 segundos antes de mostrar el error. No alcanzó a hacer nada con
// la petición, así que repetirla es seguro también al guardar.
const ESPERA_ARRANQUE_MS = 2000;
const REINTENTOS_ARRANQUE = 10;

async function pedir(ruta, opciones = {}, reintentos = REINTENTOS_ARRANQUE) {
  const { method = 'GET', body, form, base = API } = opciones;
  const t = tokenVigente();
  const headers = {};
  if (t) headers.Authorization = `Bearer ${t}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${base}${ruta}`, {
      method,
      headers,
      body: form || (body !== undefined ? JSON.stringify(body) : undefined)
    });
  } catch {
    throw new Error('No hay conexión con el servidor. Revisa la red e intenta de nuevo.');
  }

  if (res.status === 401) {
    cerrarSesionVencida();
    throw new Error('Tu sesión expiró. Vuelve a iniciar sesión.');
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (data.codigo === 'ARRANCANDO' && reintentos > 0) {
      await new Promise(ok => setTimeout(ok, ESPERA_ARRANQUE_MS));
      return pedir(ruta, opciones, reintentos - 1);
    }
    throw new Error(data.error || `Error del servidor (${res.status})`);
  }
  return res;
}

const json = async (ruta, opciones) => (await pedir(ruta, opciones)).json();

const archivo = async (ruta, nombrePorDefecto) => {
  const res = await pedir(ruta);
  const nombre = /filename="([^"]+)"/.exec(res.headers.get('Content-Disposition') || '')?.[1] || nombrePorDefecto;
  return { blob: await res.blob(), nombre };
};

export const cuadreApi = {
  permisos: () => json('/permisos'),
  bodegas: () => json('/bodegas'),
  // Con jornada y bodega, cada artículo trae sus existencias según la última carga del TNS
  buscarArticulos: (q, { jornadaId, bodega } = {}) => {
    const p = new URLSearchParams({ q, limite: 15 });
    if (jornadaId) p.append('jornada_id', jornadaId);
    if (bodega) p.append('bodega', bodega);
    return json(`/articulos?${p.toString()}`);
  },

  jornadas: () => json('/jornadas'),
  jornada: (id) => json(`/jornadas/${id}`),
  crearJornada: (datos) => json('/jornadas', { method: 'POST', body: datos }),
  actualizarJornada: (id, datos) => json(`/jornadas/${id}`, { method: 'PATCH', body: datos }),
  importar: (id, { articulos, existencias, nota }) => {
    const form = new FormData();
    if (articulos) form.append('articulos', articulos);
    if (existencias) form.append('existencias', existencias);
    if (nota) form.append('nota', nota);
    return json(`/jornadas/${id}/importar`, { method: 'POST', form });
  },
  cargas: (jornadaId) => json(`/jornadas/${jornadaId}/cargas`),
  borrarCarga: (cargaId) => json(`/cargas/${cargaId}`, { method: 'DELETE' }),
  traslados: (jornadaId) => json(`/jornadas/${jornadaId}/traslados`),

  planillas: (jornadaId) => json(`/jornadas/${jornadaId}/planillas`),
  crearPlanilla: (jornadaId, datos) => json(`/jornadas/${jornadaId}/planillas`, { method: 'POST', body: datos }),
  planilla: (id) => json(`/planillas/${id}`),
  misPlanillas: () => json('/mis-planillas'),
  editarEquipo: (id, datos) => json(`/planillas/${id}/equipo`, { method: 'PUT', body: datos }),
  actualizarPlanilla: (id, datos) => json(`/planillas/${id}`, { method: 'PATCH', body: datos }),
  borrarPlanilla: (id) => json(`/planillas/${id}`, { method: 'DELETE' }),
  agregarLinea: (planillaId, datos) => json(`/planillas/${planillaId}/lineas`, { method: 'POST', body: datos }),
  actualizarLinea: (id, datos) => json(`/lineas/${id}`, { method: 'PATCH', body: datos }),
  eliminarLinea: (id) => json(`/lineas/${id}`, { method: 'DELETE' }),

  cuadre: (jornadaId, filtros = {}) => {
    const p = new URLSearchParams();
    Object.entries(filtros).forEach(([k, v]) => { if (v !== undefined && v !== '' && v !== null) p.append(k, v); });
    return json(`/jornadas/${jornadaId}/cuadre?${p.toString()}`);
  },
  cuadreArticulos: (jornadaId, filtros = {}) => {
    const p = new URLSearchParams();
    Object.entries(filtros).forEach(([k, v]) => { if (v !== undefined && v !== '' && v !== null) p.append(k, v); });
    return json(`/jornadas/${jornadaId}/cuadre-articulos?${p.toString()}`);
  },
  crearReconteo: (jornadaId, datos) => json(`/jornadas/${jornadaId}/reconteos`, { method: 'POST', body: datos }),
  exportar: (jornadaId) => archivo(`/jornadas/${jornadaId}/exportar`, 'Cuadre.xlsx'),
  // Un .xlsx si hay una sola ruta; un .zip si hay varias
  exportarTraslados: (jornadaId) => archivo(`/jornadas/${jornadaId}/traslados/exportar`, 'Traslados_TNS.zip')
};

/** Guarda en el equipo un archivo que entregó el servidor. */
export function guardarArchivo({ blob, nombre }) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nombre;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Usuarios autorizados (quién entra a la app y con qué rol). Solo administradores.
const USUARIOS = { base: `${API_BASE}/usuarios-autorizados` };
export const usuariosApi = {
  listar: () => json('', USUARIOS),
  agregar: (email, rol) => json('', { ...USUARIOS, method: 'POST', body: { email, rol } }),
  cambiarRol: (email, rol) => json(`/${encodeURIComponent(email)}`, { ...USUARIOS, method: 'PATCH', body: { rol } }),
  quitar: (email) => json(`/${encodeURIComponent(email)}`, { ...USUARIOS, method: 'DELETE' })
};

/** Formato de cantidades: hasta 4 decimales, separador colombiano. */
export const formatoCantidad = (n) =>
  n === null || n === undefined ? '—' : Number(n).toLocaleString('es-CO', { maximumFractionDigits: 4 });

/** Pesos colombianos, sin decimales. */
export const formatoPesos = (n) =>
  n === null || n === undefined ? '—' : Number(n).toLocaleString('es-CO', {
    style: 'currency', currency: 'COP', minimumFractionDigits: 0, maximumFractionDigits: 0
  });
