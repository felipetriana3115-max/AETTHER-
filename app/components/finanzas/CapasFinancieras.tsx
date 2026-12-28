"use client";

import { useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Equal,
  Landmark,
  Loader2,
  Minus,
  PiggyBank,
  ShieldCheck,
  Store,
  Tags,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { saveFinancialSettings, type FinancialReportSummary, type FinancialSettings } from "../../lib/finanzas";
import { cop, mensajeError, pctTxt, safe } from "./ui";

// ── Capa 1: salud real del minimercado ──────────────────────────────────────

type CapaSaludProps = {
  reporte: FinancialReportSummary;
  onCompletarCostos: () => void;
};

export function CapaSalud({ reporte, onCompletarCostos }: CapaSaludProps) {
  const l1 = reporte.layer1_store_health;
  const cov = reporte.cogs_coverage;
  const utilidad = safe(l1.operating_profit);
  const positiva = utilidad > 0;

  return (
    <section className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5 sm:p-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-[11px] font-semibold uppercase tracking-wide text-violet-300">Capa 1</p>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Store className="h-4 w-4 text-violet-400" aria-hidden="true" />
            Salud real del minimercado
          </h2>
        </div>
        <CoberturaBadge reporte={reporte} onCompletar={onCompletarCostos} />
      </header>

      {/* Ecuación: Ventas − Costo mercancía − Gastos del local = Utilidad real */}
      <div className="grid grid-cols-1 items-stretch gap-2 sm:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1.2fr]">
        <Termino label="Ventas" valor={l1.net_revenue} nota={`${safe(reporte.operational.sales_count)} ventas netas de devoluciones`} />
        <Operador icono={Minus} />
        <Termino
          label="Costo mercancía"
          valor={l1.cogs}
          nota={`Margen bruto ${pctTxt(l1.gross_margin_pct)}`}
        />
        <Operador icono={Minus} />
        <Termino
          label="Gastos del local"
          valor={l1.operating_expenses}
          nota={safe(l1.other_expenses) > 0 ? `Incluye ${cop(l1.other_expenses)} de otros` : "Arriendo, servicios, sueldos…"}
        />
        <Operador icono={Equal} />
        <div
          className={`rounded-xl border p-4 ${
            positiva ? "border-emerald-500/30 bg-emerald-500/10" : "border-red-500/30 bg-red-500/10"
          }`}
        >
          <p className={`text-[11px] font-medium uppercase tracking-wide ${positiva ? "text-emerald-300" : "text-red-300"}`}>
            Utilidad real
          </p>
          <p className={`mt-1 text-2xl font-bold tabular-nums ${positiva ? "text-emerald-300" : "text-red-300"}`}>
            {cop(utilidad)}
          </p>
          <p className="mt-0.5 text-[11px] text-zinc-500">Margen operativo {pctTxt(l1.operating_margin_pct)}</p>
        </div>
      </div>

      <p className="mt-3 text-[11px] text-zinc-500">
        Los pagos de mercancía ({cop(l1.inventory_purchases_cash)}) son flujo de caja: no se restan aquí porque el
        costo ya entra cuando el producto se vende.
        {safe(cov.sales_without_lines) > 0 &&
          ` ${safe(cov.sales_without_lines)} venta(s) importada(s) sin detalle (${cop(cov.sales_without_lines_amount)}) se estiman con el margen por defecto.`}
      </p>
    </section>
  );
}

function CoberturaBadge({ reporte, onCompletar }: { reporte: FinancialReportSummary; onCompletar: () => void }) {
  const cov = reporte.cogs_coverage;
  const estimado = cov.estimated_pct;

  if (estimado === null) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-zinc-800 px-2.5 py-1 text-xs text-zinc-400">
        Sin costos que medir en el periodo
      </span>
    );
  }
  if (safe(estimado) === 0) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/10 px-2.5 py-1 text-xs font-medium text-emerald-300 ring-1 ring-emerald-500/25">
        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
        Costos 100 % reales
      </span>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-300 ring-1 ring-amber-500/25">
        <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
        {pctTxt(cov.exact_pct, 0)} real · {pctTxt(estimado, 0)} estimado
      </span>
      <button
        type="button"
        onClick={onCompletar}
        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800"
      >
        <Tags className="h-3.5 w-3.5" aria-hidden="true" />
        Completar costos
      </button>
    </div>
  );
}

