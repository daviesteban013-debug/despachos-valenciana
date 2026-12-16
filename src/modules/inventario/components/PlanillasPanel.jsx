import React, { useEffect, useState, useCallback } from 'react';
import { Plus, Loader2, ClipboardList, RotateCcw, ChevronRight, Lock, Trash2 } from 'lucide-react';
import { cuadreApi } from '../services/cuadreApi';
import EquipoEditor, { resumenEquipo } from './EquipoEditor';

const EQUIPO_VACIO = { digitadores: [], nombres: [] };

const articulos = (n, hecho) => `${n} artículo${n === 1 ? '' : 's'} ${hecho}${n === 1 ? '' : 's'}`;

/** Qué se va a borrar, con la planilla y los reconteos que salieron de ella. */
function textoBorrado(p, planillas) {
  const reconteos = planillas.filter(r => r.conteos?.includes(p.id));
  return [
    `Se borrará la planilla #${p.id} · ${p.bodega_codigo} ${p.bodega_nombre} (${p.ubicacion || 'sin ubicación'}) con ${articulos(p.total_lineas, 'contado')}.`,
    ...reconteos.map(r => `También se borrará el reconteo #${r.id}, que salió de ella, con ${articulos(r.total_lineas, 'recontado')}.`),
    'Esto no se puede deshacer.'
  ].join('\n\n');
}

