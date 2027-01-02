import assert from "node:assert/strict";
import { test } from "node:test";
import type { FinancialReportSummary } from "../app/lib/finanzas";
import { desplazarDia } from "../app/lib/analitica-ventas";
import {
  agregarSinExistencias,
  cajaLibreFinal,
  clasificarCompras,
  coberturaMes,
  gastosPorRevisar,
  generarInsights,
  generarResumenCierre,
  generarResumenManana,
  ordenesDemoradas,
  type EntradaMotor,
  type ProductoRotacion,
} from "../app/lib/notifications/engine";

const HOY = "2027-01-15";

type Cifras = {
  ingresos?: number;
  bruta?: number;
  gastos?: number;
  retiros?: number;
  /** Parte de `gastos` registrada como "Otros". */
  otros?: number;
  /** Parte de `retiros` que es autoconsumo. */
  autoconsumo?: number;
  estimado?: number | null;
  ventaDiaria?: number;
  hoy?: { revenue: number; gross: number; opex: number; n: number };
  varios?: boolean;
  mesesReserva?: number;
};

/** Reporte coherente con las fórmulas del RPC. */
function reporte(c: Cifras = {}): FinancialReportSummary {
  const { ingresos = 30_000_000, bruta = 9_000_000, gastos = 3_000_000, retiros = 1_000_000 } = c;
  const estimado = c.estimado === undefined ? 0 : c.estimado;
  const { otros = 0, autoconsumo = 0 } = c;
  const utilidad = bruta - gastos;
  const verde = utilidad > 0 && retiros <= utilidad;
  return {
    version: 1,
    meta: {
      tenant_id: "t", start_date: desplazarDia(HOY, -29), end_date: HOY, days: 30,
      range_inverted: false, series_start: desplazarDia(HOY, -29), generated_at: "",
      settings: { owner_salary_target: 0, reserve_fund_months: c.mesesReserva ?? 2, default_gross_margin_pct: 25 },
    },
    daily_series: Array.from({ length: 30 }, (_, i) => {
      const date = desplazarDia(HOY, i - 29);
      const h = date === HOY ? c.hoy : undefined;
      return {
        date, revenue: h?.revenue ?? c.ventaDiaria ?? ingresos / 30, cogs: 0,
        gross_profit: h?.gross ?? 0, operating_expenses: h?.opex ?? 0,
        owner_withdrawals: 0, inventory_purchases: 0, sales_count: h ? h.n : 10,
      };
    }),
    cogs_coverage: {
      cogs_total: ingresos - bruta, exact: 0, category_estimated: 0, tenant_estimated: 0,
      exact_pct: estimado === null ? null : 100 - estimado, estimated_pct: estimado,
      revenue_exact_pct: null, lines_exact: 0, lines_category_estimated: 0, lines_tenant_estimated: 0,
      sales_without_lines: 0, sales_without_lines_amount: 0,
    },
    layer1_store_health: {
      net_revenue: ingresos, cogs: ingresos - bruta, gross_profit: bruta,
      gross_margin_pct: ingresos > 0 ? (bruta / ingresos) * 100 : null,
      store_expenses: gastos - otros, other_expenses: otros, operating_expenses: gastos,
      operating_profit: utilidad, operating_margin_pct: null, inventory_purchases_cash: 0,
    },
    layer2_owner_wallet: {
      cash_draws: retiros - autoconsumo, self_consumption_at_cost: autoconsumo, total_withdrawals: retiros,
      available_profit: utilidad, surplus_after_withdrawals: utilidad - retiros,
      salary_target_monthly: 0, salary_target_period: 0, salary_coverage_pct: null,
      traffic_light: verde ? "green" : "red",
      traffic_light_reason: verde ? "ok" : utilidad <= 0 ? "no_profit" : "withdrawals_exceed_profit",
      reserve_fund: {
        months: c.mesesReserva ?? 2, avg_monthly_operating_expenses: gastos,
        target: gastos * (c.mesesReserva ?? 2), suggested_contribution: 0,
      },
    },
    top_products: [
      { product_id: c.varios ? null : "p", name: c.varios ? "Varios" : "Arroz", is_common: !!c.varios, units: 50, revenue: 500_000, cogs: 0, gross_profit: 0 },
    ],
    operational: {
      sales_count: ingresos > 0 ? 300 : 0, avg_ticket: null, units_sold: 0, refunded_amount: 0,
      revenue_by_payment_method: {}, inventory_value_at_cost: 0, inventory_turnover: null, products_below_minimum: 0,
    },
  };
}

