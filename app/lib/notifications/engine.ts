/**
 * Motor de notificaciones — lógica PURA y determinista.
 *
 * Recibe datos ya leídos (reporte, rotación, órdenes, gastos) y devuelve
 * `AgentInsight[]`. No consulta la red, no lee el reloj y no sabe de canales:
 * la campana, el Web Push y un futuro agente de voz consumen el mismo objeto.
 *
 * NO recalcula finanzas: las cifras salen del RPC `get_financial_report_summary`
 * y de `lib/simulador`, las mismas fuentes de Reportes.
 *
 * Frecuencia: el motor solo DECLARA cada cuánto puede repetirse una alerta
 * (`repetirTrasDias`). El tope diario y el cooldown de push los impone la base
 * de datos (`notif_reservar_push`).
 */

import type { FinancialReportSummary, ISODate } from "../finanzas";
import { desplazarDia } from "../analitica-ventas";
import { formatCOP } from "../data-model";
import { DIAS_MES, baseDesdeReporte, calcularSimulacion } from "../simulador";

// ── Tipos de salida (espejo de los CHECK de public.notifications) ────────────

export type Severidad = "critical" | "warning" | "positive";
export type Categoria = "compras" | "billetera" | "costos" | "equilibrio" | "resumen";
/** Categorías que el usuario puede silenciar ("resumen" depende del push general). */
export type CategoriaSilenciable = Exclude<Categoria, "resumen">;
export type TipoAccion =
  | "none"
  | "open_reports"
  | "open_complete_costs"
  | "open_purchases"
  | "open_new_order"
  | "open_common_purchase";

export interface ProductoSugerido {
  id: string;
  nombre: string;
  /** Texto corto listo para mostrar o leer en voz alta. */
  detalle: string;
  /** Unidades a pedir; solo en "sí comprar". */
  cantidad?: number;
}

export interface AccionPayload {
  productos?: ProductoSugerido[];
  /** Total real, aunque `productos` venga recortado. */
  total?: number;
  /** Resume el contenido: si no cambia, no hace falta volver a avisar. */
  huella?: string;
}

export interface AgentInsight {
  /** Determinista: misma alerta y mismo día → mismo id. */
  id: string;
  title: string;
  message: string;
  severity: Severidad;
  category: Categoria;
  actionType: TipoAccion;
  actionPayload: AccionPayload;
  createdAt: string;
  /** Identidad estable entre días (deduplicación y cooldown). */
  dedupeKey: string;
  /** Magnitud comparable de la misma alerta; permite detectar que empeoró. */
  severityScore: number;
  /** Días mínimos antes de volver a mostrar esta alerta en la campana. */
  repetirTrasDias: number;
}

export type Preferencias = Record<CategoriaSilenciable, boolean>;

export const PREFERENCIAS_POR_DEFECTO: Readonly<Preferencias> = {
  compras: true,
  billetera: true,
  costos: true,
  equilibrio: true,
};

// ── Tipos de entrada ─────────────────────────────────────────────────────────

/** Fila de `notif_rotacion_productos`. */
export interface ProductoRotacion {
  product_id: string;
  name: string;
  stock: number;
  min_stock: number;
  unit_cost: number;
  units_sold: number;
  days_with_sales: number;
  last_sale: ISODate | null;
  pending_units: number;
  purchases_60d: number;
  last_purchase: ISODate | null;
  created_at: string | null;
}

export interface DatosRotacion {
  days: number;
  history_days: number;
  products: ProductoRotacion[];
}

export interface OrdenPendiente {
  /** Folio legible ("OC-0012"). */
  folio: string;
  proveedor: string;
  /** Día de registro en Bogotá. */
  creada: ISODate;
  /** Día de entrega prometido, o null si es "Por definir". */
  entrega: ISODate | null;
}

export interface GastoLocal {
  id: string;
  monto: number;
  fecha: ISODate;
  descripcion: string | null;
}

export interface EntradaMotor {
  /** Instante de generación (ISO). */
  ahora: string;
  /** Día de negocio en Bogotá. */
  hoy: ISODate;
  /** Últimos 30 días: el mismo periodo que muestra Reportes. */
  reporte: FinancialReportSummary;
  /** Los 30 días previos, para comparar gastos. */
  anterior?: FinancialReportSummary | null;
  /** Del día 1 del mes a hoy, para el punto de equilibrio. */
  mes?: FinancialReportSummary | null;
  rotacion?: DatosRotacion | null;
  ordenes?: readonly OrdenPendiente[];
  /** Gastos del local (store_expense y other) de los últimos 60 días. */
  gastos?: readonly GastoLocal[];
  /** `MESES_CONSTRUCCION_RESERVA` de lib/finanzas (se inyecta para no acoplar red). */
  mesesReserva: number;
}

// ── Umbrales ─────────────────────────────────────────────────────────────────

export const UMBRALES = {
  /** Días distintos con ventas para considerar que un producto rota. */
  diasConVentaMin: 4,
  /** Cobertura (días de inventario) que dispara la reposición. */
  coberturaMinima: 5,
  /** Días de venta que debe cubrir el pedido sugerido. */
  coberturaObjetivo: 14,
  /** Cobertura a partir de la cual sobra inventario. */
  coberturaExcesiva: 90,
  /** Un producto más nuevo que esto no se juzga como estancado. */
  diasProductoNuevo: 30,
  ordenSinFechaDias: 7,
  billeteraCerca: 0.85,
  costosEstimadosPct: 30,
  equilibrioCerca: 0.9,
  gastoVecesMediana: 2.5,
  gastoPctUtilidad: 0.1,
  gastosSubenPct: 25,
  /** El aumento de un rubro debe pesar esto sobre todo lo que salió para avisar. */
  gastoRevisarPeso: 0.05,
} as const;

