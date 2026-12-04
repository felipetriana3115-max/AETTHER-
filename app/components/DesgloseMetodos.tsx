"use client";

import { formatCOP } from "../lib/data-model";
import type { MetodoTotal } from "../lib/analitica-ventas";
import { RELLENO_METODO } from "./metodos-pago-ui";

/**
 * Desglose de un periodo por método de pago: una fila por medio, con su
 * subtotal, cuántas ventas lo usaron, su peso sobre el total y una barra
 * proporcional.
 *
 * Lo comparten el detalle mensual del gráfico y el buscador por día para que
 * un medio se vea SIEMPRE igual (mismo color, mismo orden, mismo formato).
 *
 * El color es redundante a propósito: cada fila lleva su etiqueta y su cifra en
 * texto, así que el desglose se lee igual sin distinguir los colores.
 */
export default function DesgloseMetodos({
  metodos,
  total,
  compacto = false,
}: {
  metodos: MetodoTotal[];
  /** Base del porcentaje (el total del día o del mes). */
  total: number;
  /** Versión reducida para el panel del gráfico. */
  compacto?: boolean;
}) {
  if (metodos.length === 0) {
    return <p className="text-sm text-zinc-500">Sin cobros registrados.</p>;
  }

  return (
    <ul className={compacto ? "space-y-2.5" : "space-y-3.5"}>
      {metodos.map((m) => {
        const pct = total > 0 ? (m.total / total) * 100 : 0;
        return (
          <li key={m.key}>
            <div className="flex items-baseline justify-between gap-3">
              <span className="flex min-w-0 items-baseline gap-2">
                <span
                  className={`h-2.5 w-2.5 shrink-0 translate-y-[1px] rounded-sm ${RELLENO_METODO[m.key]}`}
                  aria-hidden
                />
                <span className={`truncate ${compacto ? "text-xs" : "text-sm"} text-zinc-300`}>
                  {m.label}
                </span>
                <span className="shrink-0 text-[11px] tabular-nums text-zinc-600">
                  {m.numVentas} {m.numVentas === 1 ? "venta" : "ventas"}
                </span>
              </span>
              <span className="flex shrink-0 items-baseline gap-2">
                <span
                  className={`font-semibold tabular-nums text-zinc-100 ${compacto ? "text-xs" : "text-sm"}`}
                >
                  {formatCOP(m.total)}
                </span>
                <span className="w-11 text-right text-[11px] tabular-nums text-zinc-500">
                  {pct.toLocaleString("es-CO", { maximumFractionDigits: 1 })}%
                </span>
              </span>
            </div>
            {/* Barra proporcional: pista recesiva + relleno del medio. */}
            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className={`h-full rounded-full ${RELLENO_METODO[m.key]}`}
                style={{ width: `${Math.max(pct > 0 ? 1.5 : 0, pct)}%` }}
              />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