function producto(p: Partial<ProductoRotacion> & { name: string }): ProductoRotacion {
  return {
    product_id: p.name, stock: 10, min_stock: 0, unit_cost: 1000, units_sold: 0, days_with_sales: 0,
    last_sale: null, pending_units: 0, purchases_60d: 0, last_purchase: null, created_at: null, ...p,
  };
}

const rot = (...products: ProductoRotacion[]) => ({ days: 30, history_days: 120, products });
const entrada = (e: Partial<EntradaMotor> = {}): EntradaMotor => ({
  ahora: "2027-01-15T13:00:00.000Z", hoy: HOY, reporte: reporte(), mesesReserva: 6, ...e,
});
const claves = (e: EntradaMotor) => generarInsights(e).map((i) => i.dedupeKey);

test("sí comprar: alta rotación con poca cobertura, descontando lo pendiente", () => {
  const { comprar } = clasificarCompras(
    rot(
      producto({ name: "Aceite", units_sold: 60, days_with_sales: 20, stock: 6 }),
      producto({ name: "Pedido", units_sold: 60, days_with_sales: 20, stock: 6, pending_units: 30 }),
      producto({ name: "Esporádico", units_sold: 60, days_with_sales: 2, stock: 1 }),
      producto({ name: "Negativo", units_sold: 30, days_with_sales: 20, stock: -4 }),
    ),
    HOY,
  );
  assert.deepEqual(comprar.map((p) => [p.nombre, p.cantidad]), [["Negativo", 14], ["Aceite", 22]]);
  assert.match(comprar[0].detalle, /Agotado/);
});

test("un producto nuevo se mide sobre sus días de vida", () => {
  const { comprar, noComprar } = clasificarCompras(
    rot(
      producto({ name: "Nuevo", units_sold: 40, days_with_sales: 8, stock: 10, created_at: "2027-01-06T00:00:00Z" }),
      producto({ name: "Nuevo quieto", created_at: "2027-01-06T00:00:00Z" }),
    ),
    HOY,
  );
  assert.deepEqual(comprar.map((p) => p.cantidad), [46]); // 4 al día × 14 − 10
  assert.equal(noComprar.length, 0);
});

test("no comprar: estancados, lentos y prioridad a los que ya se pidieron", () => {
  const { noComprar } = clasificarCompras(
    rot(
      producto({ name: "Caro quieto", unit_cost: 90_000, last_sale: "2026-12-01" }),
      producto({ name: "En orden", pending_units: 12, last_sale: "2026-11-16" }),
      producto({ name: "Lento", units_sold: 2, days_with_sales: 2, stock: 50, unit_cost: 1 }),
      producto({ name: "Recién comprado", last_purchase: "2027-01-10" }),
      producto({ name: "Sin stock", stock: 0 }),
      producto({ name: "Sano", units_sold: 30, days_with_sales: 15, stock: 20 }),
    ),
    HOY,
  );
  assert.deepEqual(noComprar.map((p) => p.nombre), ["En orden", "Caro quieto", "Lento"]);
  const i = generarInsights(entrada({ rotacion: rot(producto({ name: "Sopa", pending_units: 12, last_sale: "2026-11-16" })) }))
    .find((x) => x.dedupeKey === "compras:no-comprar");
  assert.match(i!.message, /No compres más de Sopa: lleva 60 días sin moverse/);
  assert.match(i!.message, /12 unidades en una orden pendiente/);
});

