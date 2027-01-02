/**
 * Simulador financiero "¿Qué pasa si...?" — lógica PURA y determinista.
 *
 * Todo se calcula en el cliente a partir de 5 entradas. No hay llamadas de red,
 * ni aleatoriedad, ni dependencia de la hora: mismas entradas → mismo resultado.
 *
 * GUARDAS:
 *   · Cada entrada pasa por `clampSim()` (finito, dentro de [min, max]).
 *   · El punto de equilibrio divide por el margen: si `margenPct <= 0` NO se
 *     divide y el resultado lo marca con `margenValido = false`.
 *   · Toda salida numérica pasa por `fin()` (nunca NaN / ±Infinity / -0).
 *
 * CONCILIACIÓN: con las entradas de `baseDesdeReporte()` sin tocar, la utilidad
 * operativa y la caja libre son las mismas de las Capas 1 y 2 de Reportes.
 *
 * MES COMERCIAL: 30 días (mismo ciclo que el reporte del Bloque 1).
 */

import type { FinancialReportSummary } from "./finanzas";

export const DIAS_MES = 30;
/** Meses en que se propone construir el fondo de reserva (Capa 2, PDF y simulador). */
export const MESES_CONSTRUCCION_RESERVA = 6;
export const HORIZONTES = [1, 3, 6, 12] as const;
export type Horizonte = (typeof HORIZONTES)[number];

export interface SimInputs {
  /** Venta diaria objetivo (COP). */
  ventaDiaria: number;
  /** Margen bruto (%). Negativo si el periodo vendió por debajo del costo. */
  margenPct: number;
  /** Gastos fijos del local por mes (COP). */
  gastosFijosMes: number;
  /** Retiros personales + autoconsumo a costo por mes (COP). */
  retirosMes: number;
  horizonteMeses: Horizonte;
}

export type CampoNumerico = Exclude<keyof SimInputs, "horizonteMeses">;

export const LIMITES_SIM: Record<CampoNumerico, { min: number; max: number }> = {
  ventaDiaria: { min: 0, max: 10_000_000_000 },
  margenPct: { min: -100, max: 100 },
  gastosFijosMes: { min: 0, max: 100_000_000_000 },
  retirosMes: { min: 0, max: 100_000_000_000 },
};

/** Número finito o 0 (también convierte -0 en 0). */
function fin(n: number): number {
  return Number.isFinite(n) && n !== 0 ? n : 0;
}

/**
 * Acota una entrada a su rango; lo no finito cae a 0. No redondea: medio punto de
 * margen ya descuadraba la utilidad frente a Reportes. La pantalla sí redondea.
 */
export function clampSim(campo: CampoNumerico, v: number): number {
  const { min, max } = LIMITES_SIM[campo];
  return Math.min(max, Math.max(min, fin(v)));
}

export function esHorizonte(v: number): v is Horizonte {
  return (HORIZONTES as readonly number[]).includes(v);
}

/** Normaliza un juego completo de entradas (defensa ante estados raros). */
export function normalizarSim(i: SimInputs): SimInputs {
  return {
    ventaDiaria: clampSim("ventaDiaria", i.ventaDiaria),
    margenPct: clampSim("margenPct", i.margenPct),
    gastosFijosMes: clampSim("gastosFijosMes", i.gastosFijosMes),
    retirosMes: clampSim("retirosMes", i.retirosMes),
    horizonteMeses: esHorizonte(i.horizonteMeses) ? i.horizonteMeses : 3,
  };
}

export function mismasEntradas(a: SimInputs, b: SimInputs): boolean {
  return (
    a.ventaDiaria === b.ventaDiaria &&
    a.margenPct === b.margenPct &&
    a.gastosFijosMes === b.gastosFijosMes &&
    a.retirosMes === b.retirosMes &&
    a.horizonteMeses === b.horizonteMeses
  );
}

// ── Precarga desde datos reales ──────────────────────────────────────────────

export interface SimBase {
  inputs: SimInputs;
  /** true = el valor no sale de datos reales del periodo (se muestra "Estimado"). */
  estimado: Record<CampoNumerico, boolean>;
  /** Parte (%) del costo del periodo que es estimada. null sin ventas que medir. */
  costoEstimadoPct: number | null;
  /** Meses de gastos que pide el fondo de reserva configurado. */
  mesesReserva: number;
}

const DEFAULT_MARGEN = 25;

/**
 * Entradas "reales": promedios del reporte de 30 días llevados a día / mes.
 * Sin reporte, o sin datos para un campo, se usa un valor de respaldo y se
 * marca como Estimado.
 */
