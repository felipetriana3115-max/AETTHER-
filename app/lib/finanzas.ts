/**
 * Finanzas — salidas de caja, autoconsumo a costo y reporte en dos capas.
 *
 * Fuente de verdad: `supabase/2027-01-finanzas-salidas-autoconsumo.sql`.
 *
 *   · `cash_expenses`      → salidas registradas (RLS por empresa). El
 *     autoconsumo NO se inserta directo: va por `record_self_consumption`, que
 *     valida stock, lo descuenta y registra la salida en UNA transacción.
 *   · `financial_settings` → objetivos del dueño (sin fila = valores por defecto).
 *   · `get_financial_report_summary` → JSON con serie diaria, prelación COGS,
 *     Capa 1 (salud del negocio), Capa 2 (billetera del dueño) y operativas.
 *
 * AISLAMIENTO: la empresa de la sesión se resuelve aquí solo para pasarla como
 * `p_tenant_id`; el servidor revalida SIEMPRE que `auth.uid()` pertenezca a ella.
 *
 * ERRORES: toda función lanza `FinanzasError` con un `kind` estable para que la
 * UI decida qué mostrar sin parsear mensajes de Postgres.
 */

import type { PostgrestError } from "@supabase/supabase-js";
import { supabase, getEmpresaIdActiva } from "./auth";
import { hoyNegocioISO } from "./analitica-ventas";
import { normalizarCodigoBarras } from "./codigo-barras";

// ── Tipos de dominio ─────────────────────────────────────────────────────────

export const CASH_EXPENSE_CATEGORIES = [
  "inventory",
  "store_expense",
  "owner_draw",
  "self_consumption",
  "other",
] as const;
export type CashExpenseCategory = (typeof CASH_EXPENSE_CATEGORIES)[number];

/** Categorías que se pueden registrar directo (el autoconsumo va por RPC). */
export type ManualCashExpenseCategory = Exclude<CashExpenseCategory, "self_consumption">;

export type CashExpenseSource = "manual" | "voice";
export type CostBasis = "exact" | "category_estimated" | "tenant_estimated";

/** Fecha de negocio `YYYY-MM-DD` (America/Bogota). */
export type ISODate = string;

export interface CashExpense {
  id: string;
  empresaId: string;
  category: CashExpenseCategory;
  amount: number;
  source: CashExpenseSource;
  expenseDate: ISODate;
  description: string | null;
  productId: string | null;
  productName: string | null;
  quantity: number | null;
  unitCost: number | null;
  costBasis: CostBasis | null;
  createdBy: string | null;
  createdAt: string;
}

export interface NewCashExpense {
  category: ManualCashExpenseCategory;
  amount: number;
  expenseDate?: ISODate;
  description?: string;
  source?: CashExpenseSource;
}

export interface FinancialSettings {
  ownerSalaryTarget: number;
  reserveFundMonths: number;
  defaultGrossMarginPct: number;
}

export const DEFAULT_FINANCIAL_SETTINGS: Readonly<FinancialSettings> = {
  ownerSalaryTarget: 0,
  reserveFundMonths: 2,
  defaultGrossMarginPct: 25,
};

/** Meses en que se propone construir el fondo de reserva (Capa 2 y PDF). */
export const MESES_CONSTRUCCION_RESERVA = 6;

export interface SelfConsumptionInput {
  productId: string;
  quantity: number;
  description?: string;
  expenseDate?: ISODate;
  source?: CashExpenseSource;
  /** Clave de idempotencia: reusar la misma en un reintento evita doble descuento. */
  clientUuid?: string;
}

export type SelfConsumptionResult =
  | { duplicated: true; expenseId: string }
  | {
      duplicated: false;
      expenseId: string;
      productId: string;
      productName: string;
      quantity: number;
      unitCost: number;
      amount: number;
      costBasis: CostBasis;
      expenseDate: ISODate;
      stockRemaining: number;
    };

// ── Tipos del reporte (espejo exacto del jsonb del RPC, versión 1) ───────────