test("órdenes demoradas: fecha vencida o más de 7 días sin fecha", () => {
  const o = (folio: string, creada: string, entrega: string | null) => ({ folio, proveedor: "P", creada, entrega });
  const r = ordenesDemoradas(
    [
      o("vencida", "2027-01-01", "2027-01-12"), o("a tiempo", "2026-12-01", "2027-01-15"),
      o("vieja", "2027-01-05", null), o("límite", "2027-01-08", null),
    ],
    HOY,
  );
  assert.deepEqual(r.map((x) => [x.folio, x.dias]), [["vieja", 10], ["vencida", 3]]);
});

test("billetera: rojo con monto exacto, aviso al 85 % y silencio sin movimiento", () => {
  const rojo = generarInsights(entrada({ reporte: reporte({ retiros: 6_500_000 }) }))[0];
  assert.equal(rojo.dedupeKey, "billetera:rojo");
  assert.equal(rojo.severity, "critical");
  assert.equal(rojo.severityScore, 500_000);
  assert.match(rojo.title, /500\.000/);

  assert.ok(claves(entrada({ reporte: reporte({ retiros: 5_100_000 }) })).includes("billetera:cerca"));
  assert.ok(!claves(entrada({ reporte: reporte({ retiros: 5_000_000 }) })).includes("billetera:cerca"));

  const vacio = reporte({ ingresos: 0, bruta: 0, gastos: 0, retiros: 0, estimado: null });
  vacio.top_products = [];
  assert.equal(vacio.layer2_owner_wallet.traffic_light, "red");
  assert.deepEqual(claves(entrada({ reporte: vacio, mes: vacio, anterior: vacio })), []);
});

test("caja libre: misma cuenta que la Capa 2 de Reportes", () => {
  // utilidad 6M − retiros 1M = 5M; meta 6M repartida en 6 meses = 1M de aporte
  assert.deepEqual(cajaLibreFinal(reporte(), 6), { excedente: 5e6, aporteIdeal: 1e6, aporte: 1e6, cajaLibre: 4e6 });
  assert.equal(cajaLibreFinal(reporte({ retiros: 7e6 }), 6).cajaLibre, -1e6);
});

test("gasto atípico: detecta el raro e ignora el pago recurrente", () => {
  const g = (id: string, monto: number, fecha: string) => ({ id, monto, fecha, descripcion: null });
  const normales = [1, 2, 3, 4].map((n) => g(`n${n}`, 50_000, `2027-01-0${n}`));
  const raro = g("raro", 2_000_000, HOY);
  assert.ok(claves(entrada({ gastos: [...normales, raro] })).includes("gasto:raro"));
  assert.ok(!claves(entrada({ gastos: [...normales, g("arriendo", 1_900_000, "2026-12-15"), raro] })).includes("gasto:raro"));
  assert.ok(!claves(entrada({ gastos: [...normales, g("menor", 400_000, HOY)] })).includes("gasto:menor"));
  assert.ok(!claves(entrada({ gastos: [raro] })).includes("gasto:raro"));
});

test("gastos al alza, costos estimados y Varios", () => {
  const c = claves(entrada({ reporte: reporte({ estimado: 30, varios: true }), anterior: reporte({ gastos: 2_400_000 }) }));
  for (const k of ["gastos:suben", "costos:estimados", "costos:varios"]) assert.ok(c.includes(k), k);
  const sano = claves(entrada({ reporte: reporte({ estimado: 29 }), anterior: reporte({ gastos: 2_900_000 }) }));
  for (const k of ["gastos:suben", "costos:estimados", "costos:varios"]) assert.ok(!sano.includes(k), k);
});

test("equilibrio: logrado, cerca y por debajo", () => {
  const eq = (e: Partial<EntradaMotor>) => claves(entrada(e)).filter((k) => k.startsWith("equilibrio"));
  assert.deepEqual(eq({ mes: reporte({ bruta: 3_000_000 }) }), ["equilibrio:logrado:2027-01"]);
  assert.deepEqual(eq({ mes: reporte({ bruta: 2_800_000 }) }), ["equilibrio:cerca:2027-01"]);
  // margen 30 % y 3M de gastos → equilibrio de ~333.333 diarios
  assert.deepEqual(eq({ reporte: reporte({ ventaDiaria: 300_000 }), mes: reporte({ bruta: 1 }) }), ["equilibrio:debajo"]);
  assert.deepEqual(eq({ reporte: reporte({ ventaDiaria: 340_000 }), mes: reporte({ ingresos: 5_000_000, bruta: 1_500_000 }) }), []);
  assert.deepEqual(eq({ reporte: reporte({ gastos: 0 }), mes: reporte({ bruta: 1 }) }), []);
});

