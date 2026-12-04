"use client";

import { useMemo, useState, type ReactNode } from "react";
import { axisScale, formatCompactCOP, formatCOP, type Sale } from "../lib/data-model";
import { agruparVentasPorMes, type MesStat } from "../lib/analitica-ventas";
import DesgloseMetodos from "./DesgloseMetodos";

/**
 * Gráfico INTERACTIVO de ingresos mensuales.
 *
 * Todo sale de las ventas que el dashboard ya tiene cargadas (`Sale[]`): no
 * consulta nada, no necesita tablas ni RPC nuevas. Agrega en el cliente con
 * `agruparVentasPorMes`, que aplica el mismo criterio de ingreso NETO que las
 * tarjetas de arriba (una venta reembolsada no suma; una con devolución
 * parcial suma lo que quedó).
 *
 * Qué aporta la interacción:
 *  · Pasar el cursor —o tabular con el teclado— por un mes muestra su valor
 *    EXACTO, cuántas ventas lo componen y el ticket promedio.
 *  · Hacer clic FIJA el mes: el panel inferior conserva su detalle (incluido el
 *    desglose por método de pago) aunque el cursor se vaya. Otro clic lo suelta.
 *  · Nada queda escondido detrás del cursor: el mejor mes se anuncia en el pie
 *    y la tabla desplegable lista los valores de todos los meses, para leerlos
 *    (o copiarlos) sin depender del hover.
 */

/** Nombre largo del mes para los encabezados del detalle (0 = Ene). */
const MESES_LARGOS = [
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
];

type Props = {
  /** Ventas vivas del tenant (las mismas del historial de Transacciones). */
  sales: Sale[];
  titulo?: string;
  /** `sobria` = tarjeta del dashboard · `destacada` = sección de /ventas. */
  variante?: "sobria" | "destacada";
  /** Chip opcional a la derecha del encabezado. */
  insignia?: ReactNode;
};

