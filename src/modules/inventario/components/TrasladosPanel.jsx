import React, { useCallback, useEffect, useState } from 'react';
import { Loader2, RefreshCw, ArrowRight, ChevronDown, ChevronUp, Download, Info } from 'lucide-react';
import { cuadreApi, formatoCantidad, guardarArchivo } from '../services/cuadreApi';

/**
 * Artículos que sobran en una bodega y faltan en otra: probablemente están mal
 * ubicados. Se sugiere trasladar en el TNS desde donde falta hacia donde sobra,
 * y después volver a cargar las existencias para ver lo que falta de verdad.
 */
export default function TrasladosPanel({ jornada, bodegas, notificar }) {
  const [datos, setDatos] = useState(null);
  const [cargando, setCargando] = useState(true);
  const [abierto, setAbierto] = useState(null);
  const nombreBodega = (c) => bodegas.find(b => b.codigo === c)?.nombre || c;

  const cargar = useCallback(async () => {
    setCargando(true);
    try {
      setDatos(await cuadreApi.traslados(jornada.id));
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setCargando(false);
    }
  }, [jornada.id, notificar]);

  useEffect(() => { cargar(); }, [cargar]);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-lg font-black text-slate-900">Traslados entre bodegas</h2>
          <p className="text-xs text-slate-500">Artículos que sobran en una bodega y faltan en otra. Verifícalos antes de trasladar en el TNS.</p>
        </div>
        <button onClick={cargar} className="h-10 w-10 flex items-center justify-center rounded-xl border border-slate-300 bg-white hover:bg-slate-50 shrink-0" title="Actualizar">
          <RefreshCw className={`w-4 h-4 ${cargando ? 'animate-spin' : ''}`} />
        </button>
      </div>

      <div className="bg-sky-50 border border-sky-200 rounded-xl p-3 text-xs text-sky-900 flex gap-2">
        <Info className="w-4 h-4 shrink-0 mt-0.5" />
        <span>
          Después de hacer los traslados en el TNS, ve a <strong>Jornadas</strong> y carga de nuevo las existencias
          (nota "Después de traslados"). El cuadre usará esa última carga y mostrará lo que falta de verdad.
        </span>
      </div>

      {cargando && !datos ? (
        <div className="flex items-center justify-center py-16 text-slate-500 gap-2"><Loader2 className="w-5 h-5 animate-spin text-[#E11D24]" /> Calculando traslados...</div>
      ) : datos && (
        <>
          <div className="grid grid-cols-3 gap-2">
            <Indicador titulo="Artículos" valor={datos.resumen.articulos} />
            <Indicador titulo="Traslados" valor={datos.resumen.traslados} />
            <Indicador titulo="Unidades a mover" valor={formatoCantidad(datos.resumen.unidades)} />
          </div>

          {datos.resumen.rutas > 0 && <DescargaTns jornada={jornada} resumen={datos.resumen} notificar={notificar} />}

          {datos.traslados.length === 0 ? (
            <div className="bg-white border border-dashed border-slate-300 rounded-2xl p-8 text-center text-sm text-slate-500">
              No hay artículos que sobren en una bodega y falten en otra.
            </div>
          ) : (
            <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm">
              <div className="px-4 py-2.5 border-b border-slate-100 text-sm font-black text-slate-900">Traslados sugeridos</div>
              <ul className="divide-y divide-slate-100">
                {datos.articulos.map(a => {
                  const propios = datos.traslados.filter(t => t.articulo_codigo === a.articulo_codigo);
                  const expandido = abierto === a.articulo_codigo;
                  return (
                    <li key={a.articulo_codigo}>
                      <button onClick={() => setAbierto(expandido ? null : a.articulo_codigo)} className="w-full text-left px-4 py-3 hover:bg-slate-50">
                        <div className="flex items-start gap-2">
                          <div className="flex-1 min-w-0">
                            <div className="font-mono font-bold text-slate-900 text-sm">{a.articulo_codigo}</div>
                            <div className="text-xs text-slate-500 truncate">{a.descripcion}</div>
                            <div className="mt-1.5 flex flex-wrap gap-1.5">
                              {propios.map((t, i) => (
                                <span key={i} className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-50 border border-amber-200 text-[11px] font-bold text-amber-900">
                                  {t.desde_bodega} <ArrowRight className="w-3 h-3" /> {t.hacia_bodega}
                                  <span className="ml-1 tabular-nums">{formatoCantidad(t.cantidad)} {t.unidad}</span>
                                </span>
                              ))}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="text-[11px] text-slate-500">Diferencia neta</div>
                            <div className={`text-sm font-black tabular-nums ${a.neto > 0 ? 'text-sky-700' : a.neto < 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                              {a.neto > 0 ? '+' : ''}{formatoCantidad(a.neto)}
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
                                <th className="py-1 text-right">Contado</th>
                                <th className="py-1 text-right">Diferencia</th>
                              </tr>
                            </thead>
                            <tbody>
                              {a.bodegas.map(b => (
                                <tr key={b.bodega_codigo} className="border-t border-slate-100">
                                  <td className="py-1.5 font-bold text-slate-700">{b.bodega_codigo} · {nombreBodega(b.bodega_codigo)}</td>
                                  <td className="py-1.5 text-right tabular-nums">{formatoCantidad(b.sistema)}</td>
                                  <td className="py-1.5 text-right tabular-nums">{formatoCantidad(b.final)}</td>
                                  <td className={`py-1.5 text-right tabular-nums font-black ${b.diferencia > 0 ? 'text-sky-700' : 'text-red-700'}`}>
                                    {b.diferencia > 0 ? '+' : ''}{formatoCantidad(b.diferencia)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Archivos para «Importar artículos desde Excel» del TNS: uno por ruta (bodega que entrega → bodega que recibe). */
function DescargaTns({ jornada, resumen, notificar }) {
  const [descargando, setDescargando] = useState(false);
  const { rutas, traslados, sin_costo: sinCosto } = resumen;

  const descargar = async () => {
    setDescargando(true);
    try {
      guardarArchivo(await cuadreApi.exportarTraslados(jornada.id));
    } catch (err) {
      notificar('error', err.message);
    } finally {
      setDescargando(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-3 shadow-sm flex flex-col sm:flex-row sm:items-center gap-3">
      <div className="flex-1 min-w-0 space-y-1 text-xs text-slate-600">
        <p>
          {rutas === 1
            ? 'Todos van por la misma ruta: se descarga un solo archivo, para un documento de traslado en el TNS.'
            : `Se descarga un ZIP con ${rutas} archivos, uno por ruta. Cada uno es un documento de traslado distinto en el TNS. El Resumen.xlsx es solo para revisar.`}
        </p>
        {sinCosto > 0 && (
          <p className="text-amber-700">
            {sinCosto.toLocaleString('es-CO')} de {traslados.toLocaleString('es-CO')} traslado{traslados === 1 ? '' : 's'} {sinCosto === 1 ? 'no tiene costo y va' : 'no tienen costo y van'} con
            valor unitario 0. Para corregirlo, carga en Jornadas el archivo de artículos con la columna Costo.
          </p>
        )}
      </div>
      <button onClick={descargar} disabled={descargando} className="h-10 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 shrink-0 disabled:opacity-50">
        {descargando ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Descargar para el TNS
      </button>
    </div>
  );
}

function Indicador({ titulo, valor }) {
  return (
    <div className="rounded-2xl p-3 border bg-white border-slate-200">
      <div className="text-[11px] font-semibold text-slate-500">{titulo}</div>
      <div className="text-xl font-black tabular-nums text-slate-900">{valor}</div>
    </div>
  );
}
