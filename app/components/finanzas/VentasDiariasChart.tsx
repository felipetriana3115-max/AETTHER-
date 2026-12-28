"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { BarChart3, ChevronRight, X } from "lucide-react";
import type { DailyPoint } from "../../lib/finanzas";
import type { VentasDiaPorMetodo } from "../../lib/corte";
import { cop, safe } from "./ui";

/** "lun, 2 dic" sin desfase de zona (se arma desde los componentes). */
function diaCorto(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d).toLocaleDateString("es-CO", { weekday: "short", day: "numeric", month: "short" });
}

function diaNumero(iso: string): string {
  const d = Number(iso.slice(8, 10));
  return Number.isFinite(d) && d > 0 ? String(d) : "";
}

type Props = {
  serie: DailyPoint[];
  /** Desglose por método del mes en curso (la serie puede cruzar de mes). */
  ventasMes: VentasDiaPorMetodo[];
  hoy: string;
};

/**
 * Ventas diarias de los últimos 30 días. Una sola serie (barras = ingreso
 * neto del día); pasar el puntero muestra la lectura y un clic/tap despliega el
 * desglose del día. Accesible por teclado: cada barra es un <button>.
 */
export default function VentasDiariasChart({ serie, ventasMes, hoy }: Props) {
  const [seleccion, setSeleccion] = useState<string | null>(null);
  const [hover, setHover] = useState<string | null>(null);

  const max = useMemo(() => Math.max(0, ...serie.map((d) => safe(d.revenue))), [serie]);
  const total = useMemo(() => serie.reduce((s, d) => s + safe(d.revenue), 0), [serie]);
  const diasConVenta = serie.filter((d) => safe(d.sales_count) > 0).length;
  const promedio = diasConVenta > 0 ? total / diasConVenta : 0;
  const porFecha = useMemo(() => new Map(ventasMes.map((v) => [v.fecha, v])), [ventasMes]);

  const lectura = serie.find((d) => d.date === (hover ?? seleccion)) ?? null;
  const detalle = serie.find((d) => d.date === seleccion) ?? null;
  const metodos = detalle ? porFecha.get(detalle.date) : undefined;

  if (serie.length === 0) {
    return <p className="py-10 text-center text-sm text-zinc-500">Sin datos de ventas en el periodo.</p>;
  }

  return (
    <div>
      <div className="mb-3 flex min-h-10 flex-wrap items-end justify-between gap-2">
        {lectura ? (
          <p className="text-sm text-zinc-300">
            <span className="capitalize">{diaCorto(lectura.date)}</span> ·{" "}
            <strong className="tabular-nums text-zinc-100">{cop(lectura.revenue)}</strong>{" "}
            <span className="text-zinc-500">
              ({safe(lectura.sales_count)} venta{safe(lectura.sales_count) === 1 ? "" : "s"})
            </span>
          </p>
        ) : (
          <p className="text-sm text-zinc-500">
            Total 30 días <strong className="tabular-nums text-zinc-100">{cop(total)}</strong> · promedio por día con
            ventas <strong className="tabular-nums text-zinc-100">{cop(promedio)}</strong>
          </p>
        )}
        <p className="text-[11px] text-zinc-500">Toca una barra para ver el día</p>
      </div>

      {/* Barras: rejilla recesiva de 3 líneas; altura relativa al máximo. */}
      <div className="relative h-44" onMouseLeave={() => setHover(null)}>
        <div className="pointer-events-none absolute inset-0 flex flex-col justify-between" aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="border-t border-zinc-800/70" />
          ))}
        </div>
        <div className="relative flex h-full items-end gap-[2px]" role="group" aria-label="Ventas por día">
          {serie.map((d) => {
            const v = safe(d.revenue);
            const pct = max > 0 ? (v / max) * 100 : 0;
            const activo = d.date === seleccion;
            const resaltado = activo || d.date === hover;
            const esHoy = d.date === hoy;
            return (
              <button
                key={d.date}
                type="button"
                onClick={() => setSeleccion((s) => (s === d.date ? null : d.date))}
                onMouseEnter={() => setHover(d.date)}
                onFocus={() => setHover(d.date)}
                onBlur={() => setHover(null)}
                aria-pressed={activo}
                aria-label={`${diaCorto(d.date)}: ${cop(v)}, ${safe(d.sales_count)} ventas`}
                className="group flex h-full min-w-0 flex-1 touch-manipulation items-end focus:outline-none"
              >
                <span
                  className={`block w-full rounded-t-[4px] transition-colors ${
                    v === 0
                      ? "bg-zinc-700"
                      : resaltado
                        ? "bg-violet-400"
                        : esHoy
                          ? "bg-violet-500"
                          : "bg-violet-500/70"
                  } ${activo ? "ring-2 ring-violet-300 ring-offset-1 ring-offset-zinc-900" : ""} group-focus-visible:ring-2 group-focus-visible:ring-violet-300`}
                  style={{ height: v === 0 ? "2px" : `${Math.max(2, pct)}%` }}
                />
              </button>
            );
          })}
        </div>
      </div>
      <div className="mt-1.5 flex gap-[2px] text-[10px] text-zinc-500" aria-hidden="true">
        {serie.map((d, i) => (
          <span key={d.date} className="min-w-0 flex-1 text-center tabular-nums">
            {i % 5 === 0 || i === serie.length - 1 ? diaNumero(d.date) : ""}
          </span>
        ))}
      </div>

      {detalle && (
        <div className="mt-4 rounded-xl border border-violet-500/20 bg-zinc-950 p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h4 className="flex items-center gap-2 text-sm font-semibold capitalize text-zinc-100">
              <BarChart3 className="h-4 w-4 text-violet-400" aria-hidden="true" />
              {diaCorto(detalle.date)}
            </h4>
            <button
              type="button"
              onClick={() => setSeleccion(null)}
              aria-label="Cerrar desglose"
              className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
            <Dato label="Ventas netas" valor={cop(detalle.revenue)} fuerte />
            <Dato label="N.º de ventas" valor={String(safe(detalle.sales_count))} />
            <Dato label="Costo mercancía" valor={cop(detalle.cogs)} />
            <Dato label="Utilidad bruta" valor={cop(detalle.gross_profit)} />
            <Dato label="Gastos del local" valor={cop(detalle.operating_expenses)} />
            <Dato label="Retiros del dueño" valor={cop(detalle.owner_withdrawals)} />
            <Dato label="Pagos de mercancía" valor={cop(detalle.inventory_purchases)} />
            <Dato
              label="Ticket promedio"
              valor={safe(detalle.sales_count) > 0 ? cop(safe(detalle.revenue) / safe(detalle.sales_count)) : "—"}
            />
          </dl>
          {metodos && metodos.num_ventas > 0 && (
            <div className="mt-3 flex flex-wrap gap-2 border-t border-zinc-800 pt-3 text-xs">
              <Chip label="Efectivo" valor={metodos.total_efectivo} />
              <Chip label="Nequi/Davi" valor={metodos.total_nequi} />
              <Chip label="Bold" valor={metodos.total_bold} />
              <Chip
                label="Otros"
                valor={safe(metodos.total_general) - safe(metodos.total_efectivo) - safe(metodos.total_nequi) - safe(metodos.total_bold)}
              />
            </div>
          )}
          <Link
            href="/ventas"
            className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-violet-300 hover:text-violet-200"
          >
            Ver ventas en el historial
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      )}
    </div>
  );
}

function Dato({ label, valor, fuerte = false }: { label: string; valor: string; fuerte?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-zinc-500">{label}</dt>
      <dd className={`tabular-nums ${fuerte ? "font-semibold text-zinc-50" : "text-zinc-200"}`}>{valor}</dd>
    </div>
  );
}

function Chip({ label, valor }: { label: string; valor: number }) {
  if (Math.round(safe(valor)) === 0) return null;
  return (
    <span className="rounded-md bg-zinc-800 px-2 py-1 text-zinc-300">
      {label} <strong className="tabular-nums text-zinc-100">{cop(valor)}</strong>
    </span>
  );
}
