"use client";

import { useId, useState } from "react";
import {
  AlertTriangle,
  CalendarCheck,
  Calculator,
  Info,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Target,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import {
  DIAS_MES,
  HORIZONTES,
  LIMITES_SIM,
  clampSim,
  type CampoNumerico,
  type SimBase,
  type SimInputs,
  type SimResultado,
} from "../../lib/simulador";
import { cop, pctTxt } from "./ui";

type Props = {
  base: SimBase;
  valores: SimInputs;
  resultado: SimResultado;
  /** true cuando el escenario difiere de los datos reales. */
  activo: boolean;
  onChange: (v: SimInputs) => void;
  onReset: () => void;
};

/** Tope del slider "bonito" (1, 2, 5 × 10^n) para que el riel no salte al arrastrar. */
function topeRedondo(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  const exp = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / exp;
  const paso = f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10;
  return paso * exp;
}

export default function SimuladorFinanciero({ base, valores, resultado: s, activo, onChange, onReset }: Props) {
  const b = base.inputs;
  // Rieles calculados desde los datos REALES (no desde el valor en vivo) para
  // que no cambien de escala mientras se arrastra; si el usuario escribe un
  // valor mayor, el riel se amplía hasta él.
  const maxVenta = Math.max(topeRedondo(Math.max(b.ventaDiaria * 3, 500_000)), valores.ventaDiaria);
  const maxGastos = Math.max(topeRedondo(Math.max(b.gastosFijosMes * 3, 5_000_000)), valores.gastosFijosMes);
  const maxRetiros = Math.max(topeRedondo(Math.max(b.retirosMes * 3, 5_000_000)), valores.retirosMes);

  const set = (campo: CampoNumerico, v: number) => onChange({ ...valores, [campo]: clampSim(campo, v) });

  const tono =
    s.semaforo === "verde"
      ? { caja: "border-emerald-500/30 bg-emerald-500/10", texto: "text-emerald-300", icono: ShieldCheck, titulo: "Sin riesgo de descapitalización" }
      : s.semaforo === "amarillo"
        ? { caja: "border-amber-500/30 bg-amber-500/10", texto: "text-amber-300", icono: AlertTriangle, titulo: "Margen de seguridad bajo" }
        : { caja: "border-red-500/30 bg-red-500/10", texto: "text-red-300", icono: ShieldAlert, titulo: "Riesgo de descapitalización" };
  const IconoSemaforo = tono.icono;

  return (
    <section className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5 sm:p-6">
      <header className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-zinc-100">
            <Calculator className="h-4 w-4 text-violet-400" aria-hidden="true" />
            Simulador · ¿Qué pasa si...?
          </h2>
          <p className="mt-0.5 text-xs text-zinc-500">
            Precargado con el promedio real de los últimos 30 días. Mueve los valores para probar escenarios; nada se guarda.
          </p>
        </div>
        <button
          type="button"
          onClick={onReset}
          disabled={!activo}
          className="inline-flex h-9 shrink-0 touch-manipulation items-center gap-1.5 rounded-lg border border-zinc-700 px-3 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          Restablecer a datos reales
        </button>
      </header>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Entradas */}
        <div className="min-w-0 space-y-5">
          <CampoSim
            label="Venta diaria objetivo"
            formato="cop"
            valor={valores.ventaDiaria}
            min={LIMITES_SIM.ventaDiaria.min}
            max={maxVenta}
            step={1000}
            estimado={base.estimado.ventaDiaria}
            onChange={(v) => set("ventaDiaria", v)}
          />
          <CampoSim
            label="Margen bruto"
            formato="pct"
            valor={valores.margenPct}
            min={Math.min(0, Math.floor(b.margenPct), Math.floor(valores.margenPct))}
            max={LIMITES_SIM.margenPct.max}
            step={0.5}
            estimado={base.estimado.margenPct}
            detalleEstimado={
              base.costoEstimadoPct === null
                ? undefined
                : `${pctTxt(base.costoEstimadoPct, base.costoEstimadoPct < 1 ? 2 : 0)} del costo`
            }
            onChange={(v) => set("margenPct", v)}
          />
          <CampoSim
            label="Gastos fijos / mes"
            formato="cop"
            valor={valores.gastosFijosMes}
            min={LIMITES_SIM.gastosFijosMes.min}
            max={maxGastos}
            step={10_000}
            estimado={base.estimado.gastosFijosMes}
            onChange={(v) => set("gastosFijosMes", v)}
          />
          <CampoSim
            label="Retiros + autoconsumo / mes"
            formato="cop"
            valor={valores.retirosMes}
            min={LIMITES_SIM.retirosMes.min}
            max={maxRetiros}
            step={10_000}
            estimado={base.estimado.retirosMes}
            onChange={(v) => set("retirosMes", v)}
          />

          <fieldset>
            <legend className="mb-2 text-xs font-medium text-zinc-300">Horizonte de proyección</legend>
            <div className="grid grid-cols-4 gap-2">
              {HORIZONTES.map((h) => {
                const sel = valores.horizonteMeses === h;
                return (
                  <button
                    key={h}
                    type="button"
                    aria-pressed={sel}
                    onClick={() => onChange({ ...valores, horizonteMeses: h })}
                    className={`h-10 touch-manipulation rounded-lg border text-sm font-medium transition active:scale-95 ${
                      sel
                        ? "border-violet-500 bg-violet-600 text-white"
                        : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
                    }`}
                  >
                    {h} {h === 1 ? "mes" : "meses"}
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>

        {/* Resultados */}
        <div className="min-w-0 space-y-3" aria-live="polite">
          {!s.margenValido && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200">
              <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              Con un margen bruto de 0 % o menos las ventas no dejan ganancia: no existe punto de equilibrio. Sube el margen para calcularlo.
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Indicador
              icono={Target}
              label="Punto de equilibrio diario"
              valor={s.equilibrioDiario === null ? "Sin margen" : cop(s.equilibrioDiario)}
              nota={
                s.holguraPct === null
                  ? "Venta mínima diaria para cubrir los gastos fijos"
                  : s.holguraPct >= 0
                    ? `Tu objetivo está ${pctTxt(Math.min(s.holguraPct, 9999), 0)} por encima`
                    : `Tu objetivo está ${pctTxt(Math.min(-s.holguraPct, 100), 0)} por debajo`
              }
            />
            <Indicador
              icono={CalendarCheck}
              label="Día estimado de equilibrio"
              valor={s.diaEquilibrio === null ? "No se alcanza" : `Día ${s.diaEquilibrio}`}
              nota={
                s.diaEquilibrio === null
                  ? `La utilidad bruta no cubre los gastos en ${DIAS_MES} días`
                  : `Desde ahí, lo que entra es utilidad del mes`
              }
            />
            <Indicador
              icono={Wallet}
              label="Caja libre / mes"
              valor={cop(s.cajaLibreMes)}
              negativo={s.cajaLibreMes < 0}
              nota={`Utilidad operativa ${cop(s.utilidadOperativaMes)} − retiros − reserva ${cop(s.aporteReservaMes)}`}
            />
            <Indicador
              icono={Wallet}
              label={`Caja libre en ${s.horizonteMeses} ${s.horizonteMeses === 1 ? "mes" : "meses"}`}
              valor={cop(s.cajaLibreProyectada)}
              negativo={s.cajaLibreProyectada < 0}
              destacado
              nota={`Ventas proyectadas ${cop(s.ventasMes * s.horizonteMeses)}`}
            />
          </div>

          <div className={`flex items-start gap-3 rounded-xl border p-4 ${tono.caja}`}>
            <IconoSemaforo className={`mt-0.5 h-5 w-5 shrink-0 ${tono.texto}`} aria-hidden="true" />
            <div className="min-w-0">
              <p className={`text-sm font-semibold ${tono.texto}`}>{tono.titulo}</p>
              <p className="mt-0.5 text-xs text-zinc-300">{s.motivo}</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

// ── Indicador de resultado ──────────────────────────────────────────────────

function Indicador({
  icono: Icono,
  label,
  valor,
  nota,
  negativo = false,
  destacado = false,
}: {
  icono: LucideIcon;
  label: string;
  valor: string;
  nota: string;
  negativo?: boolean;
  destacado?: boolean;
}) {
  return (
    <div
      className={`min-w-0 rounded-xl border p-4 ${
        destacado ? "border-violet-500/30 bg-violet-500/10" : "border-zinc-800 bg-zinc-950"
      }`}
    >
      <p className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
        <Icono className="h-3.5 w-3.5" aria-hidden="true" />
        {label}
      </p>
      <p
        className={`mt-1 truncate text-xl font-semibold tabular-nums ${
          negativo ? "text-red-300" : destacado ? "text-violet-200" : "text-zinc-100"
        }`}
      >
        {valor}
      </p>
      <p className="mt-0.5 text-xs text-zinc-500">{nota}</p>
    </div>
  );
}

// ── Slider + input sincronizados ────────────────────────────────────────────

function formatoEntrada(v: number, formato: "cop" | "pct"): string {
  return formato === "pct"
    ? v.toLocaleString("es-CO", { maximumFractionDigits: 1 })
    : Math.round(v).toLocaleString("es-CO", { maximumFractionDigits: 0 });
}

/**
 * Parseo tolerante: en pesos el punto es separador de miles ("1.250.000");
 * en porcentaje la coma o el punto son decimales ("27,5" / "27.5").
 */
function parsear(raw: string, formato: "cop" | "pct"): number | null {
  const limpio = raw.replace(/[^\d,.]/g, "");
  if (!limpio || !/\d/.test(limpio)) return null;
  const normal =
    formato === "pct"
      ? limpio.replace(",", ".").replace(/\.(?=.*\.)/g, "")
      : limpio.replace(/\./g, "").replace(/,\d*$/, "");
  const n = Number(normal);
  return Number.isFinite(n) ? n : null;
}

function CampoSim({
  label,
  formato,
  valor,
  min,
  max,
  step,
  estimado,
  detalleEstimado,
  onChange,
}: {
  label: string;
  formato: "cop" | "pct";
  valor: number;
  min: number;
  max: number;
  step: number;
  estimado: boolean;
  /** Qué parte es estimada ("40 % del costo"). Sin él, todo el valor lo es. */
  detalleEstimado?: string;
  onChange: (v: number) => void;
}) {
  const id = useId();
  // Borrador mientras se escribe (permite "27," o un campo vacío a medias);
  // al salir del campo se descarta y se muestra el valor ya acotado.
  const [borrador, setBorrador] = useState<string | null>(null);
  const texto = borrador ?? formatoEntrada(valor, formato);

  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <label htmlFor={id} className="text-xs font-medium text-zinc-300">
          {label}
        </label>
        {estimado && (
          <span
            className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-300"
            title={
              detalleEstimado
                ? "Margen del periodo; faltan costos reales de algunos productos"
                : "Sin datos reales suficientes en el periodo: valor estimado"
            }
          >
            Estimado{detalleEstimado ? `: ${detalleEstimado}` : ""}
          </span>
        )}
      </div>
      <div className="flex items-center gap-3">
        <input
          type="range"
          aria-label={label}
          min={min}
          max={max}
          step={step}
          value={Math.min(max, Math.max(min, valor))}
          onChange={(e) => {
            setBorrador(null);
            onChange(Number(e.target.value));
          }}
          className="h-2 min-w-0 flex-1 cursor-pointer touch-pan-y accent-violet-600"
        />
        <div className="relative w-36 shrink-0">
          {formato === "cop" && (
            <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-sm text-zinc-500">$</span>
          )}
          <input
            id={id}
            type="text"
            inputMode={formato === "pct" ? "decimal" : "numeric"}
            autoComplete="off"
            value={texto}
            onChange={(e) => {
              setBorrador(e.target.value);
              const n = parsear(e.target.value, formato);
              if (n !== null) onChange(n);
            }}
            onBlur={() => setBorrador(null)}
            onFocus={(e) => e.currentTarget.select()}
            className={`w-full rounded-lg border border-zinc-700 bg-zinc-950 py-2 text-right text-base tabular-nums sm:text-sm text-zinc-100 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500 ${
              formato === "cop" ? "pl-6 pr-3" : "pl-3 pr-7"
            }`}
          />
          {formato === "pct" && (
            <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-zinc-500">%</span>
          )}
        </div>
      </div>
    </div>
  );
}