function Termino({ label, valor, nota }: { label: string; valor: number; nota: string }) {
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
      <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">{label}</p>
      <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-100">{cop(valor)}</p>
      <p className="mt-0.5 text-[11px] text-zinc-500">{nota}</p>
    </div>
  );
}

function Operador({ icono: Icono }: { icono: LucideIcon }) {
  return (
    <div className="flex items-center justify-center text-zinc-600" aria-hidden="true">
      <Icono className="h-4 w-4" />
    </div>
  );
}

// ── Capa 2: billetera del dueño ─────────────────────────────────────────────

/** Meses en que se propone construir el fondo de reserva. */
const MESES_CONSTRUCCION_RESERVA = 6;

type CapaBilleteraProps = {
  reporte: FinancialReportSummary;
  /** Solo el admin cambia la meta de reserva (RLS de financial_settings). */
  puedeAjustes: boolean;
  onSaved: () => void;
};

export function CapaBilletera({ reporte, puedeAjustes, onSaved }: CapaBilleteraProps) {
  const l2 = reporte.layer2_owner_wallet;
  const rf = l2.reserve_fund;
  const dias = Math.max(1, safe(reporte.meta.days));
  const utilidad = safe(l2.available_profit);
  const retiros = safe(l2.total_withdrawals);
  const excedente = safe(l2.surplus_after_withdrawals);
  const deficit = Math.max(0, -excedente);
  const verde = l2.traffic_light === "green";

  // Aporte del periodo a la reserva: la meta repartida en N meses, escalada a
  // los días del reporte y nunca mayor que lo que realmente sobró.
  const meta = safe(rf.target);
  const aporteIdeal = (meta / MESES_CONSTRUCCION_RESERVA) * (dias / 30);
  const aporte = Math.max(0, Math.min(Math.max(excedente, 0), aporteIdeal));
  const avanceAporte = aporteIdeal > 0 ? Math.min(100, (aporte / aporteIdeal) * 100) : 0;
  const cajaLibre = excedente - aporte;

  const [guardandoMeses, setGuardandoMeses] = useState(false);
  const [errorMeses, setErrorMeses] = useState<string | null>(null);
  const enviandoRef = useRef(false);
  const mesesActuales = safe(reporte.meta.settings.reserve_fund_months);

  async function cambiarMeses(m: number) {
    if (enviandoRef.current || m === mesesActuales) return;
    enviandoRef.current = true;
    setGuardandoMeses(true);
    setErrorMeses(null);
    const s: FinancialSettings = {
      ownerSalaryTarget: safe(reporte.meta.settings.owner_salary_target),
      reserveFundMonths: m,
      defaultGrossMarginPct: safe(reporte.meta.settings.default_gross_margin_pct),
    };
    try {
      await saveFinancialSettings(s);
      onSaved();
    } catch (e) {
      setErrorMeses(mensajeError(e));
    } finally {
      enviandoRef.current = false;
      setGuardandoMeses(false);
    }
  }

  let mensaje: string;
  if (verde) {
    mensaje = `Tus retiros caben en la utilidad real. Sobran ${cop(excedente)}.`;
  } else if (l2.traffic_light_reason === "withdrawals_exceed_profit") {
    mensaje = `Déficit de ${cop(deficit)}: retiraste más de lo que ganó el local.`;
  } else if (retiros > 0) {
    mensaje = `Déficit de ${cop(deficit)}: el local no dejó utilidad y aun así hubo retiros.`;
  } else if (utilidad < 0) {
    mensaje = `El local perdió ${cop(-utilidad)} en el periodo. Déficit de ${cop(deficit)}.`;
  } else {
    mensaje = "El local aún no genera utilidad en el periodo; cualquier retiro sería déficit.";
  }

  return (
    <section className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5 sm:p-6">
      <header className="mb-4">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-violet-300">Capa 2</p>
        <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
          <Wallet className="h-4 w-4 text-violet-400" aria-hidden="true" />
          Billetera del dueño
        </h2>
      </header>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        {/* Retiros */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Retiros del periodo</p>
          <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-100">{cop(retiros)}</p>
          <dl className="mt-2 space-y-1 text-xs">
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Retiros personales</dt>
              <dd className="tabular-nums text-zinc-300">{cop(l2.cash_draws)}</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Autoconsumo a costo</dt>
              <dd className="tabular-nums text-zinc-300">{cop(l2.self_consumption_at_cost)}</dd>
            </div>
          </dl>
        </div>

        {/* Semáforo */}
        <div
          role="status"
          className={`rounded-xl border p-4 ${
            verde ? "border-emerald-500/30 bg-emerald-500/10" : "border-red-500/30 bg-red-500/10"
          }`}
        >
          <p className={`flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide ${verde ? "text-emerald-300" : "text-red-300"}`}>
            {verde ? <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> : <AlertTriangle className="h-4 w-4" aria-hidden="true" />}
            {verde ? "Verde · cabe en la utilidad" : "Rojo · déficit"}
          </p>
          <p className={`mt-1 text-xl font-bold tabular-nums ${verde ? "text-emerald-300" : "text-red-300"}`}>
            {verde ? `+${cop(excedente)}` : Math.round(deficit) > 0 ? `-${cop(deficit)}` : cop(0)}
          </p>
          <p className="mt-1 text-xs text-zinc-400">{mensaje}</p>
          <p className="mt-2 text-[11px] text-zinc-500">
            Utilidad real {cop(utilidad)} − retiros {cop(retiros)}
          </p>
        </div>

        {/* Reserva + caja libre */}
        <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <div className="flex items-start justify-between gap-2">
            <p className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
              <PiggyBank className="h-3.5 w-3.5" aria-hidden="true" />
              Fondo de reserva
            </p>
            <div className="flex items-center gap-1" role="group" aria-label="Meses de reserva">
              {guardandoMeses && <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-500" aria-hidden="true" />}
              {[2, 3].map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => cambiarMeses(m)}
                  disabled={!puedeAjustes || guardandoMeses}
                  aria-pressed={mesesActuales === m}
                  title={puedeAjustes ? `Meta de ${m} meses` : "Solo el administrador puede cambiarla"}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-semibold transition disabled:cursor-not-allowed ${
                    mesesActuales === m
                      ? "bg-violet-600 text-white"
                      : "bg-zinc-800 text-zinc-400 hover:text-zinc-100 disabled:opacity-50"
                  }`}
                >
                  {m} m
                </button>
              ))}
            </div>
          </div>
          <p className="mt-1 text-xl font-semibold tabular-nums text-zinc-100">{cop(meta)}</p>
          <p className="text-[11px] text-zinc-500">
            {safe(rf.months)} meses de gastos del local ({cop(rf.avg_monthly_operating_expenses)}/mes)
          </p>
          <div className="mt-3">
            <div className="mb-1 flex justify-between text-[11px] text-zinc-500">
              <span>Aporte del periodo</span>
              <span className="tabular-nums">
                {cop(aporte)} de {cop(aporteIdeal)}
              </span>
            </div>
            <div
              className="h-2 overflow-hidden rounded-full bg-zinc-800"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(avanceAporte)}
              aria-label="Aporte a la reserva"
            >
              <div className="h-full rounded-full bg-violet-500" style={{ width: `${avanceAporte}%` }} />
            </div>
            <p className="mt-1 text-[10px] text-zinc-500">Plan: completar la meta en {MESES_CONSTRUCCION_RESERVA} meses.</p>
          </div>
          {errorMeses && <p className="mt-2 text-[11px] text-red-300">{errorMeses}</p>}
        </div>
      </div>

      {/* Caja libre final */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950 p-4">
        <div className="flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-violet-500/10 text-violet-300 ring-1 ring-violet-500/20">
            <Landmark className="h-4 w-4" aria-hidden="true" />
          </span>
          <div>
            <p className="text-sm font-semibold text-zinc-100">Caja libre final</p>
            <p className="text-[11px] text-zinc-500">
              Utilidad real − retiros − aporte a reserva
            </p>
          </div>
        </div>
        <p className={`text-2xl font-bold tabular-nums ${cajaLibre >= 0 ? "text-emerald-300" : "text-red-300"}`}>
          {cop(cajaLibre)}
        </p>
      </div>
    </section>
  );
}
