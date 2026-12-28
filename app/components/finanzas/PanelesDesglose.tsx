"use client";

import { useEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Coffee, Package, Receipt, Store, TrendingUp, Wallet, CircleDollarSign, type LucideIcon } from "lucide-react";
import { listCashExpenses, type CashExpense, type CashExpenseCategory, type FinancialReportSummary } from "../../lib/finanzas";
import { VariacionBadge, cop, mensajeError, safe, variacionPct } from "./ui";

const CATEGORIA: Record<CashExpenseCategory, { label: string; icono: LucideIcon }> = {
  store_expense: { label: "Gasto del local", icono: Store },
  other: { label: "Otro gasto", icono: CircleDollarSign },
  owner_draw: { label: "Retiro personal", icono: Wallet },
  self_consumption: { label: "Autoconsumo", icono: Coffee },
  inventory: { label: "Pago de mercancía", icono: Package },
};

function egresosTotales(r: FinancialReportSummary): number {
  return (
    safe(r.layer1_store_health.operating_expenses) +
    safe(r.layer2_owner_wallet.total_withdrawals) +
    safe(r.layer1_store_health.inventory_purchases_cash)
  );
}

type Props = {
  actual: FinancialReportSummary;
  /** Mismo largo de periodo, justo antes. null si no se pudo cargar. */
  anterior: FinancialReportSummary | null;
  /** Cambia tras cada guardado: obliga a recargar los movimientos abiertos. */
  refreshToken: number;
  onCompletarCostos: () => void;
};