/** Planillas de la jornada (vista del administrador). */
export default function PlanillasPanel({ jornada, bodegas, onAbrir, notificar }) {
  const [planillas, setPlanillas] = useState([]);
  const [cargando, setCargando] = useState(true);
  const [creando, setCreando] = useState(false);
  const [guardando, setGuardando] = useState(false);
  const [borrando, setBorrando] = useState(null);
  const [form, setForm] = useState({ bodega: jornada.bodegas[0] || '', ubicacion: '' });
  const [equipo, setEquipo] = useState(EQUIPO_VACIO);
  const abierta = jornada.estado === 'ABIERTA';
  const nombreBodega = (c) => bodegas.find(b => b.codigo === c)?.nombre || c;

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      setPlanillas(await cuadreApi.planillas(jornada.id));
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setCargando(false);
    }
  }, [jornada.id, notificar]);

  useEffect(() => { cargar(); }, [cargar]);

  const crear = async (e) => {
    e.preventDefault();
    if (equipo.digitadores.length === 0) { notificar('error', 'Asigna al menos un digitador.'); return; }
    setGuardando(true);
    try {
      const p = await cuadreApi.crearPlanilla(jornada.id, {
        bodega: form.bodega,
        ubicacion: form.ubicacion,
        digitadores: equipo.digitadores,
        equipo: equipo.nombres.filter(n => n.nombre.trim())
      });
      notificar('success', `Planilla #${p.id} creada y asignada a ${equipo.digitadores.join(', ')}.`);
      setCreando(false);
      setForm({ bodega: jornada.bodegas[0] || '', ubicacion: '' });
      setEquipo(EQUIPO_VACIO);
      await cargar();
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setGuardando(false);
    }
  };

  const borrar = async (id) => {
    setBorrando(id);
    try {
      // Se consulta de nuevo antes de confirmar: los digitadores pueden haber seguido contando
      const actuales = await cuadreApi.planillas(jornada.id);
      setPlanillas(actuales);
      const p = actuales.find(x => x.id === id);
      if (!p) { notificar('error', `La planilla #${id} ya no existe.`); return; }
      // El servidor también lo impide; aquí se avisa sin pedir una confirmación que no va a servir
      const compartido = actuales.find(r => r.conteos?.includes(id) && r.conteos.length > 1);
      if (compartido) {
        notificar('error', `No se puede borrar la planilla #${id}: el reconteo #${compartido.id} incluye artículos de esta planilla y de otras.`);
        return;
      }
      if (!window.confirm(textoBorrado(p, actuales))) return;
      const r = await cuadreApi.borrarPlanilla(id);
      const reconteos = r.reconteos.map(x => `, junto con el reconteo #${x.id}`).join('');
      notificar('success', `Planilla #${id} borrada (${articulos(r.lineas, 'contado')})${reconteos}.`);
      await cargar();
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setBorrando(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-black text-slate-900">Planillas de conteo</h2>
          <p className="text-xs text-slate-500">Crea una planilla por bodega y ubicación y asígnala a sus digitadores.</p>
        </div>
        {abierta && !creando && (
          <button onClick={() => setCreando(true)} className="h-10 px-3 rounded-xl bg-[#E11D24] hover:bg-red-700 text-white text-xs font-bold flex items-center gap-1.5 shrink-0">
            <Plus className="w-4 h-4" /> Nueva planilla
          </button>
        )}
      </div>

      {!abierta && (
        <div className="bg-slate-100 border border-slate-200 rounded-xl p-3 text-xs text-slate-600 flex items-center gap-2">
          <Lock className="w-4 h-4" /> La jornada está cerrada: solo se pueden consultar las planillas.
        </div>
      )}

      {creando && (
        <form onSubmit={crear} className="bg-white border border-slate-200 rounded-2xl p-4 space-y-3 shadow-sm">
          <div className="grid sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-bold text-slate-600 uppercase">Bodega</span>
              <select value={form.bodega} onChange={e => setForm(f => ({ ...f, bodega: e.target.value }))}
                className="mt-1 w-full h-10 px-3 rounded-xl border border-slate-300 text-sm bg-white">
                {jornada.bodegas.map(b => <option key={b} value={b}>{b} · {nombreBodega(b)}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-bold text-slate-600 uppercase">Ubicación</span>
              <input value={form.ubicacion} onChange={e => setForm(f => ({ ...f, ubicacion: e.target.value }))}
                placeholder="Ej: Pasillo 3, estantería alambres"
                className="mt-1 w-full h-10 px-3 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-[#E11D24]" />
            </label>
          </div>

          <EquipoEditor valor={equipo} onChange={setEquipo} notificar={notificar} />

          <div className="flex gap-2 justify-end">
            <button type="button" onClick={() => setCreando(false)} className="h-10 px-4 rounded-xl border border-slate-300 text-xs font-bold text-slate-700">Cancelar</button>
            <button disabled={guardando || !form.bodega} className="h-10 px-4 rounded-xl bg-[#E11D24] text-white text-xs font-bold disabled:opacity-50 flex items-center gap-1.5">
              {guardando && <Loader2 className="w-4 h-4 animate-spin" />} Crear planilla
            </button>
          </div>
        </form>
      )}

      {cargando ? (
        <div className="flex items-center justify-center py-10 text-slate-500 gap-2"><Loader2 className="w-5 h-5 animate-spin text-[#E11D24]" /> Cargando planillas...</div>
      ) : planillas.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-2xl p-8 text-center text-sm text-slate-500">
          No hay planillas en esta jornada todavía.
        </div>
      ) : (
        <ListaPlanillas planillas={planillas} onAbrir={onAbrir} onBorrar={abierta ? borrar : undefined} borrando={borrando} />
      )}
    </div>
  );
}

/**
 * Lista de planillas (la usan el admin y la vista del digitador). La papelera solo sale si llega
 * `onBorrar`, y solo en los conteos: un reconteo se borra junto con su conteo.
 */
export function ListaPlanillas({ planillas, onAbrir, onBorrar, borrando = null, mostrarJornada = false }) {
  return (
    <div className="grid grid-cols-1 gap-2">
      {planillas.map(p => (
        <div key={p.id}
          className="w-full min-w-0 overflow-hidden bg-white border border-slate-200 hover:border-slate-300 hover:shadow-sm rounded-2xl flex items-center transition-all">
          <button onClick={() => onAbrir(p.id)} className="flex-1 min-w-0 text-left p-3 flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${p.tipo === 'RECONTEO' ? 'bg-amber-50 text-amber-600' : 'bg-slate-100 text-slate-600'}`}>
              {p.tipo === 'RECONTEO' ? <RotateCcw className="w-5 h-5" /> : <ClipboardList className="w-5 h-5" />}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-black text-slate-900 text-sm">#{p.id} · {p.tipo === 'RECONTEO' ? 'Reconteo' : 'Conteo'}</span>
                <span className="px-1.5 py-0.5 rounded-md bg-slate-100 text-[11px] font-bold text-slate-700">{p.bodega_codigo} · {p.bodega_nombre}</span>
                {p.estado === 'CERRADA' && <span className="px-1.5 py-0.5 rounded-md bg-slate-200 text-[11px] font-bold text-slate-600">Cerrada</span>}
              </div>
              <p className="text-xs text-slate-500 truncate">
                {mostrarJornada && p.jornada_nombre ? `${p.jornada_nombre} · ` : ''}
                {p.ubicacion || 'Sin ubicación'} · {p.total_lineas} artículos
                {p.tipo === 'RECONTEO' && ` · ${p.total_items_reconteo} por recontar`}
              </p>
              <p className="text-[11px] text-slate-400 truncate">{resumenEquipo(p.equipo)}</p>
            </div>
            <ChevronRight className="w-5 h-5 text-slate-400 shrink-0" />
          </button>
          {onBorrar && p.tipo === 'CONTEO' && (
            <button onClick={() => onBorrar(p.id)} disabled={borrando !== null} title={`Borrar la planilla #${p.id}`} aria-label={`Borrar la planilla #${p.id}`}
              className="h-10 w-10 mr-2 flex items-center justify-center rounded-xl text-slate-400 hover:text-red-600 hover:bg-red-50 shrink-0 disabled:opacity-40">
              {borrando === p.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