export interface DailyPoint {
  date: ISODate;
  revenue: number;
  cogs: number;
  gross_profit: number;
  operating_expenses: number;
  owner_withdrawals: number;
  inventory_purchases: number;
  sales_count: number;
}

export interface CogsCoverage {
  cogs_total: number;
  exact: number;
  category_estimated: number;
  tenant_estimated: number;
  /** null cuando no hubo COGS (evita dividir por cero). */
  exact_pct: number | null;
  estimated_pct: number | null;
  revenue_exact_pct: number | null;
  lines_exact: number;
  lines_category_estimated: number;
  lines_tenant_estimated: number;
  sales_without_lines: number;
  sales_without_lines_amount: number;
}

export interface StoreHealthLayer {
  net_revenue: number;
  cogs: number;
  gross_profit: number;
  gross_margin_pct: number | null;
  store_expenses: number;
  other_expenses: number;
  operating_expenses: number;
  operating_profit: number;
  operating_margin_pct: number | null;
  /** Flujo de caja (compras pagadas). NO forma parte del COGS. */
  inventory_purchases_cash: number;
}

export type TrafficLight = "green" | "red";
export type TrafficLightReason = "ok" | "no_profit" | "withdrawals_exceed_profit";

export interface OwnerWalletLayer {
  cash_draws: number;
  self_consumption_at_cost: number;
  total_withdrawals: number;
  available_profit: number;
  surplus_after_withdrawals: number;
  salary_target_monthly: number;
  salary_target_period: number;
  salary_coverage_pct: number | null;
  traffic_light: TrafficLight;
  traffic_light_reason: TrafficLightReason;
  reserve_fund: {
    months: number;
    avg_monthly_operating_expenses: number;
    target: number;
    suggested_contribution: number;
  };
}

export interface TopProduct {
  /** null en artículos comunes o productos ya no presentes en el catálogo. */
  product_id: string | null;
  name: string;
  is_common: boolean;
  units: number;
  revenue: number;
  cogs: number;
  gross_profit: number;
}

export interface OperationalMetrics {
  sales_count: number;
  avg_ticket: number | null;
  units_sold: number;
  refunded_amount: number;
  revenue_by_payment_method: Record<string, number>;
  inventory_value_at_cost: number;
  inventory_turnover: number | null;
  products_below_minimum: number;
}

export interface FinancialReportSummary {
  version: 1;
  meta: {
    tenant_id: string;
    start_date: ISODate;
    end_date: ISODate;
    days: number;
    range_inverted: boolean;
    series_start: ISODate;
    generated_at: string;
    settings: {
      owner_salary_target: number;
      reserve_fund_months: number;
      default_gross_margin_pct: number;
    };
  };
  daily_series: DailyPoint[];
  cogs_coverage: CogsCoverage;
  layer1_store_health: StoreHealthLayer;
  layer2_owner_wallet: OwnerWalletLayer;
  top_products: TopProduct[];
  operational: OperationalMetrics;
}

// ── Errores ──────────────────────────────────────────────────────────────────

export type FinanzasErrorKind =
  | "unauthenticated"
  | "forbidden"
  | "invalid_input"
  | "insufficient_stock"
  | "not_found"
  | "migration_missing"
  | "network"
  | "unexpected_response"
  | "unknown";

export class FinanzasError extends Error {
  readonly kind: FinanzasErrorKind;
  readonly pgCode: string | null;

  constructor(kind: FinanzasErrorKind, message: string, pgCode: string | null = null) {
    super(message);
    this.name = "FinanzasError";
    this.kind = kind;
    this.pgCode = pgCode;
  }
}

function kindFromPgCode(code: string | undefined): FinanzasErrorKind {
  switch (code) {
    case "42501":
      return "forbidden";
    case "22023":
    case "23514": // check_violation
    case "22P02": // invalid_text_representation (uuid/fecha mal formados)
      return "invalid_input";
    case "P0001":
      return "insufficient_stock";
    case "P0002":
      return "not_found";
    case "42883": // función inexistente
    case "42P01": // tabla inexistente
    case "42703": // columna inexistente
    case "PGRST202": // PostgREST: función no encontrada en el schema cache
    case "PGRST205": // PostgREST: tabla no encontrada en el schema cache
      return "migration_missing";
    default:
      return "unknown";
  }
}

