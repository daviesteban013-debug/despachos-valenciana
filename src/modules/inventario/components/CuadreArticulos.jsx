import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, Search, RefreshCw, ChevronDown, ChevronUp, Download } from 'lucide-react';
import { cuadreApi, formatoCantidad, formatoPesos } from '../services/cuadreApi';
import AvisoSinCosto from './AvisoSinCosto';

const FILTROS = [
  { id: 'diferencias', etiqueta: 'Con diferencia neta' },
  { id: 'faltantes', etiqueta: 'Faltante neto' },
  { id: 'sobrantes', etiqueta: 'Sobrante neto' },
  { id: 'compensados', etiqueta: 'Compensados' },
  { id: 'cuadran', etiqueta: 'Cuadran' },
  { id: 'incompletos', etiqueta: 'Incompletos' },
  { id: 'sin_contar', etiqueta: 'Sin contar' },
  { id: 'despachos', etiqueta: 'En despachos' },
  { id: 'todos', etiqueta: 'Todos' }
];

const ESTADOS = {
  CUADRA: { texto: 'Cuadra', clase: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  SOBRANTE: { texto: 'Sobrante', clase: 'bg-sky-50 text-sky-700 border-sky-200' },
  FALTANTE: { texto: 'Faltante', clase: 'bg-red-50 text-red-700 border-red-200' },
  INCOMPLETO: { texto: 'Incompleto', clase: 'bg-amber-50 text-amber-800 border-amber-200' },
  SIN_CONTAR: { texto: 'Sin contar', clase: 'bg-slate-100 text-slate-600 border-slate-200' },
  VENDIDO_EN_BODEGA: { texto: 'Solo en despachos', clase: 'bg-violet-50 text-violet-700 border-violet-200' }
};
const ESTADO_BODEGA = {
  CUADRA: 'text-emerald-700', SOBRANTE: 'text-sky-700', FALTANTE: 'text-red-700',
  PENDIENTE_RECONTEO: 'text-amber-700', SIN_CONTAR: 'text-slate-400', VENDIDO_EN_BODEGA: 'text-violet-700'
};

const TAM_PAGINA = 200;
const signo = (n) => (n > 0 ? '+' : '');

/**
 * Cuadre consolidado por artículo: suma todas las bodegas donde está el producto
 * para ver cuánto falta o sobra de verdad, con el detalle de cada bodega.
 */
export default function CuadreArticulos({ jornada, bodegas, notificar }) {
  const [filtro, setFiltro] = useState('diferencias');
  const [soloVarias, setSoloVarias] = useState(true);
  const [q, setQ] = useState('');
  const [busqueda, setBusqueda] = useState('');
  const [datos, setDatos] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [abierto, setAbierto] = useState(null);
  const [exportando, setExportando] = useState(false);
  const nombreBodega = (c) => bodegas.find(b => b.codigo === c)?.nombre || c;

  useEffect(() => {
    const t = setTimeout(() => setBusqueda(q), 300);
    return () => clearTimeout(t);
  }, [q]);

  const cargar = useCallback(async (desde = 0) => {
    setCargando(true);
    try {
      const r = await cuadreApi.cuadreArticulos(jornada.id, {
        filtro, q: busqueda, solo_varias: soloVarias ? '1' : '', desde, limite: TAM_PAGINA
      });
      setDatos(prev => (desde > 0 && prev ? { ...r, articulos: [...prev.articulos, ...r.articulos] } : r));
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setCargando(false);
    }
  }, [jornada.id, filtro, busqueda, soloVarias, notificar]);

  useEffect(() => { cargar(0); }, [cargar]);

  const exportar = async () => {
    setExportando(true);
    try {
      const { blob, nombre } = await cuadreApi.exportar(jornada.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = nombre;
      document.body.appendChild(a); a.click(); a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setExportando(false);
    }
  };

  const r = datos?.resumen;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <p className="text-xs text-slate-500 max-w-2xl">
          Cada artículo con <strong>todas sus bodegas sumadas</strong>. La diferencia neta es lo que falta o sobra de verdad
          (lo que sobra en una bodega compensa lo que falta en otra). <strong>Incompleto</strong>: alguna bodega con existencia aún no se ha contado.
          {r?.unidades_en_despachos > 0 && <> <strong>En despachos</strong> ({formatoCantidad(r.unidades_en_despachos)} unidades): ya está vendido y no suma ni resta.</>}
        </p>
        <div className="flex gap-2">
          <button onClick={() => cargar(0)} className="h-10 w-10 flex items-center justify-center rounded-xl border border-slate-300 bg-white hover:bg-slate-50" title="Actualizar">
            <RefreshCw className={`w-4 h-4 ${cargando ? 'animate-spin' : ''}`} />
          </button>
          <button onClick={exportar} disabled={exportando} className="h-10 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center gap-1.5 disabled:opacity-50">
            {exportando ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Excel
          </button>
        </div>
      </div>

      {r && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          <Indicador titulo="Faltante neto total" valor={formatoCantidad(r.faltante_neto_total)} color="text-red-700" destacado />
          <Indicador titulo="Sobrante neto total" valor={formatoCantidad(r.sobrante_neto_total)} color="text-sky-700" />
          <Indicador titulo="Faltante neto en pesos" valor={formatoPesos(r.valor_faltante)} color="text-red-700" />
          <Indicador titulo="Sobrante neto en pesos" valor={formatoPesos(r.valor_sobrante)} color="text-sky-700" />
          <Indicador titulo="Artículos con faltante" valor={r.con_faltante.toLocaleString('es-CO')} color="text-red-700" />
          <Indicador titulo="En varias bodegas" valor={r.en_varias_bodegas.toLocaleString('es-CO')} />
          <Indicador titulo="Compensados entre bodegas" valor={r.compensados.toLocaleString('es-CO')} color="text-amber-700" />
          <Indicador titulo="Exactitud por artículo" valor={r.exactitud_pct === null ? '—' : `${r.exactitud_pct}%`} />
        </div>
      )}
      {r && <AvisoSinCosto cantidad={r.diferencias_sin_costo} />}

      <div className="flex flex-col sm:flex-row gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="Buscar código o descripción..."
            className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-[#E11D24]" />
        </div>
        <label className="h-10 px-3 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 flex items-center gap-2 cursor-pointer shrink-0">
          <input type="checkbox" checked={soloVarias} onChange={e => setSoloVarias(e.target.checked)} />
          Solo los que están en varias bodegas
        </label>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {FILTROS.map(f => (
          <button key={f.id} onClick={() => setFiltro(f.id)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${filtro === f.id ? 'bg-[#E11D24] text-white' : 'bg-white border border-slate-200 text-slate-700 hover:bg-slate-50'}`}>
            {f.etiqueta}
          </button>
        ))}
      </div>

      <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
        <div className="px-4 py-2.5 border-b border-slate-100 text-sm font-black text-slate-900">
          {datos ? `${datos.total_filas.toLocaleString('es-CO')} artículo(s)` : 'Cargando...'}
          <span className="ml-2 text-xs font-semibold text-slate-500">ordenados por la diferencia neta más grande</span>
        </div>
        {datos && datos.articulos.length === 0 && !cargando ? (
          <p className="p-6 text-center text-sm text-slate-500">No hay artículos con este filtro.</p>
        ) : (
          <ul className="divide-y divide-slate-100">
            {(datos?.articulos || []).map(a => {
              const est = ESTADOS[a.estado];
              const expandido = abierto === a.articulo_codigo;
              return (
                <li key={a.articulo_codigo}>
                  <button onClick={() => setAbierto(expandido ? null : a.articulo_codigo)} className="w-full text-left px-4 py-3 hover:bg-slate-50">
                    <div className="flex items-start gap-3">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-bold text-slate-900 text-sm">{a.articulo_codigo}</span>
                          <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold border ${est.clase}`}>{est.texto}</span>
                          {a.compensado && <span className="px-2 py-0.5 rounded-md text-[11px] font-bold border bg-amber-50 text-amber-800 border-amber-200">Compensado</span>}
                          <span className="text-[11px] font-semibold text-slate-500">{a.num_bodegas} bodega{a.num_bodegas > 1 ? 's' : ''}</span>
                          {a.en_despachos > 0 && <span className="text-[11px] font-bold text-violet-700">{formatoCantidad(a.en_despachos)} en despachos</span>}
                        </div>
                        <div className="text-xs text-slate-500 truncate">{a.descripcion}</div>
                        {a.bodegas_sin_contar.length > 0 && (
                          <div className="text-[11px] text-amber-700 mt-0.5">Falta contar en: {a.bodegas_sin_contar.join(', ')}</div>
                        )}
                      </div>
                      <div className="grid grid-cols-3 gap-3 text-right shrink-0 text-xs">
                        <div><div className="text-[10px] text-slate-500">Sistema</div><div className="font-bold tabular-nums">{formatoCantidad(a.sistema_total)}</div></div>
                        <div><div className="text-[10px] text-slate-500">Contado</div><div className="font-bold tabular-nums">{formatoCantidad(a.contado_total)}</div></div>
                        <div>
                          <div className="text-[10px] text-slate-500">Neto</div>
                          <div className={`font-black tabular-nums ${a.diferencia_neta > 0 ? 'text-sky-700' : a.diferencia_neta < 0 ? 'text-red-700' : 'text-slate-700'}`}>
                            {a.diferencia_neta === null ? '—' : `${signo(a.diferencia_neta)}${formatoCantidad(a.diferencia_neta)}`}
                          </div>
                          {Boolean(a.diferencia_neta) && (
                            <div className={`text-[11px] tabular-nums whitespace-nowrap ${a.costo ? 'text-slate-500' : 'text-amber-700'}`}
                              title={a.costo ? `Costo unitario: ${formatoPesos(a.costo)}` : undefined}>
                              {a.costo ? formatoPesos(a.valor_diferencia_neta) : 'Sin costo'}
                            </div>
                          )}
                        </div>
                      </div>
                      {expandido ? <ChevronUp className="w-4 h-4 text-slate-400 shrink-0 mt-1" /> : <ChevronDown className="w-4 h-4 text-slate-400 shrink-0 mt-1" />}
                    </div>
                  </button>
                  {expandido && (
                    <div className="px-4 pb-3 overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="text-[11px] uppercase text-slate-500">
                          <tr>
                            <th className="py-1 text-left">Bodega</th>
                            <th className="py-1 text-right">Sistema</th>
                            <th className="py-1 text-right">Conteo</th>
                            <th className="py-1 text-right">Reconteo</th>
                            <th className="py-1 text-right">Diferencia</th>
                          </tr>
                        </thead>
                        <tbody>
                          {a.bodegas.map(b => (
                            <tr key={b.bodega_codigo} className="border-t border-slate-100">
                              <td className="py-1.5 font-bold text-slate-700">{b.bodega_codigo} · {nombreBodega(b.bodega_codigo)}</td>
                              <td className="py-1.5 text-right tabular-nums">{b.tipo_bodega === 'DESPACHOS' ? '—' : formatoCantidad(b.sistema)}</td>
                              <td className="py-1.5 text-right tabular-nums">{formatoCantidad(b.conteo)}</td>
                              <td className="py-1.5 text-right tabular-nums">{formatoCantidad(b.reconteo)}</td>
                              <td className={`py-1.5 text-right tabular-nums font-black ${ESTADO_BODEGA[b.estado] || ''}`}>
                                {b.tipo_bodega === 'DESPACHOS' ? 'no entra'
                                  : b.diferencia === null ? 'sin contar' : `${signo(b.diferencia)}${formatoCantidad(b.diferencia)}`}
                              </td>
                            </tr>
                          ))}
                          <tr className="border-t-2 border-slate-200 font-black">
                            <td className="py-1.5">Total</td>
                            <td className="py-1.5 text-right tabular-nums">{formatoCantidad(a.sistema_total)}</td>
                            <td className="py-1.5 text-right tabular-nums" colSpan={2}>{formatoCantidad(a.contado_total)}</td>
                            <td className="py-1.5 text-right tabular-nums">{a.diferencia_neta === null ? '—' : `${signo(a.diferencia_neta)}${formatoCantidad(a.diferencia_neta)}`} {a.unidad}</td>
                          </tr>
                        </tbody>
                      </table>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {datos && datos.articulos.length < datos.total_filas && (
          <div className="p-3 border-t border-slate-100 text-center">
            <button onClick={() => cargar(datos.articulos.length)} disabled={cargando} className="h-9 px-4 rounded-xl border border-slate-300 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">
              {cargando ? 'Cargando...' : `Ver más (${datos.articulos.length} de ${datos.total_filas.toLocaleString('es-CO')})`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function Indicador({ titulo, valor, color = 'text-slate-900', destacado = false }) {
  return (
    <div className={`rounded-2xl p-3 border ${destacado ? 'bg-slate-900 border-slate-900' : 'bg-white border-slate-200'}`}>
      <div className={`text-[11px] font-semibold ${destacado ? 'text-slate-300' : 'text-slate-500'}`}>{titulo}</div>
      <div className={`text-xl font-black tabular-nums ${destacado ? 'text-white' : color}`}>{valor}</div>
    </div>
  );
}