test("resumen de mañana: agrupa, y calla si no hay nada que hacer", () => {
  const aceite = producto({ name: "Aceite", units_sold: 60, days_with_sales: 20, stock: 6 });
  const quieto = producto({ name: "Sopa", last_sale: "2026-11-16" });
  const r = generarResumenManana(entrada({ rotacion: rot(aceite, quieto) }))!;
  assert.match(r.message, /reponer 1 producto de alta rotación y evitar 1 que no se está vendiendo/);
  assert.match(r.message, /Meta de hoy/);
  assert.equal(generarResumenManana(entrada({ rotacion: rot(quieto) })), null);
  assert.equal(generarResumenManana(entrada()), null);

  const otroDia = generarResumenManana(entrada({ rotacion: rot({ ...aceite, stock: 5 }, quieto) }))!;
  assert.equal(r.actionPayload.huella, otroDia.actionPayload.huella);
  const masCosas = generarResumenManana(entrada({ rotacion: rot(aceite, { ...aceite, product_id: "x", name: "Sal" }) }))!;
  assert.notEqual(r.actionPayload.huella, masCosas.actionPayload.huella);
});

test("resumen de cierre: cifras del día, retiro posible y silencio sin movimiento", () => {
  const hoy = { revenue: 800_000, gross: 240_000, opex: 40_000, n: 25 };
  const r = generarResumenCierre(entrada({ reporte: reporte({ hoy }) }))!;
  assert.match(r.message, /800\.000 en 25 ventas/);
  assert.match(r.message, /Utilidad estimada del día: .*200\.000/);
  assert.match(r.message, /retirar hasta .*4\.000\.000/);
  assert.equal(r.severity, "positive");

  const rojo = generarResumenCierre(entrada({ reporte: reporte({ hoy, retiros: 7_000_000 }) }))!;
  assert.match(rojo.message, /no conviene retirar/);
  assert.equal(generarResumenCierre(entrada({ reporte: reporte({ hoy: { revenue: 0, gross: 0, opex: 0, n: 0 } }) })), null);
});

test("las categorías silenciadas no aparecen, ni dentro de los resúmenes", () => {
  const nada = { compras: false, billetera: false, costos: false, equilibrio: false };
  const e = entrada({
    reporte: reporte({ retiros: 7e6, estimado: 80, varios: true, hoy: { revenue: 1000, gross: 300, opex: 0, n: 1 } }),
    rotacion: rot(producto({ name: "Aceite", units_sold: 60, days_with_sales: 20, stock: 6 })),
  });
  assert.ok(generarInsights(e).length >= 4);
  assert.deepEqual(generarInsights(e, nada), []);
  assert.equal(generarResumenManana(e, nada), null);
  const cierre = generarResumenCierre(e, nada)!;
  assert.doesNotMatch(cierre.message, /retirar|equilibrio/);
});

test("todo insight cabe en la tabla y sale ordenado por gravedad", () => {
  const largo = "Producto con un nombre larguísimo ".repeat(12);
  const e = entrada({
    reporte: reporte({ retiros: 7e6, estimado: 80, varios: true }),
    rotacion: rot(
      ...Array.from({ length: 40 }, (_, i) => producto({ name: `${i} ${largo}`, units_sold: 60, days_with_sales: 20, stock: 1 })),
      producto({ name: largo, last_sale: "2026-11-16" }),
    ),
  });
  const lista = [...generarInsights(e), generarResumenManana(e)!, generarResumenCierre(e)!];
  for (const i of lista) {
    assert.ok(i.title.length >= 1 && i.title.length <= 120, i.title);
    assert.ok(i.message.length >= 1 && i.message.length <= 600);
    assert.ok(i.dedupeKey.length <= 200);
    assert.ok((i.actionPayload.productos?.length ?? 0) <= 20);
    assert.doesNotMatch(`${i.title} ${i.message}`, /NaN|Infinity|undefined|null/);
  }
  assert.equal(generarInsights(e)[0].severity, "critical");
});