export function baseDesdeReporte(r: FinancialReportSummary | null): SimBase {
  if (!r) {
    return {
      inputs: normalizarSim({
        ventaDiaria: 0,
        margenPct: DEFAULT_MARGEN,
        gastosFijosMes: 0,
        retirosMes: 0,
        horizonteMeses: 3,
      }),
      estimado: { ventaDiaria: true, margenPct: true, gastosFijosMes: true, retirosMes: true },
      costoEstimadoPct: null,
      mesesReserva: 0,
    };
  }

  const dias = Math.max(1, fin(r.meta.days));
  const aMes = DIAS_MES / dias;
  const l1 = r.layer1_store_health;
  const l2 = r.layer2_owner_wallet;

  const ingresos = fin(l1.net_revenue);
  const hayVentas = ingresos > 0 && fin(r.operational.sales_count) > 0;

  // Margen: con ventas, SIEMPRE el del periodo (el mismo de la Capa 1), aunque sea
  // bajo o negativo; cuánto de su costo es estimado se informa aparte. El margen
  // por defecto solo rellena el campo cuando no hay ventas.
  const costoEstimadoPct = hayVentas ? fin(r.cogs_coverage.estimated_pct ?? 0) : null;
  const margenDefault = fin(r.meta.settings.default_gross_margin_pct) || DEFAULT_MARGEN;

  const gastos = fin(l1.operating_expenses) * aMes;
  const retiros = fin(l2.total_withdrawals) * aMes;

  return {
    inputs: normalizarSim({
      ventaDiaria: hayVentas ? ingresos / dias : 0,
      margenPct: hayVentas ? (fin(l1.gross_profit) / ingresos) * 100 : margenDefault,
      gastosFijosMes: gastos,
      retirosMes: retiros,
      horizonteMeses: 3,
    }),
    estimado: {
      ventaDiaria: !hayVentas,
      margenPct: costoEstimadoPct === null || costoEstimadoPct > 0,
      gastosFijosMes: fin(l1.operating_expenses) <= 0,
      retirosMes: false,
    },
    costoEstimadoPct,
    mesesReserva: Math.max(0, fin(r.meta.settings.reserve_fund_months)),
  };
}

// ── Cálculo ──────────────────────────────────────────────────────────────────

export type Semaforo = "verde" | "amarillo" | "rojo";

export interface SimResultado {
  /** false cuando margenPct <= 0: no hay punto de equilibrio posible. */
  margenValido: boolean;
  /** (gastosFijosMes / 30) / (margenPct / 100). null si el margen no es válido. */
  equilibrioDiario: number | null;
  utilidadBrutaDiaria: number;
  ventasMes: number;
  utilidadBrutaMes: number;
  utilidadOperativaMes: number;
  /** Aporte mensual al fondo de reserva; nunca mayor que lo que sobra. */
  aporteReservaMes: number;
  /** Utilidad operativa − retiros − aporte a reserva (igual que la Capa 2). */
  cajaLibreMes: number;
  cajaLibreProyectada: number;
  horizonteMeses: Horizonte;
  /** Día del mes (1–30) en que la utilidad bruta acumulada cubre los gastos fijos. */
  diaEquilibrio: number | null;
  /** Venta diaria frente al equilibrio (%). null sin equilibrio calculable. */
  holguraPct: number | null;
  semaforo: Semaforo;
  motivo: string;
}

export function calcularSimulacion(entrada: SimInputs, mesesReserva = 0): SimResultado {
  const i = normalizarSim(entrada);
  const margenValido = i.margenPct > 0;
  const m = i.margenPct / 100;

  const equilibrioDiario = margenValido ? fin(i.gastosFijosMes / DIAS_MES / m) : null;
  const utilidadBrutaDiaria = fin(i.ventaDiaria * m);
  const ventasMes = fin(i.ventaDiaria * DIAS_MES);
  const utilidadBrutaMes = fin(utilidadBrutaDiaria * DIAS_MES);
  const utilidadOperativaMes = fin(utilidadBrutaMes - i.gastosFijosMes);
  const excedente = fin(utilidadOperativaMes - i.retirosMes);
  const aporteIdeal = (i.gastosFijosMes * Math.max(0, fin(mesesReserva))) / MESES_CONSTRUCCION_RESERVA;
  const aporteReservaMes = fin(Math.min(Math.max(excedente, 0), aporteIdeal));
  const cajaLibreMes = fin(excedente - aporteReservaMes);
  // Completado el plan de reserva, deja de apartarse el aporte.
  const cajaLibreProyectada = fin(
    excedente * i.horizonteMeses - aporteReservaMes * Math.min(i.horizonteMeses, MESES_CONSTRUCCION_RESERVA),
  );

  let diaEquilibrio: number | null = null;
  if (utilidadBrutaDiaria > 0) {
    const d = i.gastosFijosMes <= 0 ? 1 : Math.ceil(i.gastosFijosMes / utilidadBrutaDiaria);
    diaEquilibrio = Number.isFinite(d) && d >= 1 && d <= DIAS_MES ? d : null;
  }

  const holguraPct =
    equilibrioDiario !== null && equilibrioDiario > 0
      ? fin(((i.ventaDiaria - equilibrioDiario) / equilibrioDiario) * 100)
      : null;

  let semaforo: Semaforo;
  let motivo: string;
  if (!margenValido) {
    semaforo = "rojo";
    motivo = "Con margen bruto de 0 % o menos ninguna venta cubre los gastos: el negocio se descapitaliza.";
  } else if (utilidadOperativaMes < 0) {
    semaforo = "rojo";
    motivo = "Las ventas no alcanzan para pagar los gastos fijos del local.";
  } else if (excedente < 0) {
    semaforo = "rojo";
    motivo = "Los retiros y el autoconsumo superan la utilidad del local: te estás descapitalizando.";
  } else if (
    excedente === 0 ||
    (utilidadOperativaMes > 0 && excedente < utilidadOperativaMes * 0.1) ||
    (holguraPct !== null && holguraPct < 10)
  ) {
    semaforo = "amarillo";
    motivo = "Cubres gastos y retiros, pero con muy poco margen de seguridad.";
  } else {
    semaforo = "verde";
    motivo = "El local cubre gastos y retiros, y todavía sobra.";
  }

  return {
    margenValido,
    equilibrioDiario,
    utilidadBrutaDiaria,
    ventasMes,
    utilidadBrutaMes,
    utilidadOperativaMes,
    aporteReservaMes,
    cajaLibreMes,
    cajaLibreProyectada,
    horizonteMeses: i.horizonteMeses,
    diaEquilibrio,
    holguraPct,
    semaforo,
    motivo,
  };
}