const MAX_PRODUCTOS = 20;

/** Una push por franja (mañana, crítica, cierre); lo garantiza `notif_reservar_push`. */
export const MAX_PUSH_DIA = 3;

// ── Utilidades ───────────────────────────────────────────────────────────────

const fin = (n: number | null | undefined): number =>
  typeof n === "number" && Number.isFinite(n) ? n : 0;

const pesos = (n: number): string => formatCOP(Math.round(fin(n)) || 0);

/** Como lo muestra la caja, sin colas decimales en productos por peso. */
const unidades = (n: number): string => String(Number(fin(n).toFixed(2)));

const plural = (n: number, uno: string, varios: string): string => `${n} ${n === 1 ? uno : varios}`;

const recortar = (s: string, max: number): string =>
  s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;

/** Días de calendario entre dos `YYYY-MM-DD` (positivo si `hasta` es posterior). */
function diasEntre(desde: ISODate, hasta: ISODate): number {
  const ms = Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`);
  return Number.isFinite(ms) ? Math.round(ms / 86_400_000) : 0;
}

function mediana(valores: readonly number[]): number {
  if (valores.length === 0) return 0;
  const o = [...valores].sort((a, b) => a - b);
  const m = Math.floor(o.length / 2);
  return o.length % 2 ? o[m] : (o[m - 1] + o[m]) / 2;
}

type Borrador = Omit<AgentInsight, "id" | "createdAt" | "severityScore" | "actionPayload"> &
  Partial<Pick<AgentInsight, "severityScore" | "actionPayload">>;

function crear(e: EntradaMotor, b: Borrador): AgentInsight {
  return {
    ...b,
    id: `${b.dedupeKey}@${e.hoy}`,
    createdAt: e.ahora,
    // Límites de public.notifications.
    title: recortar(b.title, 120),
    message: recortar(b.message, 600),
    actionPayload: b.actionPayload ?? {},
    severityScore: Math.max(0, fin(b.severityScore)),
  };
}

// ── Compras por rotación ─────────────────────────────────────────────────────

export interface ClasificacionCompras {
  comprar: Array<ProductoSugerido & { cobertura: number; stock: number }>;
  /** Stock negativo o bajo el mínimo que no entró en `comprar` (no rota o ya viene en camino). */
  revisar: Array<ProductoSugerido & { stock: number }>;
  noComprar: Array<ProductoSugerido & { diasSinVenta: number | null; enOrden: number; frecuente: boolean }>;
}

/**
 * `notif_rotacion_productos` omite los productos sin existencias que no se han
 * vendido en 30 días ni están pedidos. Aquí se suman los que la caja muestra en
 * negativo o agotados bajo su mínimo, sin repetir los que ya vienen.
 */
export function agregarSinExistencias(
  rot: DatosRotacion,
  filas: ReadonlyArray<{ id: string; nombre: string; stock: number; minimo: number }>,
): DatosRotacion {
  const vistos = new Set(rot.products.map((p) => p.product_id));
  const extra = filas
    .filter((f) => !vistos.has(f.id))
    .map((f): ProductoRotacion => ({
      product_id: f.id, name: f.nombre, stock: f.stock, min_stock: f.minimo, unit_cost: 0,
      units_sold: 0, days_with_sales: 0, last_sale: null, pending_units: 0,
      purchases_60d: 0, last_purchase: null, created_at: null,
    }));
  return { ...rot, products: [...rot.products, ...extra] };
}

/** Días desde el alta del producto, o null si la base no guarda la fecha. */
function antiguedad(p: ProductoRotacion, hoy: ISODate): number | null {
  const dia = p.created_at?.slice(0, 10) ?? "";
  return /^\d{4}-\d{2}-\d{2}$/.test(dia) ? Math.max(0, diasEntre(dia, hoy)) : null;
}

export function clasificarCompras(rot: DatosRotacion, hoy: ISODate): ClasificacionCompras {
  const comprar: ClasificacionCompras["comprar"] = [];
  const noComprar: ClasificacionCompras["noComprar"] = [];
  const revisar: ClasificacionCompras["revisar"] = [];
  /** Plata quieta por producto: solo sirve para ordenar. */
  const capital = new Map<string, number>();

  for (const p of rot.products) {
    const edad = antiguedad(p, hoy);
    // A un producto recién creado se le mide el ritmo sobre sus días de vida
    // (mínimo 7, para que dos ventas el primer día no parezcan un furor).
    const ventana = edad === null ? rot.days : Math.min(rot.days, Math.max(7, edad + 1));
    const ritmo = fin(p.units_sold) / Math.max(1, ventana);
    const real = fin(p.stock);
    const stock = Math.max(0, real); // para pedir, el stock negativo cuenta como agotado
    const pendientes = Math.max(0, fin(p.pending_units));
    const disponible = stock + pendientes;
    const cobertura = ritmo > 0 ? disponible / ritmo : Infinity;

    if (p.days_with_sales >= UMBRALES.diasConVentaMin && cobertura <= UMBRALES.coberturaMinima) {
      const cantidad = Math.max(1, Math.ceil(ritmo * UMBRALES.coberturaObjetivo - disponible));
      const dias = Math.floor(cobertura);
      comprar.push({
        id: p.product_id,
        nombre: p.name,
        cobertura,
        stock: real,
        cantidad,
        detalle:
          disponible <= 0
            ? `Agotado${real < 0 ? ` (stock: ${unidades(real)})` : ""} · pide unas ${cantidad}`
            : `${dias < 1 ? "Alcanza para menos de 1 día" : `Alcanza para ${plural(dias, "día", "días")}`} · pide unas ${cantidad}`,
      });
      continue;
    }

    if (real < 0) {
      revisar.push({
        id: p.product_id,
        nombre: p.name,
        stock: real,
        detalle: `Stock: ${unidades(real)} · ${
          pendientes > 0
            ? `tienes ${unidades(pendientes)} por recibir en una orden`
            : "registra la compra que falta o haz un conteo"
        }`,
      });
      continue;
    }

    const nuevo = edad !== null && edad < UMBRALES.diasProductoNuevo;
    const recienComprado =
      p.last_purchase !== null && diasEntre(p.last_purchase, hoy) < UMBRALES.diasProductoNuevo;
    const sinVentas = fin(p.units_sold) <= 0;
    // Sin ventas pero recién comprado: aún no tuvo oportunidad de venderse.
    const estancado = stock > 0 && (sinVentas ? !nuevo && !recienComprado : !nuevo && cobertura > UMBRALES.coberturaExcesiva);
    if (!estancado) {
      const minimo = Math.max(0, fin(p.min_stock));
      if (minimo > 0 && disponible <= minimo) {
        revisar.push({
          id: p.product_id,
          nombre: p.name,
          stock: real,
          detalle: `${stock > 0 ? `Quedan ${unidades(stock)}` : "Agotado"} · mínimo ${unidades(minimo)}`,
        });
      }
      continue;
    }

    capital.set(p.product_id, stock * Math.max(0, fin(p.unit_cost)));
    const diasSinVenta = p.last_sale ? diasEntre(p.last_sale, hoy) : null;
    noComprar.push({
      id: p.product_id,
      nombre: p.name,
      diasSinVenta: sinVentas ? diasSinVenta : null,
      enOrden: pendientes,
      frecuente: p.purchases_60d >= 2,
      detalle: sinVentas
        ? diasSinVenta !== null
          ? `${plural(diasSinVenta, "día", "días")} sin venderse · quedan ${stock}`
          : `Sin ventas en los últimos ${rot.history_days} días · quedan ${stock}`
        : `Tienes para más de ${Math.floor(Math.min(cobertura, 999))} días · quedan ${stock}`,
    });
  }

  comprar.sort((a, b) => a.cobertura - b.cobertura || (b.cantidad ?? 0) - (a.cantidad ?? 0));
  // Primero lo que se está por volver a comprar; luego, donde hay más plata quieta.
  noComprar.sort(
    (a, b) =>
      Number(b.enOrden > 0) - Number(a.enOrden > 0) ||
      Number(b.frecuente) - Number(a.frecuente) ||
      (capital.get(b.id) ?? 0) - (capital.get(a.id) ?? 0),
  );
  revisar.sort((a, b) => a.stock - b.stock || a.nombre.localeCompare(b.nombre));
  return { comprar, noComprar, revisar };
}

export function ordenesDemoradas(
  ordenes: readonly OrdenPendiente[],
  hoy: ISODate,
): Array<OrdenPendiente & { dias: number }> {
  return ordenes
    .map((o) => ({ ...o, dias: diasEntre(o.entrega ?? o.creada, hoy) }))
    .filter((o) => (o.entrega ? o.dias > 0 : o.dias > UMBRALES.ordenSinFechaDias))
    .sort((a, b) => b.dias - a.dias);
}

const aLista = (ps: readonly ProductoSugerido[]): ProductoSugerido[] =>
  ps.slice(0, MAX_PRODUCTOS).map(({ id, nombre, detalle, cantidad }) => ({
    id,
    nombre,
    detalle,
    ...(cantidad === undefined ? {} : { cantidad }),
  }));

function insightsCompras(e: EntradaMotor): AgentInsight[] {
  const out: AgentInsight[] = [];
  if (e.rotacion) {
    const { comprar, noComprar } = clasificarCompras(e.rotacion, e.hoy);

    if (comprar.length > 0) {
      const p = comprar[0];
      out.push(
        crear(e, {
          dedupeKey: "compras:reponer",
          category: "compras",
          severity: "warning",
          severityScore: comprar.length,
          repetirTrasDias: 1,
          title:
            comprar.length === 1
              ? `Te conviene reponer ${p.nombre}`
              : `Te conviene reponer ${comprar.length} productos`,
          message:
            comprar.length === 1
              ? `${p.nombre}: ${p.detalle.toLowerCase().replace(" · ", "; ")} unidades para cubrir unas dos semanas.`
              : `Se venden rápido y les queda poco inventario. El más urgente es ${p.nombre}: pide unas ${p.cantidad} unidades.`,
          actionType: "open_new_order",
          actionPayload: { productos: aLista(comprar), total: comprar.length },
        }),
      );
    }

    if (noComprar.length > 0) {
      const p = noComprar[0];
      const motivo =
        p.diasSinVenta !== null ? `lleva ${plural(p.diasSinVenta, "día", "días")} sin moverse` : "casi no rota";
      const aviso =
        p.enOrden > 0
          ? ` Ojo: tienes ${plural(p.enOrden, "unidad", "unidades")} en una orden pendiente.`
          : p.frecuente
            ? " Ojo: lo has comprado varias veces en los últimos 60 días."
            : "";
      const resto = noComprar.length - 1;
      out.push(
        crear(e, {
          dedupeKey: "compras:no-comprar",
          category: "compras",
          severity: "warning",
          severityScore: noComprar.length,
          repetirTrasDias: 7,
          title:
            resto === 0
              ? `No compres más de ${p.nombre}`
              : `Evita comprar ${noComprar.length} productos que no rotan`,
          message: `No compres más de ${p.nombre}: ${motivo}.${aviso}${
            resto > 0 ? ` Hay ${plural(resto, "producto más", "productos más")} en la lista.` : ""
          }`,
          actionType: "open_purchases",
          actionPayload: { productos: aLista(noComprar), total: noComprar.length },
        }),
      );
    }
  }

  const demoradas = ordenesDemoradas(e.ordenes ?? [], e.hoy);
  if (demoradas.length > 0) {
    const o = demoradas[0];
    const cual = `${o.folio}${o.proveedor && o.proveedor !== "—" ? ` de ${o.proveedor}` : ""}`;
    const cuanto = o.entrega
      ? `debía llegar hace ${plural(o.dias, "día", "días")}`
      : `lleva ${plural(o.dias, "día", "días")} pendiente`;
    out.push(
      crear(e, {
        dedupeKey: "compras:ordenes-demoradas",
        category: "compras",
        severity: "warning",
        severityScore: demoradas.length,
        repetirTrasDias: 3,
        title:
          demoradas.length === 1 ? "Tienes una orden demorada" : `Tienes ${demoradas.length} órdenes demoradas`,
        message: `La orden ${cual} ${cuanto}. Si ya llegó, márcala como recibida para actualizar el inventario.`,
        actionType: "open_purchases",
      }),
    );
  }
  return out;
}

// ── Billetera, reserva y gastos ──────────────────────────────────────────────

/** Mismo cálculo que la tarjeta "Reserva + caja libre" de Capa 2. */
export function cajaLibreFinal(r: FinancialReportSummary, mesesReserva: number) {
  const excedente = fin(r.layer2_owner_wallet.surplus_after_withdrawals);
  const meta = fin(r.layer2_owner_wallet.reserve_fund.target);
  const dias = Math.max(1, fin(r.meta.days));
  const aporteIdeal = mesesReserva > 0 ? (meta / mesesReserva) * (dias / 30) : 0;
  const aporte = Math.max(0, Math.min(Math.max(excedente, 0), aporteIdeal));
  return { excedente, aporteIdeal, aporte, cajaLibre: excedente - aporte };
}

function notaEstimado(r: FinancialReportSummary, minimo: number = UMBRALES.costosEstimadosPct): string {
  const pct = fin(r.cogs_coverage.estimated_pct);
  if (pct <= 0 || pct < minimo) return "";
  const cuanto = pct < 1 ? "Menos del 1 %" : `El ${Math.round(pct)} %`;
  return ` ${cuanto} de los costos es estimado, así que la cifra es aproximada.`;
}

export interface DesvioGasto {
  rubro: string;
  actual: number;
  previo: number;
  /** Cuánto subió frente a los 30 días anteriores (COP). */
  aumento: number;
  /** null si en la línea base el rubro estaba en cero. */
  alzaPct: number | null;
}

/**
 * Rubros que subieron frente a los 30 días anteriores, del mayor aumento al menor.
 * Sin salidas en la línea base no hay con qué comparar y no se señala nada.
 */
export function gastosPorRevisar(
  actual: FinancialReportSummary,
  anterior: FinancialReportSummary | null | undefined,
): { operativos: DesvioGasto[]; retiros: DesvioGasto[] } {
  const salidas = (r: FinancialReportSummary) =>
    fin(r.layer1_store_health.operating_expenses) + fin(r.layer2_owner_wallet.total_withdrawals);
  if (!anterior || salidas(anterior) <= 0) return { operativos: [], retiros: [] };

  const minimo = salidas(actual) * UMBRALES.gastoRevisarPeso;
  const medir = (rubro: string, a: number, p: number): DesvioGasto[] => {
    const [act, previo] = [fin(a), fin(p)];
    const aumento = act - previo;
    const alzaPct = previo > 0 ? (aumento / previo) * 100 : null;
    const desviado = aumento > 0 && aumento >= minimo && (alzaPct === null || alzaPct >= UMBRALES.gastosSubenPct);
    return desviado ? [{ rubro, actual: act, previo, aumento, alzaPct }] : [];
  };
  const [a1, p1] = [actual.layer1_store_health, anterior.layer1_store_health];
  const [a2, p2] = [actual.layer2_owner_wallet, anterior.layer2_owner_wallet];
  const porAumento = (a: DesvioGasto, b: DesvioGasto) => b.aumento - a.aumento;
  return {
    operativos: [
      ...medir("Gastos del local", a1.store_expenses, p1.store_expenses),
      ...medir("Otros", a1.other_expenses, p1.other_expenses),
    ].sort(porAumento),
    retiros: [
      ...medir("Retiros", a2.cash_draws, p2.cash_draws),
      ...medir("Autoconsumo", a2.self_consumption_at_cost, p2.self_consumption_at_cost),
    ].sort(porAumento),
  };
}

function insightsBilletera(e: EntradaMotor): AgentInsight[] {
  const out: AgentInsight[] = [];
  const l2 = e.reporte.layer2_owner_wallet;
  const utilidad = fin(l2.available_profit);
  const retiros = fin(l2.total_withdrawals);
  const { excedente, aporteIdeal } = cajaLibreFinal(e.reporte, e.mesesReserva);
  const deficit = Math.max(0, -excedente);

  // Un negocio sin movimiento también sale "red" en el RPC: sin déficit real
  // (al menos un peso) no hay nada que alertar.
  if (l2.traffic_light === "red" && deficit >= 1) {
    const causa =
      retiros <= 0
        ? `El local perdió ${pesos(-utilidad)} en los últimos 30 días.`
        : utilidad > 0
          ? `Retiraste ${pesos(retiros)} y el local ganó ${pesos(utilidad)} en los últimos 30 días.`
          : `El local no dejó utilidad en los últimos 30 días y aun así salieron ${pesos(retiros)} en retiros.`;
    out.push(
      crear(e, {
        dedupeKey: "billetera:rojo",
        category: "billetera",
        severity: "critical",
        severityScore: deficit,
        repetirTrasDias: 1,
        title: `Tu billetera está en rojo: faltan ${pesos(deficit)}`,
        message: `${causa} ${retiros > 0 ? "Conviene frenar los retiros y el autoconsumo." : "Revisa ventas y gastos."}${notaEstimado(e.reporte)}`,
        actionType: "open_reports",
      }),
    );
  } else if (utilidad > 0 && retiros / utilidad >= UMBRALES.billeteraCerca) {
    out.push(
      crear(e, {
        dedupeKey: "billetera:cerca",
        category: "billetera",
        severity: "warning",
        severityScore: (retiros / utilidad) * 100,
        repetirTrasDias: 3,
        title: "Tus retiros se acercan al límite",
        message: `Ya usaste el ${Math.floor((retiros / utilidad) * 100)} % de la utilidad de los últimos 30 días. Te quedan ${pesos(excedente)} antes de pasar a rojo.${notaEstimado(e.reporte)}`,
        actionType: "open_reports",
      }),
    );
  } else if (aporteIdeal > 0 && excedente >= aporteIdeal) {
    // No hay un saldo de reserva guardado: se habla del aporte, no de la meta total.
    out.push(
      crear(e, {
        dedupeKey: "billetera:reserva",
        category: "billetera",
        severity: "positive",
        severityScore: 0,
        repetirTrasDias: 30,
        title: "Te alcanza para el aporte al fondo de reserva",
        message: `Lo que sobró en los últimos 30 días cubre el aporte sugerido de ${pesos(aporteIdeal)}. Es buen momento para apartarlo.`,
        actionType: "open_reports",
      }),
    );
  }

  // Gasto atípico de HOY. Un pago parecido en los 60 días previos (arriendo,
  // nómina) lo vuelve habitual, por grande que sea.
  const gastos = e.gastos ?? [];
  const previos = gastos.filter((g) => g.fecha < e.hoy);
  const tipico = mediana(previos.map((g) => g.monto));
  const atipico =
    previos.length >= 4
      ? gastos
          .filter(
            (g) =>
              g.fecha === e.hoy &&
              g.monto > tipico * UMBRALES.gastoVecesMediana &&
              g.monto >= Math.max(0, utilidad) * UMBRALES.gastoPctUtilidad &&
              !previos.some((p) => Math.abs(p.monto - g.monto) <= g.monto * 0.2),
          )
          .sort((a, b) => b.monto - a.monto)[0]
      : undefined;
  if (atipico) {
    out.push(
      crear(e, {
        dedupeKey: `gasto:${atipico.id}`,
        category: "billetera",
        severity: "critical",
        severityScore: atipico.monto,
        repetirTrasDias: 60,
        title: `Gasto fuera de lo normal: ${pesos(atipico.monto)}`,
        message: `Hoy se registró ${atipico.descripcion ? `"${recortar(atipico.descripcion, 80)}"` : "un gasto del local"} por ${pesos(atipico.monto)}. Lo habitual es cerca de ${pesos(tipico)}. Revisa que el monto esté bien.`,
        actionType: "open_reports",
      }),
    );
  }

  const gastoAct = fin(e.reporte.layer1_store_health.operating_expenses);
  const gastoPrev = fin(e.anterior?.layer1_store_health.operating_expenses);
  const alza = gastoPrev > 0 ? ((gastoAct - gastoPrev) / gastoPrev) * 100 : 0;
  const suben = alza >= UMBRALES.gastosSubenPct;
  // Si la billetera ya avisó por los retiros, no se repiten aquí.
  const retirosAvisados = retiros > 0 && out.some((i) => i.dedupeKey === "billetera:rojo" || i.dedupeKey === "billetera:cerca");
  const revisar = gastosPorRevisar(e.reporte, e.anterior);
  const desvios = [...revisar.operativos, ...(retirosAvisados ? [] : revisar.retiros)].sort(
    (a, b) => b.aumento - a.aumento,
  );
  if (suben || desvios.length > 0) {
    const d = desvios[0];
    const total = suben ? `Van ${pesos(gastoAct)} en los últimos 30 días, frente a ${pesos(gastoPrev)} en los 30 anteriores.` : "";
    const detalle =
      desvios.length > 0
        ? `Para revisar, frente a los 30 días anteriores: ${desvios
            .map((x) => `${x.rubro}, ${pesos(x.actual)} (antes ${pesos(x.previo)})`)
            .join("; ")}. Volver a ese nivel te dejaría ${pesos(desvios.reduce((n, x) => n + x.aumento, 0))} más después de gastos y retiros.`
        : "";
    out.push(
      crear(e, {
        dedupeKey: "gastos:suben",
        category: "billetera",
        severity: "warning",
        severityScore: Math.max(alza, ...desvios.map((x) => x.alzaPct ?? 100)),
        repetirTrasDias: 7,
        title: suben
          ? `Los gastos del local subieron ${Math.round(alza)} %`
          : desvios.length > 1
            ? `Revisa ${desvios.length} salidas de dinero que subieron`
            : `Revisa ${d.rubro}: ${d.alzaPct === null ? `van ${pesos(d.actual)} y antes no había` : `subió ${Math.round(d.alzaPct)} %`}`,
        message: [total, detalle].filter(Boolean).join(" "),
        actionType: "open_reports",
      }),
    );
  }
  return out;
}

// ── Calidad de datos ─────────────────────────────────────────────────────────

function insightsCostos(e: EntradaMotor): AgentInsight[] {
  const out: AgentInsight[] = [];
  const estimado = fin(e.reporte.cogs_coverage.estimated_pct);
  if (estimado >= UMBRALES.costosEstimadosPct) {
    out.push(
      crear(e, {
        dedupeKey: "costos:estimados",
        category: "costos",
        severity: "warning",
        severityScore: estimado,
        repetirTrasDias: 7,
        title: `El ${Math.round(estimado)} % de tus costos es estimado`,
        message: "Tu utilidad real puede ser distinta a la que ves. Completa los costos que faltan para tener cifras confiables.",
        actionType: "open_complete_costs",
      }),
    );
  }

  const lider = e.reporte.top_products[0];
  if (lider?.is_common) {
    out.push(
      crear(e, {
        dedupeKey: "costos:varios",
        category: "costos",
        severity: "warning",
        severityScore: fin(lider.units),
        repetirTrasDias: 14,
        title: `"${recortar(lider.name, 60)}" es lo que más vendes`,
        message: `Suma ${pesos(lider.revenue)} en 30 días sin saber qué producto es. Crea en Inventario los que más se repiten para conocer su costo y su rotación.`,
        actionType: "open_reports",
      }),
    );
  }
  return out;
}

// ── Punto de equilibrio ──────────────────────────────────────────────────────

/** Entradas reales del simulador: las mismas que precarga la vista de Reportes. */
function simulacionReal(r: FinancialReportSummary) {
  const base = baseDesdeReporte(r);
  return { entradas: base.inputs, estimado: base.estimado, resultado: calcularSimulacion(base.inputs) };
}

/**
 * Venta diaria de equilibrio con el margen del periodo. Null sin gastos, sin
 * ventas (el margen sería el de respaldo, no uno real) o sin ganancia.
 */
function metaDiaria(r: FinancialReportSummary): number | null {
  const { entradas, estimado, resultado } = simulacionReal(r);
  const diario = fin(resultado.equilibrioDiario);
  return entradas.gastosFijosMes > 0 && !estimado.ventaDiaria && diario > 0 ? diario : null;
}

export interface CoberturaMes {
  /** Ventas de un mes completo que cubren los gastos: gastos / margen. */
  ventasRequeridas: number;
  /** Ventas que faltan desde hoy, descontando la ganancia bruta ya lograda. */
  ventasFaltantes: number;
  /** Días de calendario que quedan en el mes, contando hoy. */
  diasRestantes: number;
  /** Venta diaria necesaria desde hoy para cubrir el mes. */
  diariaNecesaria: number;
  margenPct: number;
  /** true si alguna parte del costo del periodo es estimada. */
  estimado: boolean;
}

/**
 * Ventas necesarias para cubrir los gastos del mes con el margen de los últimos
 * 30 días. Null sin gastos, sin ventas o con margen <= 0: no hay cifra honesta.
 */
export function coberturaMes(
  r: FinancialReportSummary,
  mes: FinancialReportSummary,
  hoy: ISODate,
): CoberturaMes | null {
  const diario = metaDiaria(r);
  if (diario === null) return null;
  const { entradas, estimado } = simulacionReal(r);
  const [anio, nMes, dia] = hoy.split("-").map(Number);
  const diasRestantes = new Date(Date.UTC(anio, nMes, 0)).getUTCDate() - dia + 1;
  const porGanar = Math.max(0, entradas.gastosFijosMes - fin(mes.layer1_store_health.gross_profit));
  const ventasFaltantes = porGanar / (entradas.margenPct / 100);
  return {
    ventasRequeridas: diario * DIAS_MES,
    ventasFaltantes,
    diasRestantes,
    diariaNecesaria: ventasFaltantes / diasRestantes,
    margenPct: entradas.margenPct,
    estimado: estimado.margenPct,
  };
}

const porcentaje = (n: number): string => `${String(Number(fin(n).toFixed(1))).replace(".", ",")} %`;

function insightsEquilibrio(e: EntradaMotor): AgentInsight[] {
  const { entradas, estimado, resultado } = simulacionReal(e.reporte);
  const gastos = entradas.gastosFijosMes;
  if (gastos > 0 && !estimado.ventaDiaria && !resultado.margenValido) {
    return [
      crear(e, {
        dedupeKey: "equilibrio:sin-margen",
        category: "equilibrio",
        severity: "warning",
        repetirTrasDias: 7,
        title: "No se puede calcular cuánto vender para cubrir los gastos",
        message: `Según los costos registrados, tus ventas de los últimos 30 días no dejaron ganancia bruta. Puede haber datos incompletos: revisa los costos y precios de tus productos.${notaEstimado(e.reporte, 0)}`,
        actionType: estimado.margenPct ? "open_complete_costs" : "open_reports",
      }),
    ];
  }
  const diario = metaDiaria(e.reporte);
  if (diario === null) return [];
  const cobertura = e.mes ? coberturaMes(e.reporte, e.mes, e.hoy) : null;
  const nota = notaEstimado(e.reporte, 0);
  const conMargen = cobertura
    ? ` con tu margen ${cobertura.estimado ? "estimado" : "real"} de ${porcentaje(cobertura.margenPct)}`
    : "";

  const ganado = fin(e.mes?.layer1_store_health.gross_profit);
  const mesKey = e.hoy.slice(0, 7);
  if (e.mes && ganado >= gastos) {
    return [
      crear(e, {
        dedupeKey: `equilibrio:logrado:${mesKey}`,
        category: "equilibrio",
        severity: "positive",
        repetirTrasDias: 31,
        title: "Ya alcanzaste el punto de equilibrio del mes",
        message: `La ganancia bruta del mes (${pesos(ganado)}) ya cubre los gastos de los últimos 30 días (${pesos(gastos)}). Lo que vendas desde hoy deja utilidad.${nota}`,
        actionType: "open_reports",
      }),
    ];
  }
  if (e.mes && ganado >= gastos * UMBRALES.equilibrioCerca) {
    return [
      crear(e, {
        dedupeKey: `equilibrio:cerca:${mesKey}`,
        category: "equilibrio",
        severity: "positive",
        repetirTrasDias: 31,
        title: "Estás por alcanzar el punto de equilibrio",
        message: `Te faltan ${pesos(gastos - ganado)} de ganancia bruta este mes para cubrir ${pesos(gastos)}, los gastos de los últimos 30 días${cobertura ? `: unos ${pesos(cobertura.ventasFaltantes)} en ventas${conMargen}` : ""}.${nota}`,
        actionType: "open_reports",
      }),
    ];
  }

  // Últimos 7 días COMPLETOS: hoy va a medias y siempre parecería bajo.
  const desde = desplazarDia(e.hoy, -7);
  const semana = e.reporte.daily_series.filter((d) => d.date >= desde && d.date < e.hoy);
  const promedio = semana.reduce((s, d) => s + fin(d.revenue), 0) / Math.max(1, semana.length);
  const necesaria = cobertura?.diariaNecesaria ?? 0;
  const objetivo = Math.max(diario, necesaria);
  if (semana.length === 7 && promedio < objetivo) {
    const ritmo = `En los últimos 7 días vendiste ${pesos(promedio)} diarios en promedio.`;
    const message = cobertura
      ? `${ritmo} Cubrir ${pesos(gastos)} de gastos pide ${pesos(cobertura.ventasRequeridas)} en ventas al mes${conMargen}. Este mes faltan ${pesos(cobertura.ventasFaltantes)}: ${pesos(necesaria)} diarios, ${cobertura.diasRestantes === 1 ? "solo queda hoy" : `en los ${cobertura.diasRestantes} días que quedan contando hoy`}.${
          promedio >= necesaria ? ` A tu ritmo alcanzas este mes, pero sigues bajo el equilibrio de ${pesos(diario)} al día.` : ""
        }`
      : `${ritmo} Necesitas ${pesos(diario)} al día para cubrir los gastos del local.`;
    return [
      crear(e, {
        dedupeKey: "equilibrio:debajo",
        category: "equilibrio",
        severity: "warning",
        severityScore: ((objetivo - promedio) / objetivo) * 100,
        repetirTrasDias: 7,
        title:
          promedio < diario
            ? "Estás vendiendo por debajo del punto de equilibrio"
            : "A este ritmo no cubres los gastos del mes",
        message: `${message}${nota}`,
        actionType: "open_reports",
      }),
    ];
  }
  return [];
}

// ── API del motor ────────────────────────────────────────────────────────────

const ORDEN_SEVERIDAD: Record<Severidad, number> = { critical: 0, warning: 1, positive: 2 };

export function compararSeveridad(a: Severidad, b: Severidad): number {
  return ORDEN_SEVERIDAD[a] - ORDEN_SEVERIDAD[b];
}

/** Alertas individuales para la campana, de la más a la menos grave. */
export function generarInsights(
  e: EntradaMotor,
  pref: Preferencias = PREFERENCIAS_POR_DEFECTO,
): AgentInsight[] {
  return [
    ...(pref.billetera ? insightsBilletera(e) : []),
    ...(pref.compras ? insightsCompras(e) : []),
    ...(pref.equilibrio ? insightsEquilibrio(e) : []),
    ...(pref.costos ? insightsCostos(e) : []),
  ].sort((a, b) => compararSeveridad(a.severity, b.severity));
}

/**
 * Resumen de la mañana. Devuelve null si no hay nada que HACER: productos
 * quietos, por sí solos, no justifican una push.
 */
export function generarResumenManana(
  e: EntradaMotor,
  pref: Preferencias = PREFERENCIAS_POR_DEFECTO,
): AgentInsight | null {
  if (!pref.compras) return null;
  const { comprar, noComprar, revisar }: ClasificacionCompras = e.rotacion
    ? clasificarCompras(e.rotacion, e.hoy)
    : { comprar: [], noComprar: [], revisar: [] };
  const demoradas = ordenesDemoradas(e.ordenes ?? [], e.hoy);
  const quietosEnOrden = noComprar.filter((p) => p.enOrden > 0);
  // Los negativos van primero en la lista, para que el recorte nunca los esconda.
  const negativos = [...revisar, ...comprar].filter((p) => p.stock < 0).sort((a, b) => a.stock - b.stock);
  const bajos = revisar.filter((p) => p.stock >= 0);
  if (comprar.length + revisar.length + demoradas.length + quietosEnOrden.length === 0) return null;

  const partes: string[] = [];
  if (comprar.length > 0) {
    partes.push(
      `te conviene reponer ${plural(comprar.length, "producto", "productos")} de alta rotación${
        noComprar.length > 0 ? ` y evitar ${noComprar.length} que no se ${noComprar.length === 1 ? "está" : "están"} vendiendo` : ""
      }`,
    );
  } else if (quietosEnOrden.length > 0) {
    partes.push(
      `revisa ${plural(quietosEnOrden.length, "producto pedido que no se está vendiendo", "productos pedidos que no se están vendiendo")}`,
    );
  }
  if (negativos.length > 0) {
    const n = negativos[0];
    partes.push(
      `cuadra ${plural(negativos.length, "producto", "productos")} con stock negativo (${
        negativos.length > 1 ? "el mayor: " : ""
      }${recortar(n.nombre, 60)}, ${unidades(n.stock)})`,
    );
  }
  if (bajos.length > 0) partes.push(`tienes ${plural(bajos.length, "producto", "productos")} por debajo del mínimo`);
  if (demoradas.length > 0) partes.push(`tienes ${plural(demoradas.length, "orden demorada", "órdenes demoradas")}`);
  const ultima = partes.pop();
  const texto = partes.length > 0 ? `${partes.join(", ")} y ${ultima}` : ultima;

  const diario = pref.equilibrio ? metaDiaria(e.reporte) : null;
  const meta =
    diario !== null ? ` Meta de hoy: vender al menos ${pesos(diario)}.${notaEstimado(e.reporte)}` : "";

  const lista: ProductoSugerido[] = [
    ...negativos,
    ...comprar.filter((p) => p.stock >= 0),
    ...bajos,
    ...(comprar.length > 0 ? [] : quietosEnOrden),
  ];
  const ids = (ps: readonly ProductoSugerido[]) => ps.map((p) => p.id).sort().join(",");
  return crear(e, {
    dedupeKey: "resumen:manana",
    category: "resumen",
    severity: "warning",
    repetirTrasDias: 1,
    title: "Tus compras de hoy",
    message: `Hoy ${texto}.${meta}`,
    actionType: comprar.length > 0 ? "open_new_order" : "open_purchases",
    actionPayload: {
      productos: aLista(lista),
      total: lista.length,
      huella: resumirTexto(
        `${ids(comprar)}|${ids(quietosEnOrden)}|${demoradas.map((o) => o.folio).sort().join(",")}${revisar.length > 0 ? `|${ids(revisar)}` : ""}`,
      ),
    },
  });
}

/** FNV-1a de 32 bits: huella corta y estable, sin pretensión criptográfica. */
function resumirTexto(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Resumen de cierre. Null si hoy no hubo ventas ni gastos. */
export function generarResumenCierre(
  e: EntradaMotor,
  pref: Preferencias = PREFERENCIAS_POR_DEFECTO,
): AgentInsight | null {
  const dia = e.reporte.daily_series.find((d) => d.date === e.hoy);
  if (!dia || (fin(dia.sales_count) <= 0 && fin(dia.operating_expenses) <= 0)) return null;

  const utilidadDia = fin(dia.gross_profit) - fin(dia.operating_expenses);
  const partes = [
    dia.sales_count > 0
      ? `Vendiste ${pesos(dia.revenue)} en ${plural(dia.sales_count, "venta", "ventas")}.`
      : "Hoy no hubo ventas.",
    utilidadDia >= 0
      ? `Utilidad estimada del día: ${pesos(utilidadDia)}.`
      : `Hoy los costos y gastos superaron las ventas en ${pesos(-utilidadDia)}.`,
  ];

  let severity: Severidad = utilidadDia >= 0 ? "positive" : "warning";
  if (pref.billetera) {
    const { excedente, cajaLibre } = cajaLibreFinal(e.reporte, e.mesesReserva);
    if (excedente < 0) {
      severity = "warning";
      partes.push(`Hoy no conviene retirar: en los últimos 30 días faltan ${pesos(-excedente)}.`);
    } else if (Math.round(cajaLibre) > 0) {
      partes.push(`Según los últimos 30 días, puedes retirar hasta ${pesos(cajaLibre)}. Confirma antes que esté en caja.`);
    } else {
      partes.push("Por ahora no hay caja libre para retirar.");
    }
  }
  if (pref.equilibrio) {
    const diario = metaDiaria(e.reporte);
    if (diario !== null) {
      partes.push(
        dia.revenue >= diario
          ? "Superaste el punto de equilibrio diario."
          : `Faltaron ${pesos(diario - dia.revenue)} para el punto de equilibrio diario.`,
      );
    }
  }

  return crear(e, {
    dedupeKey: "resumen:cierre",
    category: "resumen",
    severity,
    repetirTrasDias: 1,
    title: "Así cerró tu día",
    message: `${partes.join(" ")}${pref.billetera || pref.equilibrio ? notaEstimado(e.reporte) : ""}`,
    actionType: "open_reports",
  });
}

// ── Acciones ─────────────────────────────────────────────────────────────────

/** Ruta interna y texto del botón de cada acción (campana y clic en la push). */
export const ACCIONES: Record<Exclude<TipoAccion, "none">, { ruta: string; etiqueta: string }> = {
  open_reports: { ruta: "/reportes", etiqueta: "Ver Reportes" },
  open_complete_costs: { ruta: "/reportes?accion=costos", etiqueta: "Completar costos" },
  open_purchases: { ruta: "/compras", etiqueta: "Ir a Compras" },
  open_new_order: { ruta: "/compras?accion=nueva-orden", etiqueta: "Nueva orden" },
  open_common_purchase: { ruta: "/compras?accion=compra-comun", etiqueta: "Compra común" },
};