test("stock negativo y bajo mínimo: una sola tarjeta, con todos en la lista", () => {
  const rotacion = agregarSinExistencias(
    rot(
      producto({ name: "Arroz", units_sold: 60, days_with_sales: 20, stock: 6 }),
      producto({ name: "Panela", units_sold: 30, days_with_sales: 20, stock: -4 }),
      producto({ name: "Café", units_sold: 3, days_with_sales: 2, stock: -2, pending_units: 12 }),
      producto({ name: "Sal", units_sold: 3, days_with_sales: 3, stock: 2, min_stock: 5 }),
      producto({ name: "Pedida", units_sold: 10, days_with_sales: 3, stock: 2, min_stock: 5, pending_units: 20 }),
    ),
    [
      { id: "Aceite", nombre: "Aceite", stock: -1, minimo: 0 },
      { id: "Panela", nombre: "Panela", stock: -4, minimo: 0 }, // ya venía en la rotación
    ],
  );
  const r = generarResumenManana(entrada({ rotacion }))!;
  const lista = r.actionPayload.productos!;
  assert.deepEqual(lista.map((p) => p.nombre), ["Panela", "Café", "Aceite", "Arroz", "Sal"]);
  assert.equal(r.actionPayload.total, 5);
  assert.match(r.message, /cuadra 3 productos con stock negativo \(el mayor: Panela, -4\)/);
  assert.match(r.message, /1 producto por debajo del mínimo/);
  assert.match(lista[0].detalle, /stock: -4.*pide unas 14/);
  assert.match(lista[1].detalle, /Stock: -2 · tienes 12 por recibir/);
  assert.match(lista[2].detalle, /Stock: -1 · registra la compra/);

  const sin = { rotacion: rot(producto({ name: "Arroz", units_sold: 60, days_with_sales: 20, stock: 6 })) };
  assert.deepEqual(claves(entrada({ rotacion })), claves(entrada(sin)));
});

test("los negativos no se pierden aunque la lista se recorte", () => {
  const rotan = Array.from({ length: 30 }, (_, i) => producto({ name: `P${i}`, units_sold: 60, days_with_sales: 20, stock: 1 }));
  const r = generarResumenManana(entrada({ rotacion: rot(...rotan, producto({ name: "Aceite", stock: -1 })) }))!;
  assert.equal(r.actionPayload.productos![0].nombre, "Aceite");
  assert.deepEqual([r.actionPayload.productos!.length, r.actionPayload.total], [20, 31]);
});

test("el margen estimado se dice con su porcentaje y sin ventas no hay meta", () => {
  const aceite = rot(producto({ name: "Aceite", units_sold: 60, days_with_sales: 20, stock: 6 }));
  // Margen real 30 % aunque el 80 % del costo sea estimado: 3M / 30 / 0,30 = 333.333
  const r = generarResumenManana(entrada({ rotacion: aceite, reporte: reporte({ estimado: 80 }) }))!;
  assert.match(r.message, /al menos .*333\.333\. El 80 % de los costos es estimado/);
  const sinVentas = generarResumenManana(entrada({ rotacion: aceite, reporte: reporte({ ingresos: 0, bruta: 0 }) }))!;
  assert.doesNotMatch(sinVentas.message, /Meta/);
});

