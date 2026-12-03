import React, { useEffect, useState } from 'react';
import { Trash2, Loader2 } from 'lucide-react';
import { usuariosApi } from '../services/cuadreApi';

const ROLES_INFORMATIVOS = ['Contador', 'Auditor'];

// Lista de cuentas que pueden ser digitadores: usuarios de la app + correos de Render
let cacheCuentas = null;
async function cargarCuentas() {
  if (cacheCuentas) return cacheCuentas;
  const datos = await usuariosApi.listar();
  const correos = new Set([
    ...(datos.usuarios || []).map(u => u.email),
    ...(datos.entorno?.correos || []),
    ...(datos.entorno?.admins || [])
  ]);
  cacheCuentas = [...correos].sort();
  return cacheCuentas;
}

/** Separa el equipo guardado en digitadores (correos) y nombres informativos. */
export function separarEquipo(equipo = []) {
  return {
    digitadores: equipo.filter(m => m.rol === 'Digitador' && m.email).map(m => m.email),
    nombres: equipo.filter(m => ROLES_INFORMATIVOS.includes(m.rol)).map(m => ({ nombre: m.nombre, rol: m.rol }))
  };
}

/**
 * Editor del equipo de una planilla.
 * - Digitadores: cuentas Google autorizadas que registran en la app (uno o varios).
 * - Contador / auditor: solo nombres informativos.
 * valor = { digitadores: string[], nombres: {nombre, rol}[] }
 */
export default function EquipoEditor({ valor, onChange, soloDigitadores = false, notificar }) {
  const [cuentas, setCuentas] = useState(cacheCuentas || []);
  const [cargando, setCargando] = useState(!cacheCuentas);

  useEffect(() => {
    if (cacheCuentas) return;
    cargarCuentas()
      .then(setCuentas)
      .catch(err => notificar?.('error', err.message))
      .finally(() => setCargando(false));
  }, [notificar]);

  const alternar = (email) => onChange({
    ...valor,
    digitadores: valor.digitadores.includes(email)
      ? valor.digitadores.filter(e => e !== email)
      : [...valor.digitadores, email]
  });
  const cambiarNombre = (i, campo, v) => onChange({
    ...valor, nombres: valor.nombres.map((n, idx) => (idx === i ? { ...n, [campo]: v } : n))
  });

  return (
    <div className="space-y-3">
      <div>
        <span className="text-xs font-bold text-slate-600 uppercase">Digitadores</span>
        <p className="text-[11px] text-slate-500 mb-1">Cuentas que registran en la app. Solo ellos verán esta planilla.</p>
        {cargando ? (
          <div className="text-xs text-slate-500 flex items-center gap-1.5"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Cargando usuarios...</div>
        ) : cuentas.length === 0 ? (
          <p className="text-xs text-amber-700">No hay usuarios autorizados. Agrégalos en la pestaña Usuarios.</p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {cuentas.map(email => (
              <button type="button" key={email} onClick={() => alternar(email)}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors max-w-full truncate ${
                  valor.digitadores.includes(email) ? 'bg-slate-900 text-white border-slate-900' : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                }`}>
                {email}
              </button>
            ))}
          </div>
        )}
      </div>

      {!soloDigitadores && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-slate-600 uppercase">Contador / Auditor <span className="normal-case font-semibold text-slate-400">(informativo)</span></span>
            <button type="button" onClick={() => onChange({ ...valor, nombres: [...valor.nombres, { nombre: '', rol: 'Contador' }] })}
              className="text-xs font-bold text-[#E11D24] hover:underline">+ Agregar nombre</button>
          </div>
          {valor.nombres.map((n, i) => (
            <div key={i} className="flex gap-2">
              <input value={n.nombre} onChange={e => cambiarNombre(i, 'nombre', e.target.value)} placeholder="Nombre"
                className="flex-1 min-w-0 h-9 px-3 rounded-lg border border-slate-300 text-sm" />
              <select value={n.rol} onChange={e => cambiarNombre(i, 'rol', e.target.value)}
                className="h-9 px-2 rounded-lg border border-slate-300 text-sm bg-white">
                {ROLES_INFORMATIVOS.map(r => <option key={r}>{r}</option>)}
              </select>
              <button type="button" onClick={() => onChange({ ...valor, nombres: valor.nombres.filter((_, idx) => idx !== i) })}
                className="h-9 w-9 flex items-center justify-center rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 shrink-0">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Texto corto del equipo para listas. */
export function resumenEquipo(equipo = []) {
  const { digitadores, nombres } = separarEquipo(equipo);
  const partes = [];
  if (digitadores.length) partes.push(`Digitador: ${digitadores.join(', ')}`);
  if (nombres.length) partes.push(nombres.map(n => `${n.nombre} (${n.rol})`).join(', '));
  const otros = equipo.filter(m => m.rol !== 'Digitador' && !ROLES_INFORMATIVOS.includes(m.rol));
  if (otros.length) partes.push(otros.map(m => `${m.nombre} (${m.rol})`).join(', '));
  return partes.join(' · ') || 'Sin equipo asignado';
}