export default function MonthlyRevenueChart({
  sales,
  titulo = "Tendencia de ingresos mensuales",
  variante = "sobria",
  insignia,
}: Props) {
  const meses = useMemo(() => agruparVentasPorMes(sales), [sales]);
  const total = useMemo(() => meses.reduce((s, m) => s + m.total, 0), [meses]);

  // Dos estados a propósito: el cursor/foco PREVISUALIZA y el clic FIJA. Así el
  // detalle de un mes se puede leer con calma (y seleccionar con el ratón) sin
  // que desaparezca al apartar el cursor del gráfico.
  const [enfocado, setEnfocado] = useState<number | null>(null);
  const [fijado, setFijado] = useState<number | null>(null);
  const indiceVisible = enfocado ?? fijado;
  const detalle = meses.find((m) => m.indice === indiceVisible) ?? null;

  // Mes récord: el dato que casi siempre se busca, visible sin interactuar.
  const mejor = useMemo(
    () => meses.reduce<MesStat | null>((a, m) => (!a || m.total > a.total ? m : a), null),
    [meses],
  );

  // Escala del eje calculada dinámicamente a partir de los datos vivos.
  const { top: MAX, ticks: TICKS } = axisScale(Math.max(0, ...meses.map((m) => m.total)), 4);

  const destacada = variante === "destacada";
  // Sin `overflow-hidden` en la tarjeta a propósito: en una pantalla angosta
  // las doce columnas quedan muy juntas y el globo de un mes de los extremos se
  // saldría del borde; recortarlo lo dejaría ilegible justo donde más se
  // consulta. El resplandor decorativo se recorta por su cuenta, abajo.
  const marco = destacada
    ? "relative rounded-xl border border-violet-500/15 bg-zinc-900/50 p-6"
    : "relative h-full rounded-xl border border-zinc-800 bg-zinc-900/50 p-6";
  const separacion = destacada ? "gap-1.5 sm:gap-3" : "gap-2 sm:gap-4";

  return (
    <div className={marco}>
      {destacada && (
        <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-xl">
          <div className="absolute -right-16 -top-16 h-56 w-56 rounded-full bg-violet-600/10 blur-3xl" />
        </div>
      )}

      <div className="relative mb-6 flex items-start justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium text-zinc-400">{titulo}</h3>
          <p className="mt-1 text-2xl font-semibold tracking-tight text-zinc-50">{formatCOP(total)}</p>
        </div>
        {insignia}
      </div>

      {meses.length === 0 ? (
        <p className="relative py-10 text-center text-sm text-zinc-500">
          Todavía no hay ventas con una fecha reconocible para graficar.
        </p>
      ) : (
        <>
          <div className="relative flex gap-3">
            {/* Eje Y */}
            <div
              className="flex h-64 flex-col justify-between py-0 text-right text-[10px] tabular-nums text-zinc-600"
              aria-hidden
            >
              {TICKS.map((t) => (
                <span key={t}>{formatCompactCOP(t)}</span>
              ))}
            </div>

            {/* Área de trazado */}
            <div className="min-w-0 flex-1">
              <div className="relative h-64">
                {/* Cuadrícula recesiva */}
                <div className="absolute inset-0 flex flex-col justify-between" aria-hidden>
                  {TICKS.map((t) => (
                    <div key={t} className="h-px w-full bg-zinc-800" />
                  ))}
                </div>

                {/* Columnas. El botón ocupa TODA la altura: el objetivo del
                    cursor es la columna entera, no solo la barra pintada (un
                    mes flojo también se consulta sin apuntar a dos píxeles). */}
                <div className={`relative flex h-full items-end justify-between ${separacion}`}>
                  {meses.map((m, i) => {
                    const pct = MAX > 0 ? (m.total / MAX) * 100 : 0;
                    // Piso visual: un mes con ventas siempre deja ver su barra.
                    const alto = m.total > 0 ? Math.max(pct, 1.5) : 0;
                    const activo = indiceVisible === m.indice;
                    const atenuado = indiceVisible !== null && !activo;
                    // En los extremos el globo se saldría de la tarjeta: ahí se
                    // alinea contra el borde en vez de centrarse en la barra.
                    const anclaje =
                      i === 0
                        ? "left-0"
                        : i === meses.length - 1
                          ? "right-0"
                          : "left-1/2 -translate-x-1/2";

                    return (
                      <button
                        key={m.indice}
                        type="button"
                        onMouseEnter={() => setEnfocado(m.indice)}
                        onMouseLeave={() => setEnfocado(null)}
                        onFocus={() => setEnfocado(m.indice)}
                        onBlur={() => setEnfocado(null)}
                        onClick={() => setFijado((prev) => (prev === m.indice ? null : m.indice))}
                        aria-pressed={fijado === m.indice}
                        aria-label={`${MESES_LARGOS[m.indice]}: ${formatCOP(m.total)} en ${m.numVentas} ${
                          m.numVentas === 1 ? "venta" : "ventas"
                        }. Clic para fijar el detalle.`}
                        className="group relative flex h-full flex-1 cursor-pointer items-end justify-center rounded-t outline-none focus-visible:ring-2 focus-visible:ring-violet-400/70"
                      >
                        <span
                          className={`relative block w-full ${destacada ? "max-w-[34px]" : "max-w-[32px]"} rounded-t transition-all duration-150 ${
                            destacada
                              ? "bg-gradient-to-t from-violet-600 to-fuchsia-500 shadow-[0_0_18px_-4px_rgba(139,92,246,0.7)]"
                              : "bg-violet-500"
                          } ${activo ? "brightness-125" : ""} ${atenuado ? "opacity-45" : ""}`}
                          style={{ height: `${alto}%` }}
                        >
                          {/* Globo con la cifra EXACTA del mes. Se monta solo
                              para el mes señalado (cursor o foco de teclado). */}
                          {activo && (
                            <span
                              role="tooltip"
                              className={`pointer-events-none absolute bottom-full z-20 mb-2 block w-max rounded-lg border border-zinc-700 bg-zinc-800 px-3 py-2 text-left shadow-xl ${anclaje}`}
                            >
                              <span className="block text-sm font-semibold tabular-nums text-zinc-50">
                                {formatCOP(m.total)}
                              </span>
                              <span className="mt-0.5 block text-[11px] text-zinc-400">
                                {MESES_LARGOS[m.indice]} · {m.numVentas}{" "}
                                {m.numVentas === 1 ? "venta" : "ventas"}
                              </span>
                              <span className="block text-[11px] text-zinc-500">
                                Ticket promedio {formatCOP(m.ticketPromedio)}
                              </span>
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Etiquetas del eje X */}
              <div className={`mt-2 flex justify-between ${separacion}`}>
                {meses.map((m) => (
                  <span
                    key={m.indice}
                    className={`flex-1 text-center text-xs transition-colors ${
                      indiceVisible === m.indice ? "font-semibold text-violet-300" : "text-zinc-500"
                    }`}
                  >
                    {m.mes}
                  </span>
                ))}
              </div>
            </div>
          </div>

          {/* Panel de detalle: previsualiza con el cursor, se queda con el clic. */}
          <div className="relative mt-5 rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
            {detalle ? (
              <>
                <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                  <div>
                    <p className="text-xs uppercase tracking-wide text-zinc-500">
                      {MESES_LARGOS[detalle.indice]}
                    </p>
                    <p className="mt-0.5 text-xl font-semibold tracking-tight text-zinc-50">
                      {formatCOP(detalle.total)}
                    </p>
                  </div>
                  <dl className="flex flex-wrap gap-x-6 gap-y-1 text-right">
                    <div>
                      <dt className="text-[11px] text-zinc-500">Ventas</dt>
                      <dd className="text-sm font-medium tabular-nums text-zinc-200">
                        {detalle.numVentas.toLocaleString("es-CO")}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Ticket promedio</dt>
                      <dd className="text-sm font-medium tabular-nums text-zinc-200">
                        {formatCOP(detalle.ticketPromedio)}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-[11px] text-zinc-500">Días con ventas</dt>
                      <dd className="text-sm font-medium tabular-nums text-zinc-200">
                        {/* 0 con ventas en el mes = fechas importadas sin día
                            reconocible: mejor un guion que un cero falso. */}
                        {detalle.diasConVentas || "—"}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="mt-4">
                  <p className="mb-2.5 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
                    Por método de pago
                  </p>
                  <DesgloseMetodos metodos={detalle.porMetodo} total={detalle.total} compacto />
                </div>

                <p className="mt-3 text-[11px] text-zinc-600">
                  {fijado === detalle.indice
                    ? "Mes fijado · vuelve a hacer clic en la barra para soltarlo."
                    : "Haz clic en la barra para fijar este mes."}
                </p>
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-zinc-500">
                  Pasa el cursor por un mes (o tabula con el teclado) para ver su cifra exacta; haz
                  clic para fijar el detalle.
                </p>
                {mejor && (
                  <p className="text-xs text-zinc-400">
                    Mejor mes:{" "}
                    <span className="font-semibold text-zinc-200">{MESES_LARGOS[mejor.indice]}</span>{" "}
                    <span className="tabular-nums">{formatCOP(mejor.total)}</span>
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Lectura sin hover: la misma información, en tabla. */}
          <details className="relative mt-3 text-xs">
            <summary className="cursor-pointer select-none text-zinc-500 transition-colors hover:text-zinc-300">
              Ver los meses en tabla
            </summary>
            <div className="mt-2 overflow-x-auto">
              <table className="w-full min-w-[420px] text-left">
                <thead>
                  <tr className="border-b border-zinc-800 text-[11px] uppercase tracking-wide text-zinc-500">
                    <th className="py-2 pr-3 font-medium">Mes</th>
                    <th className="py-2 pr-3 text-right font-medium">Ingresos</th>
                    <th className="py-2 pr-3 text-right font-medium">Ventas</th>
                    <th className="py-2 text-right font-medium">Ticket promedio</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/70">
                  {meses.map((m) => (
                    <tr key={m.indice}>
                      <td className="py-2 pr-3 text-zinc-300">{MESES_LARGOS[m.indice]}</td>
                      <td className="py-2 pr-3 text-right font-medium tabular-nums text-zinc-100">
                        {formatCOP(m.total)}
                      </td>
                      <td className="py-2 pr-3 text-right tabular-nums text-zinc-400">
                        {m.numVentas.toLocaleString("es-CO")}
                      </td>
                      <td className="py-2 text-right tabular-nums text-zinc-400">
                        {formatCOP(m.ticketPromedio)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