test("ventas requeridas: gastos entre margen, descontando lo ya ganado en el mes", () => {
  // Margen 30 %, gastos 3M → 10M al mes. Ya ganó 1,2M: faltan 1,8M / 0,30 = 6M en 17 días.
  const mes = reporte({ ingresos: 4_000_000, bruta: 1_200_000 });
  const c = coberturaMes(reporte(), mes, HOY)!;
  assert.deepEqual([c.ventasRequeridas, c.ventasFaltantes, c.diasRestantes].map(Math.round), [10_000_000, 6_000_000, 17]);
  assert.equal(Math.round(c.diariaNecesaria), 352_941);
  assert.equal(coberturaMes(reporte(), mes, "2027-02-28")!.diasRestantes, 1);
  assert.equal(coberturaMes(reporte(), reporte(), HOY)!.ventasFaltantes, 0);

  // 340.000 supera el equilibrio diario (333.333), pero no alcanza para este mes.
  const tarjetas = generarInsights(entrada({ reporte: reporte({ ventaDiaria: 340_000 }), mes })).filter((i) => i.category === "equilibrio");
  assert.deepEqual(tarjetas.map((i) => [i.dedupeKey, i.severity]), [["equilibrio:debajo", "warning"]]);
  assert.match(tarjetas[0].title, /no cubres los gastos del mes/);
  assert.match(tarjetas[0].message, /10\.000\.000 en ventas al mes con tu margen real de 30 %.*6\.000\.000.*352\.941 diarios/);
  assert.doesNotMatch(tarjetas[0].message, /estimado/);
});

test("margen estimado se rotula y margen cero o negativo no inventa cifra", () => {
  const mes = reporte({ ingresos: 4_000_000, bruta: 1_200_000 });
  const est = generarInsights(entrada({ reporte: reporte({ ventaDiaria: 300_000, estimado: 12 }), mes })).find((i) => i.category === "equilibrio")!;
  assert.match(est.message, /margen estimado de 30 %.*El 12 % de los costos es estimado/);

  for (const bruta of [0, -500_000]) {
    const r = reporte({ bruta, estimado: 40 });
    assert.equal(coberturaMes(r, mes, HOY), null);
    const eq = generarInsights(entrada({ reporte: r, mes })).filter((i) => i.category === "equilibrio");
    assert.deepEqual(eq.map((i) => [i.dedupeKey, i.actionType]), [["equilibrio:sin-margen", "open_complete_costs"]]);
    assert.match(eq[0].message, /datos incompletos/);
    assert.doesNotMatch(eq[0].message, /\$|NaN|Infinity/);
  }
  // Sin ventas, el margen de respaldo (25 %) no se usa como si fuera real.
  const sinVentas = reporte({ ingresos: 0, bruta: 0 });
  assert.equal(coberturaMes(sinVentas, mes, HOY), null);
  assert.ok(!claves(entrada({ reporte: sinVentas, mes })).some((k) => k.startsWith("equilibrio")));
});

test("gastos por revisar: una sola tarjeta con los rubros desviados", () => {
  const de = (r: FinancialReportSummary, anterior: FinancialReportSummary) =>
    generarInsights(entrada({ reporte: r, anterior })).filter((i) => i.dedupeKey === "gastos:suben");

  // "Otros" se triplica aunque el total solo suba 20 %.
  const [otros, ...mas] = de(reporte({ gastos: 3_000_000, otros: 750_000 }), reporte({ gastos: 2_500_000, otros: 250_000 }));
  assert.equal(mas.length, 0);
  assert.equal(otros.severity, "warning"); // nunca gasta una push
  assert.equal(otros.title, "Revisa Otros: subió 200 %");
  assert.match(otros.message, /750\.000 \(antes .*250\.000\).*500\.000 más/);

  const [dueno] = de(reporte({ retiros: 3_000_000, autoconsumo: 1_000_000 }), reporte({ retiros: 1_000_000 }));
  assert.match(dueno.title, /Revisa 2 salidas/);
  assert.match(dueno.message, /Retiros.*Autoconsumo.*antes .*0\)/);

  // La billetera en rojo ya habla de los retiros: no se repite.
  assert.deepEqual(de(reporte({ retiros: 7_000_000 }), reporte()), []);
  // Aumento pequeño frente a todo lo que salió, y periodo sin línea base.
  assert.deepEqual(de(reporte({ otros: 150_000 }), reporte({ gastos: 2_950_000, otros: 100_000 })), []);
  assert.deepEqual(gastosPorRevisar(reporte(), reporte({ gastos: 0, retiros: 0 })), { operativos: [], retiros: [] });
  assert.deepEqual(gastosPorRevisar(reporte(), null), { operativos: [], retiros: [] });
});
