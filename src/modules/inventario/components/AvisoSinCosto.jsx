import React from 'react';

/** Los artículos sin costo no suman en los totales en pesos: se avisa para no leerlos como completos. */
export default function AvisoSinCosto({ cantidad }) {
  if (!cantidad) return null;
  const una = cantidad === 1;
  return (
    <p className="text-xs text-amber-700">
      {una ? '1 diferencia no tiene' : `${cantidad.toLocaleString('es-CO')} diferencias no tienen`} costo cargado
      y no {una ? 'suma' : 'suman'} en los totales en pesos. Carga el archivo de artículos con la columna Costo.
    </p>
  );
}