function fromPostgrest(error: PostgrestError, contexto: string): FinanzasError {
  // supabase-js reporta fallos de red como error sin `code` y mensaje "Failed to fetch".
  if (!error.code && /fetch|network/i.test(error.message)) {
    return new FinanzasError("network", `${contexto}: sin conexión con el servidor.`);
  }
  const kind = kindFromPgCode(error.code);
  const detalle =
    kind === "migration_missing"
      ? "falta aplicar 2027-01-finanzas-salidas-autoconsumo.sql en Supabase."
      : error.message;
  return new FinanzasError(kind, `${contexto}: ${detalle}`, error.code ?? null);
}

async function requireEmpresaId(): Promise<string> {
  const empresaId = await getEmpresaIdActiva();
  if (!empresaId) {
    throw new FinanzasError("unauthenticated", "No hay una empresa activa en la sesión.");
  }
  return empresaId;
}

// ── Validación local (el servidor revalida todo) ─────────────────────────────

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertIsoDate(value: string, campo: string): void {
  if (!ISO_DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new FinanzasError("invalid_input", `${campo} debe tener formato YYYY-MM-DD.`);
  }
}

function assertMontoPositivo(value: number, campo: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new FinanzasError("invalid_input", `${campo} debe ser un número mayor que cero.`);
  }
}

// ── Parsers de filas (unknown → tipos estrictos) ─────────────────────────────

type Row = Record<string, unknown>;