export default function PanelesDesglose({ actual, anterior, refreshToken, onCompletarCostos }: Props) {
  const [abierto, setAbierto] = useState<"ingresos" | "costos" | "egresos" | null>(null);
  const toggle = (k: "ingresos" | "costos" | "egresos") => setAbierto((a) => (a === k ? null : k));

  const l1 = actual.layer1_store_health;
  const op = actual.operational;
  const cov = actual.cogs_coverage;
  const l2 = actual.layer2_owner_wallet;
  const varIng = anterior ? variacionPct(l1.net_revenue, anterior.layer1_store_health.net_revenue) : null;
  const varCos = anterior ? variacionPct(l1.cogs, anterior.layer1_store_health.cogs) : null;
  const egresos = egresosTotales(actual);
  const varEgr = anterior ? variacionPct(egresos, egresosTotales(anterior)) : null;

  const metodos = Object.entries(op.revenue_by_payment_method)
    .map(([k, v]) => [k, safe(v)] as const)
    .filter(([, v]) => v !== 0)
    .sort((a, b) => b[1] - a[1]);
  const totalMetodos = metodos.reduce((s, [, v]) => s + v, 0);

  return (
    <div className="space-y-3">
      <Acordeon
        titulo="Ingresos"
        icono={TrendingUp}
        total={l1.net_revenue}
        variacion={<VariacionBadge valor={varIng} subirEsBueno />}
        abierto={abierto === "ingresos"}
        onToggle={() => toggle("ingresos")}
      >
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-4">
          <Fila label="Ventas" valor={String(safe(op.sales_count))} />
          <Fila label="Ticket promedio" valor={op.avg_ticket === null ? "—" : cop(op.avg_ticket)} />
          <Fila label="Unidades vendidas" valor={safe(op.units_sold).toLocaleString("es-CO")} />
          <Fila label="Devoluciones" valor={cop(op.refunded_amount)} />
        </dl>
        {metodos.length > 0 && (
          <div className="mt-4 space-y-2">
            <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Por método de pago</p>
            {metodos.map(([k, v]) => {
              const pct = totalMetodos > 0 ? Math.max(0, Math.min(100, (v / totalMetodos) * 100)) : 0;
              return (
                <div key={k}>
                  <div className="mb-1 flex justify-between gap-2 text-xs">
                    <span className="text-zinc-300">{k}</span>
                    <span className="tabular-nums text-zinc-400">
                      {cop(v)} · {pct.toLocaleString("es-CO", { maximumFractionDigits: 0 })} %
                    </span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-zinc-800">
                    <div className="h-full rounded-full bg-violet-500" style={{ width: `${pct}%` }} />
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <Enlace href="/ventas">Ver movimientos de ventas</Enlace>
      </Acordeon>

      <Acordeon
        titulo="Costos"
        icono={Receipt}
        total={l1.cogs}
        variacion={<VariacionBadge valor={varCos} subirEsBueno={false} />}
        abierto={abierto === "costos"}
        onToggle={() => toggle("costos")}
      >
        <dl className="grid grid-cols-1 gap-y-2 text-sm sm:grid-cols-3 sm:gap-x-6">
          <Fila label={`Costo exacto (${safe(cov.lines_exact)} líneas)`} valor={cop(cov.exact)} />
          <Fila
            label={`Estimado por departamento (${safe(cov.lines_category_estimated)})`}
            valor={cop(cov.category_estimated)}
          />
          <Fila
            label={`Estimado con margen ${safe(actual.meta.settings.default_gross_margin_pct)} % (${safe(cov.lines_tenant_estimated)})`}
            valor={cop(cov.tenant_estimated)}
          />
        </dl>
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-2 border-t border-zinc-800 pt-3 text-sm sm:grid-cols-3">
          <Fila label="Inventario a costo" valor={cop(op.inventory_value_at_cost)} />
          <Fila
            label="Rotación del periodo"
            valor={op.inventory_turnover === null ? "—" : `${safe(op.inventory_turnover).toLocaleString("es-CO", { maximumFractionDigits: 2 })}×`}
          />
          <Fila label="Bajo el mínimo" valor={`${safe(op.products_below_minimum)} producto(s)`} />
        </dl>
        <div className="mt-3 flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={onCompletarCostos}
            className="inline-flex items-center gap-1 text-xs font-medium text-violet-300 hover:text-violet-200"
          >
            Completar costos faltantes
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
          <Enlace href="/inventario">Ir a inventario</Enlace>
        </div>
      </Acordeon>

      <Acordeon
        titulo="Egresos"
        icono={Wallet}
        total={egresos}
        variacion={<VariacionBadge valor={varEgr} subirEsBueno={false} />}
        abierto={abierto === "egresos"}
        onToggle={() => toggle("egresos")}
      >
        <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-3">
          <Fila label="Gastos del local" valor={cop(l1.store_expenses)} />
          <Fila label="Otros gastos" valor={cop(l1.other_expenses)} />
          <Fila label="Pagos de mercancía" valor={cop(l1.inventory_purchases_cash)} />
          <Fila label="Retiros personales" valor={cop(l2.cash_draws)} />
          <Fila label="Autoconsumo a costo" valor={cop(l2.self_consumption_at_cost)} />
        </dl>
        <Movimientos
          desde={actual.meta.start_date}
          hasta={actual.meta.end_date}
          refreshToken={refreshToken}
        />
      </Acordeon>
    </div>
  );
}

function Acordeon({
  titulo,
  icono: Icono,
  total,
  variacion,
  abierto,
  onToggle,
  children,
}: {
  titulo: string;
  icono: LucideIcon;
  total: number;
  variacion: ReactNode;
  abierto: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const id = `panel-${titulo.toLowerCase()}`;
  return (
    <div className="overflow-hidden rounded-xl border border-violet-500/15 bg-zinc-900/50">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={abierto}
        aria-controls={id}
        className="flex w-full touch-manipulation items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-zinc-800/30 sm:px-5"
      >
        <span className="flex min-w-0 items-center gap-2.5">
          <Icono className="h-4 w-4 shrink-0 text-violet-400" aria-hidden="true" />
          <span className="text-sm font-semibold text-zinc-100">{titulo}</span>
          {variacion}
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <span className="text-sm font-semibold tabular-nums text-zinc-100">{cop(total)}</span>
          <ChevronDown
            className={`h-4 w-4 text-zinc-500 transition-transform ${abierto ? "rotate-180" : ""}`}
            aria-hidden="true"
          />
        </span>
      </button>
      {abierto && (
        <div id={id} className="border-t border-zinc-800 px-4 py-4 sm:px-5">
          {children}
        </div>
      )}
    </div>
  );
}

function Fila({ label, valor }: { label: string; valor: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] text-zinc-500">{label}</dt>
      <dd className="tabular-nums text-zinc-200">{valor}</dd>
    </div>
  );
}

function Enlace({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-violet-300 hover:text-violet-200">
      {children}
      <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
    </Link>
  );
}

/** Movimientos de `cash_expenses` del periodo; se cargan al abrir el panel. */
function Movimientos({ desde, hasta, refreshToken }: { desde: string; hasta: string; refreshToken: number }) {
  // El resultado se guarda con la clave de la consulta que lo produjo; "cargando"
  // se deriva comparando claves, así no hay setState síncrono en el efecto.
  const clave = `${desde}|${hasta}|${refreshToken}`;
  const [estado, setEstado] = useState<{ clave: string; filas: CashExpense[]; error: string | null } | null>(null);

  useEffect(() => {
    if (!desde || !hasta) return;
    let vigente = true;
    listCashExpenses(desde, hasta)
      .then((filas) => {
        if (vigente) setEstado({ clave, filas, error: null });
      })
      .catch((e: unknown) => {
        if (vigente) setEstado({ clave, filas: [], error: mensajeError(e) });
      });
    // Nueva clave o desmontaje: se descarta la respuesta en vuelo.
    return () => {
      vigente = false;
    };
  }, [clave, desde, hasta]);

  const cargando = Boolean(desde && hasta) && estado?.clave !== clave;
  const filas = estado?.filas ?? [];
  const error = cargando ? null : (estado?.error ?? null);

  return (
    <div className="mt-4 border-t border-zinc-800 pt-3">
      <p className="mb-2 text-[11px] font-medium uppercase tracking-wide text-zinc-500">Movimientos del periodo</p>
      {cargando ? (
        <p className="py-4 text-center text-xs text-zinc-500">Cargando movimientos…</p>
      ) : error ? (
        <p className="py-4 text-center text-xs text-red-300">{error}</p>
      ) : filas.length === 0 ? (
        <p className="py-4 text-center text-xs text-zinc-500">No hay salidas registradas en el periodo.</p>
      ) : (
        <ul className="max-h-72 divide-y divide-zinc-800/70 overflow-y-auto">
          {filas.map((f) => {
            const c = CATEGORIA[f.category];
            const Icono = c.icono;
            const detalle =
              f.category === "self_consumption" && f.productName
                ? `${f.productName} × ${safe(f.quantity)}`
                : f.description;
            return (
              <li key={f.id} className="flex items-center justify-between gap-3 py-2">
                <span className="flex min-w-0 items-center gap-2.5">
                  <Icono className="h-4 w-4 shrink-0 text-zinc-500" aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block truncate text-sm text-zinc-200">{detalle || c.label}</span>
                    <span className="block text-[11px] text-zinc-500">
                      {c.label} · {f.expenseDate}
                    </span>
                  </span>
                </span>
                <span className="shrink-0 text-sm font-medium tabular-nums text-zinc-100">{cop(f.amount)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
