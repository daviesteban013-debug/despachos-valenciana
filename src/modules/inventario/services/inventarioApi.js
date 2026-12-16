import { tokenVigente, cerrarSesionVencida } from '../../../utils/sesion';

// Descuento de stock usado por la Venta Mostrador al confirmar el sello de una factura.
// Si el servidor falla, se lanza el error: nunca se simula un descuento en el navegador.
const API_URL = import.meta.env.VITE_API_URL || '';

export async function ejecutarDescuentoTransaccional({ referenciaId }) {
  const token = tokenVigente();
  const res = await fetch(`${API_URL}/api/facturas/${referenciaId}/estado`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ nuevoEstado: 'entregada', usuario: 'Facturación' })
  });
  if (res.status === 401) cerrarSesionVencida();
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Error al descontar stock');
  return data;
}
