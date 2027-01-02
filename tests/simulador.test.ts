import assert from "node:assert/strict";
import { test } from "node:test";
import type { FinancialReportSummary } from "../app/lib/finanzas";
import { cajaLibreFinal } from "../app/lib/notifications/engine";
import { MESES_CONSTRUCCION_RESERVA, baseDesdeReporte, calcularSimulacion } from "../app/lib/simulador";

/** Solo los campos que leen el simulador y la Capa 2, con las fórmulas del RPC. */
function reporte(o: { ingresos: number; cogs: number; gastos: number; retiros: number; estimado: number; meses?: number }) {
  const bruta = o.ingresos - o.cogs;
  const utilidad = bruta - o.gastos;
  const meses = o.meses ?? 2;
  return {
    meta: { days: 30, settings: { reserve_fund_months: meses, default_gross_margin_pct: 25 } },
    cogs_coverage: { exact_pct: 100 - o.estimado, estimated_pct: o.estimado },
    layer1_store_health: {
      net_revenue: o.ingresos, cogs: o.cogs, gross_profit: bruta,
      gross_margin_pct: o.ingresos > 0 ? Math.round((bruta / o.ingresos) * 10_000) / 100 : null,
      operating_expenses: o.gastos, operating_profit: utilidad,
    },
    layer2_owner_wallet: {
      total_withdrawals: o.retiros, surplus_after_withdrawals: utilidad - o.retiros,
      reserve_fund: { months: meses, target: o.gastos * meses },
    },
    operational: { sales_count: o.ingresos > 0 ? 100 : 0 },
  } as unknown as FinancialReportSummary;
}

const cerca = (a: number, b: number, que: string) => assert.ok(Math.abs(a - b) < 0.01, `${que}: ${a} ≠ ${b}`);

test("simulador sin tocar = Reportes = copiloto, al peso", () => {
  const casos = {
    sano: { ingresos: 31_234_567, cogs: 21_987_654, gastos: 3_210_987, retiros: 1_111_111, estimado: 0 },
    "casi todo estimado": { ingresos: 31_234_567, cogs: 26_987_654, gastos: 1_210_987, retiros: 111_111, estimado: 80 },
    "retiros de más": { ingresos: 20_000_001, cogs: 15_000_000, gastos: 3_000_000, retiros: 4_000_000, estimado: 40 },
    "vende bajo costo": { ingresos: 10_000_000, cogs: 10_700_000, gastos: 500_000, retiros: 0, estimado: 10 },
    "sobra menos que el aporte": { ingresos: 10_000_000, cogs: 7_000_000, gastos: 2_500_000, retiros: 100_000, estimado: 0, meses: 3 },
  };
  for (const [nombre, c] of Object.entries(casos)) {
    const r = reporte(c);
    const base = baseDesdeReporte(r);
    const s = calcularSimulacion(base.inputs, base.mesesReserva);
    cerca(s.utilidadOperativaMes, r.layer1_store_health.operating_profit, `${nombre}, utilidad`);
    cerca(s.cajaLibreMes, cajaLibreFinal(r, MESES_CONSTRUCCION_RESERVA).cajaLibre, `${nombre}, caja libre`);
  }
});

test("el margen es el del periodo y dice cuánto es estimado; el 25 % solo sin ventas", () => {
  const b = baseDesdeReporte(reporte({ ingresos: 1_000_000, cogs: 880_000, gastos: 0, retiros: 0, estimado: 80 }));
  cerca(b.inputs.margenPct, 12, "margen");
  assert.equal(b.estimado.margenPct, true);
  assert.equal(b.costoEstimadoPct, 80);

  const real = baseDesdeReporte(reporte({ ingresos: 1_000_000, cogs: 880_000, gastos: 0, retiros: 0, estimado: 0 }));
  assert.equal(real.estimado.margenPct, false);

  const vacio = baseDesdeReporte(reporte({ ingresos: 0, cogs: 0, gastos: 0, retiros: 0, estimado: 0 }));
  assert.deepEqual([vacio.inputs.margenPct, vacio.estimado.margenPct, vacio.costoEstimadoPct], [25, true, null]);
});

test("la proyección deja de apartar reserva al completar el plan", () => {
  const entradas = { ventaDiaria: 1_000_000, margenPct: 30, gastosFijosMes: 3_000_000, retirosMes: 1_000_000 };
  const caja = (h: 6 | 12) => calcularSimulacion({ ...entradas, horizonteMeses: h }, 2).cajaLibreProyectada;
  assert.equal(caja(6), 24_000_000); // 6 × (5M − 1M)
  assert.equal(caja(12), 54_000_000); // 12 × 5M − 6 × 1M
});