function isRow(v: unknown): v is Row {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isCategory(v: unknown): v is CashExpenseCategory {
  return typeof v === "string" && (CASH_EXPENSE_CATEGORIES as readonly string[]).includes(v);
}

function isCostBasis(v: unknown): v is CostBasis {
  return v === "exact" || v === "category_estimated" || v === "tenant_estimated";
}

function parseCashExpense(r: unknown): CashExpense {
  if (!isRow(r)) throw new FinanzasError("unexpected_response", "Fila de salida inválida.");
  const id = str(r.id);
  const empresaId = str(r.empresa_id);
  const amount = num(r.amount);
  const expenseDate = str(r.expense_date);
  const createdAt = str(r.created_at);
  if (!id || !empresaId || amount === null || !expenseDate || !createdAt || !isCategory(r.category)) {
    throw new FinanzasError("unexpected_response", "Fila de salida incompleta.");
  }
  return {
    id,
    empresaId,
    category: r.category,
    amount,
    source: r.source === "voice" ? "voice" : "manual",
    expenseDate,
    description: str(r.description),
    productId: str(r.product_id),
    productName: str(r.product_name),
    quantity: num(r.quantity),
    unitCost: num(r.unit_cost),
    costBasis: isCostBasis(r.cost_basis) ? r.cost_basis : null,
    createdBy: str(r.created_by),
    createdAt,
  };
}

const CASH_EXPENSE_COLUMNS =
  "id, empresa_id, category, amount, source, expense_date, description, product_id, " +
  "product_name, quantity, unit_cost, cost_basis, created_by, created_at";

// ── API: salidas de caja ─────────────────────────────────────────────────────

/** Lista las salidas de la empresa activa en un rango (incluye ambos extremos). */
export async function listCashExpenses(startDate: ISODate, endDate: ISODate): Promise<CashExpense[]> {
  assertIsoDate(startDate, "Fecha inicial");
  assertIsoDate(endDate, "Fecha final");
  const [desde, hasta] = startDate <= endDate ? [startDate, endDate] : [endDate, startDate];
  const empresaId = await requireEmpresaId();

  const { data, error } = await supabase
    .from("cash_expenses")
    .select(CASH_EXPENSE_COLUMNS)
    .eq("empresa_id", empresaId)
    .gte("expense_date", desde)
    .lte("expense_date", hasta)
    .order("expense_date", { ascending: false })
    .order("created_at", { ascending: false })
    .range(0, 999);

  if (error) throw fromPostgrest(error, "No se pudieron cargar las salidas");
  return (data ?? []).map(parseCashExpense);
}

/** Registra una salida (cualquier categoría salvo autoconsumo). */
export async function createCashExpense(input: NewCashExpense): Promise<CashExpense> {
  if ((input.category as string) === "self_consumption") {
    throw new FinanzasError("invalid_input", "El autoconsumo se registra con recordSelfConsumption.");
  }
  assertMontoPositivo(input.amount, "El monto");
  const expenseDate = input.expenseDate ?? hoyNegocioISO();
  assertIsoDate(expenseDate, "La fecha");
  const descripcion = input.description?.trim() ?? "";
  if (descripcion.length > 500) {
    throw new FinanzasError("invalid_input", "La descripción supera 500 caracteres.");
  }
  await requireEmpresaId();

  // empresa_id y created_by los fija el servidor (DEFAULT + WITH CHECK de RLS).
  const { data, error } = await supabase
    .from("cash_expenses")
    .insert({
      category: input.category,
      amount: Math.round(input.amount * 100) / 100,
      expense_date: expenseDate,
      description: descripcion || null,
      source: input.source ?? "manual",
    })
    .select(CASH_EXPENSE_COLUMNS)
    .single();

  if (error) throw fromPostgrest(error, "No se pudo registrar la salida");
  return parseCashExpense(data);
}

/** Borra una salida (solo admin; el autoconsumo no se puede borrar). */
export async function deleteCashExpense(id: string): Promise<void> {
  if (!UUID_RE.test(id)) throw new FinanzasError("invalid_input", "Id de salida inválido.");
  const empresaId = await requireEmpresaId();
  const { data, error } = await supabase
    .from("cash_expenses")
    .delete()
    .eq("id", id)
    .eq("empresa_id", empresaId)
    .select("id");
  if (error) throw fromPostgrest(error, "No se pudo borrar la salida");
  if (!data || data.length === 0) {
    // RLS no lanza error: simplemente no borra. Se informa explícitamente.
    throw new FinanzasError(
      "forbidden",
      "No se borró: no existe, es un autoconsumo o no tienes permisos de administrador.",
    );
  }
}

// ── API: autoconsumo ─────────────────────────────────────────────────────────

/**
 * Registra el autoconsumo de un producto a costo y descuenta su inventario en
 * una sola transacción. Si algo falla (stock, permisos…) no cambia nada.
 */
export async function recordSelfConsumption(input: SelfConsumptionInput): Promise<SelfConsumptionResult> {
  if (!UUID_RE.test(input.productId)) {
    throw new FinanzasError("invalid_input", "Producto inválido.");
  }
  if (!Number.isInteger(input.quantity) || input.quantity <= 0) {
    throw new FinanzasError("invalid_input", "La cantidad debe ser un entero mayor que cero.");
  }
  if (input.expenseDate) assertIsoDate(input.expenseDate, "La fecha");
  if (input.clientUuid && !UUID_RE.test(input.clientUuid)) {
    throw new FinanzasError("invalid_input", "clientUuid inválido.");
  }
  await requireEmpresaId();

  const { data, error } = await supabase.rpc("record_self_consumption", {
    p_product_id: input.productId,
    p_quantity: input.quantity,
    p_description: input.description?.trim() || null,
    p_expense_date: input.expenseDate ?? null,
    p_source: input.source ?? "manual",
    p_client_uuid: input.clientUuid ?? null,
  });
  if (error) throw fromPostgrest(error, "No se pudo registrar el autoconsumo");

  const r: unknown = data;
  if (!isRow(r) || typeof r.expense_id !== "string" || typeof r.duplicated !== "boolean") {
    throw new FinanzasError("unexpected_response", "Respuesta inesperada del autoconsumo.");
  }
  if (r.duplicated) return { duplicated: true, expenseId: r.expense_id };

  const quantity = num(r.quantity);
  const unitCost = num(r.unit_cost);
  const amount = num(r.amount);
  const stockRemaining = num(r.stock_remaining);
  const productId = str(r.product_id);
  const expenseDate = str(r.expense_date);
  if (
    quantity === null || unitCost === null || amount === null || stockRemaining === null ||
    !productId || !expenseDate || !isCostBasis(r.cost_basis)
  ) {
    throw new FinanzasError("unexpected_response", "Respuesta incompleta del autoconsumo.");
  }
  return {
    duplicated: false,
    expenseId: r.expense_id,
    productId,
    productName: str(r.product_name) ?? "",
    quantity,
    unitCost,
    amount,
    costBasis: r.cost_basis,
    expenseDate,
    stockRemaining,
  };
}

// ── API: configuración financiera ────────────────────────────────────────────

export async function getFinancialSettings(): Promise<FinancialSettings> {
  const empresaId = await requireEmpresaId();
  const { data, error } = await supabase
    .from("financial_settings")
    .select("owner_salary_target, reserve_fund_months, default_gross_margin_pct")
    .eq("empresa_id", empresaId)
    .maybeSingle();
  if (error) throw fromPostgrest(error, "No se pudo leer la configuración financiera");
  if (!isRow(data)) return { ...DEFAULT_FINANCIAL_SETTINGS };
  return {
    ownerSalaryTarget: num(data.owner_salary_target) ?? DEFAULT_FINANCIAL_SETTINGS.ownerSalaryTarget,
    reserveFundMonths: num(data.reserve_fund_months) ?? DEFAULT_FINANCIAL_SETTINGS.reserveFundMonths,
    defaultGrossMarginPct:
      num(data.default_gross_margin_pct) ?? DEFAULT_FINANCIAL_SETTINGS.defaultGrossMarginPct,
  };
}

/** Guarda la configuración (solo admin; RLS lo exige). */
export async function saveFinancialSettings(s: FinancialSettings): Promise<void> {
  if (!Number.isFinite(s.ownerSalaryTarget) || s.ownerSalaryTarget < 0) {
    throw new FinanzasError("invalid_input", "El sueldo objetivo no puede ser negativo.");
  }
  if (!Number.isInteger(s.reserveFundMonths) || s.reserveFundMonths < 0 || s.reserveFundMonths > 24) {
    throw new FinanzasError("invalid_input", "Los meses de reserva deben estar entre 0 y 24.");
  }
  if (!Number.isFinite(s.defaultGrossMarginPct) || s.defaultGrossMarginPct < 0 || s.defaultGrossMarginPct >= 100) {
    throw new FinanzasError("invalid_input", "El margen por defecto debe estar entre 0 y 99,99.");
  }
  const empresaId = await requireEmpresaId();
  const { error } = await supabase.from("financial_settings").upsert(
    {
      empresa_id: empresaId,
      owner_salary_target: s.ownerSalaryTarget,
      reserve_fund_months: s.reserveFundMonths,
      default_gross_margin_pct: s.defaultGrossMarginPct,
    },
    { onConflict: "empresa_id" },
  );
  if (error) throw fromPostgrest(error, "No se pudo guardar la configuración financiera");
}

// ── API: reporte ─────────────────────────────────────────────────────────────

/**
 * Reporte financiero de la empresa activa. Fechas `YYYY-MM-DD` en día de
 * negocio de Bogotá; si se omiten, el servidor usa los últimos 30 días. Un
 * rango invertido se normaliza en el servidor (`meta.range_inverted`).
 */
export async function getFinancialReportSummary(
  startDate?: ISODate,
  endDate?: ISODate,
): Promise<FinancialReportSummary> {
  if (startDate) assertIsoDate(startDate, "Fecha inicial");
  if (endDate) assertIsoDate(endDate, "Fecha final");
  const empresaId = await requireEmpresaId();

  const { data, error } = await supabase.rpc("get_financial_report_summary", {
    p_tenant_id: empresaId,
    p_start_date: startDate ?? null,
    p_end_date: endDate ?? null,
  });
  if (error) throw fromPostgrest(error, "No se pudo generar el reporte financiero");

  const r: unknown = data;
  if (
    !isRow(r) || r.version !== 1 || !isRow(r.meta) || !Array.isArray(r.daily_series) ||
    !isRow(r.cogs_coverage) || !isRow(r.layer1_store_health) || !isRow(r.layer2_owner_wallet) ||
    !Array.isArray(r.top_products) || !isRow(r.operational)
  ) {
    throw new FinanzasError("unexpected_response", "El reporte financiero llegó con un formato inesperado.");
  }
  return normalizarReporte(r);
}

// ── Normalización del reporte (defaults seguros: nunca NaN/Infinity/undefined) ─

/** Número finito o 0 (también convierte -0 en 0). */
function n0(v: unknown): number {
  const x = num(v);
  return x === null || x === 0 ? 0 : x;
}

function rowOf(v: unknown): Row {
  return isRow(v) ? v : {};
}

/**
 * Convierte el jsonb del RPC en tipos estrictos: cada número pasa por `num()`
 * (finito o default), cada porcentaje es `number | null` ("sin base") y cada
 * lista es un array aunque llegue nula. La UI nunca recibe NaN ni undefined.
 */
function normalizarReporte(r: Row): FinancialReportSummary {
  const meta = rowOf(r.meta);
  const settings = rowOf(meta.settings);
  const cov = rowOf(r.cogs_coverage);
  const l1 = rowOf(r.layer1_store_health);
  const l2 = rowOf(r.layer2_owner_wallet);
  const rf = rowOf(l2.reserve_fund);
  const op = rowOf(r.operational);

  const metodos: Record<string, number> = {};
  for (const [k, v] of Object.entries(rowOf(op.revenue_by_payment_method))) metodos[k] = n0(v);

  const series: DailyPoint[] = (Array.isArray(r.daily_series) ? r.daily_series : [])
    .filter(isRow)
    .map((d) => ({
      date: str(d.date) ?? "",
      revenue: n0(d.revenue),
      cogs: n0(d.cogs),
      gross_profit: n0(d.gross_profit),
      operating_expenses: n0(d.operating_expenses),
      owner_withdrawals: n0(d.owner_withdrawals),
      inventory_purchases: n0(d.inventory_purchases),
      sales_count: n0(d.sales_count),
    }))
    .filter((d) => ISO_DATE_RE.test(d.date));

  const top: TopProduct[] = (Array.isArray(r.top_products) ? r.top_products : [])
    .filter(isRow)
    .map((t) => ({
      product_id: str(t.product_id),
      name: str(t.name) ?? "Artículo",
      is_common: t.is_common === true,
      units: n0(t.units),
      revenue: n0(t.revenue),
      cogs: n0(t.cogs),
      gross_profit: n0(t.gross_profit),
    }));

  const reason = l2.traffic_light_reason;
  return {
    version: 1,
    meta: {
      tenant_id: str(meta.tenant_id) ?? "",
      start_date: str(meta.start_date) ?? "",
      end_date: str(meta.end_date) ?? "",
      days: Math.max(1, n0(meta.days)),
      range_inverted: meta.range_inverted === true,
      series_start: str(meta.series_start) ?? "",
      generated_at: str(meta.generated_at) ?? "",
      settings: {
        owner_salary_target: n0(settings.owner_salary_target),
        reserve_fund_months:
          num(settings.reserve_fund_months) ?? DEFAULT_FINANCIAL_SETTINGS.reserveFundMonths,
        default_gross_margin_pct:
          num(settings.default_gross_margin_pct) ?? DEFAULT_FINANCIAL_SETTINGS.defaultGrossMarginPct,
      },
    },
    daily_series: series,
    cogs_coverage: {
      cogs_total: n0(cov.cogs_total),
      exact: n0(cov.exact),
      category_estimated: n0(cov.category_estimated),
      tenant_estimated: n0(cov.tenant_estimated),
      exact_pct: num(cov.exact_pct),
      estimated_pct: num(cov.estimated_pct),
      revenue_exact_pct: num(cov.revenue_exact_pct),
      lines_exact: n0(cov.lines_exact),
      lines_category_estimated: n0(cov.lines_category_estimated),
      lines_tenant_estimated: n0(cov.lines_tenant_estimated),
      sales_without_lines: n0(cov.sales_without_lines),
      sales_without_lines_amount: n0(cov.sales_without_lines_amount),
    },
    layer1_store_health: {
      net_revenue: n0(l1.net_revenue),
      cogs: n0(l1.cogs),
      gross_profit: n0(l1.gross_profit),
      gross_margin_pct: num(l1.gross_margin_pct),
      store_expenses: n0(l1.store_expenses),
      other_expenses: n0(l1.other_expenses),
      operating_expenses: n0(l1.operating_expenses),
      operating_profit: n0(l1.operating_profit),
      operating_margin_pct: num(l1.operating_margin_pct),
      inventory_purchases_cash: n0(l1.inventory_purchases_cash),
    },
    layer2_owner_wallet: {
      cash_draws: n0(l2.cash_draws),
      self_consumption_at_cost: n0(l2.self_consumption_at_cost),
      total_withdrawals: n0(l2.total_withdrawals),
      available_profit: n0(l2.available_profit),
      surplus_after_withdrawals: n0(l2.surplus_after_withdrawals),
      salary_target_monthly: n0(l2.salary_target_monthly),
      salary_target_period: n0(l2.salary_target_period),
      salary_coverage_pct: num(l2.salary_coverage_pct),
      traffic_light: l2.traffic_light === "green" ? "green" : "red",
      traffic_light_reason:
        reason === "ok" || reason === "withdrawals_exceed_profit" ? reason : "no_profit",
      reserve_fund: {
        months: n0(rf.months),
        avg_monthly_operating_expenses: n0(rf.avg_monthly_operating_expenses),
        target: n0(rf.target),
        suggested_contribution: n0(rf.suggested_contribution),
      },
    },
    top_products: top,
    operational: {
      sales_count: n0(op.sales_count),
      avg_ticket: num(op.avg_ticket),
      units_sold: n0(op.units_sold),
      refunded_amount: n0(op.refunded_amount),
      revenue_by_payment_method: metodos,
      inventory_value_at_cost: n0(op.inventory_value_at_cost),
      inventory_turnover: num(op.inventory_turnover),
      products_below_minimum: n0(op.products_below_minimum),
    },
  };
}

// ── Productos para finanzas (autoconsumo y completar costos) ─────────────────

/** Producto vivo del catálogo con los campos que necesita finanzas. */
export interface ProductoFinanzas {
  id: string;
  descripcion: string;
  codigoBarras: string | null;
  precioCosto: number;
  precioVenta: number;
  stockActual: number;
}

const PRODUCTO_FIN_COLUMNS =
  "id, descripcion, codigo_barras, precio_costo, precio_venta, stock_actual";

function parseProductoFinanzas(r: unknown): ProductoFinanzas | null {
  if (!isRow(r)) return null;
  const id = str(r.id);
  if (!id) return null;
  return {
    id,
    descripcion: str(r.descripcion) ?? "Sin nombre",
    codigoBarras: str(r.codigo_barras),
    precioCosto: n0(r.precio_costo),
    precioVenta: n0(r.precio_venta),
    stockActual: n0(r.stock_actual),
  };
}

/** Escapa los comodines de ILIKE para buscar el texto literal. */
function escaparIlike(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Busca productos vivos de la empresa activa por descripción o por código de
 * barras exacto. Devuelve como máximo `limite` filas, sin duplicados.
 */
export async function buscarProductosFinanzas(termino: string, limite = 20): Promise<ProductoFinanzas[]> {
  const t = termino.trim();
  if (t.length < 2) return [];
  const empresaId = await requireEmpresaId();

  const [porCodigo, porNombre] = await Promise.all([
    supabase
      .from("productos")
      .select(PRODUCTO_FIN_COLUMNS)
      .eq("empresa_id", empresaId)
      .is("deleted_at", null)
      .eq("codigo_barras", normalizarCodigoBarras(t) ?? t)
      .limit(5),
    supabase
      .from("productos")
      .select(PRODUCTO_FIN_COLUMNS)
      .eq("empresa_id", empresaId)
      .is("deleted_at", null)
      .ilike("descripcion", `%${escaparIlike(t)}%`)
      .order("descripcion", { ascending: true })
      .limit(limite),
  ]);
  if (porCodigo.error) throw fromPostgrest(porCodigo.error, "No se pudieron buscar productos");
  if (porNombre.error) throw fromPostgrest(porNombre.error, "No se pudieron buscar productos");

  const vistos = new Set<string>();
  const out: ProductoFinanzas[] = [];
  for (const raw of [...(porCodigo.data ?? []), ...(porNombre.data ?? [])]) {
    const p = parseProductoFinanzas(raw);
    if (p && !vistos.has(p.id)) {
      vistos.add(p.id);
      out.push(p);
    }
  }
  return out.slice(0, limite);
}

/** Productos vivos SIN costo registrado (precio_costo nulo o ≤ 0). */
export async function listProductosSinCosto(
  limite = 50,
): Promise<{ items: ProductoFinanzas[]; total: number }> {
  const empresaId = await requireEmpresaId();
  const { data, error, count } = await supabase
    .from("productos")
    .select(PRODUCTO_FIN_COLUMNS, { count: "exact" })
    .eq("empresa_id", empresaId)
    .is("deleted_at", null)
    .or("precio_costo.is.null,precio_costo.lte.0")
    .order("descripcion", { ascending: true })
    .order("id", { ascending: true })
    .range(0, Math.max(0, limite - 1));
  if (error) throw fromPostgrest(error, "No se pudieron cargar los productos sin costo");
  const items = (data ?? [])
    .map(parseProductoFinanzas)
    .filter((p): p is ProductoFinanzas => p !== null);
  return { items, total: typeof count === "number" && Number.isFinite(count) ? count : items.length };
}

/**
 * Registra el costo de un producto sin tocar su precio de venta. Recalcula
 * `margen_ganancia` (markup sobre costo, igual que ProductForm) para que el
 * formulario de inventario no sugiera un precio distinto al abrirlo.
 */
export async function actualizarCostoProducto(producto: ProductoFinanzas, costo: number): Promise<void> {
  if (!UUID_RE.test(producto.id)) throw new FinanzasError("invalid_input", "Producto inválido.");
  assertMontoPositivo(costo, "El costo");
  if (producto.precioVenta > 0 && costo > producto.precioVenta) {
    throw new FinanzasError(
      "invalid_input",
      `El costo de "${producto.descripcion}" supera su precio de venta.`,
    );
  }
  const costoRed = Math.round(costo * 100) / 100;
  const margen =
    producto.precioVenta > 0 ? Math.round(((producto.precioVenta - costoRed) / costoRed) * 10000) / 100 : 0;
  const empresaId = await requireEmpresaId();
  const { data, error } = await supabase
    .from("productos")
    .update({ precio_costo: costoRed, margen_ganancia: Number.isFinite(margen) ? margen : 0 })
    .eq("id", producto.id)
    .eq("empresa_id", empresaId)
    .is("deleted_at", null)
    .select("id");
  if (error) throw fromPostgrest(error, "No se pudo guardar el costo");
  if (!data || data.length === 0) {
    // RLS no lanza error en UPDATE: simplemente no afecta filas.
    throw new FinanzasError(
      "forbidden",
      "No se guardó el costo: el producto no existe o no tienes permiso de inventario.",
    );
  }
}
