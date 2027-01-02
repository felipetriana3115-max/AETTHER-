/**
 * Informe financiero en PDF, optimizado para leerse en el celular.
 *
 * Página angosta (360 × 640 pt, proporción 9:16) a una sola columna: al
 * ajustarse al ancho de la pantalla el texto queda a tamaño legible sin hacer
 * zoom. Se genera 100 % en el cliente con `pdf-mini` (sin dependencias ni
 * servicios externos) a partir de los MISMOS datos que pinta /reportes:
 *   · `FinancialReportSummary` del RPC get_financial_report_summary (tenant
 *     activo, revalidado en el servidor).
 *   · `cash_expenses` del mismo periodo (RLS por empresa).
 *   · Snapshot del simulador, solo si el usuario lo modificó.
 */

import { PdfDoc } from "./pdf-mini";
import { formatCOP } from "./data-model";
import {
  MESES_CONSTRUCCION_RESERVA,
  type CashExpense,
  type CashExpenseCategory,
  type FinancialReportSummary,
} from "./finanzas";
import { DIAS_MES, type SimInputs, type SimResultado } from "./simulador";

// ── Formato ─────────────────────────────────────────────────────────────────

function fin(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v !== 0 ? v : 0;
}

function cop(v: number | null | undefined): string {
  const r = Math.round(fin(v));
  return formatCOP(r === 0 ? 0 : r);
}

function pct(v: number | null | undefined, dig = 1): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "—";
  return `${v.toLocaleString("es-CO", { maximumFractionDigits: dig })} %`;
}

function entero(v: number | null | undefined): string {
  return Math.round(fin(v)).toLocaleString("es-CO");
}

/** "2026-12-05" → "5 dic 2026" (sin desfase de zona: se arma en local). */
function fechaCorta(iso: string, conAnio = false): string {
  const [y, m, d] = iso.split("-").map(Number);
  if (!y || !m || !d) return iso;
  return new Date(y, m - 1, d)
    .toLocaleDateString("es-CO", { day: "numeric", month: "short", ...(conAnio ? { year: "numeric" } : {}) })
    .replace(/\./g, "");
}

const CATEGORIA_LABEL: Record<CashExpenseCategory, string> = {
  store_expense: "Gasto del local",
  other: "Otro gasto",
  owner_draw: "Retiro personal",
  self_consumption: "Autoconsumo",
  inventory: "Pago de mercancía",
};

const ORDEN_CATEGORIAS: CashExpenseCategory[] = [
  "store_expense",
  "other",
  "owner_draw",
  "self_consumption",
  "inventory",
];

/** Nombre de archivo seguro: "aether-reporte-mi-tienda-2026-12.pdf". */
export function nombreArchivoReporte(negocio: string, tenantId: string, fechaFinISO: string): string {
  const slug = negocio
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const tenant = slug || tenantId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase() || "negocio";
  const mes = /^\d{4}-\d{2}/.test(fechaFinISO) ? fechaFinISO.slice(0, 7) : "periodo";
  return `aether-reporte-${tenant}-${mes}.pdf`;
}

// ── Paleta (impresión sobre blanco) ─────────────────────────────────────────

const C = {
  texto: "#18181b",
  suave: "#52525b",
  tenue: "#a1a1aa",
  linea: "#e4e4e7",
  violeta: "#7c3aed",
  violetaFondo: "#f5f3ff",
  verde: "#059669",
  verdeFondo: "#ecfdf5",
  rojo: "#dc2626",
  rojoFondo: "#fef2f2",
  ambar: "#d97706",
  ambarFondo: "#fffbeb",
  gris: "#d4d4d8",
};

const ANCHO = 360;
const ALTO = 640;
const M = 22; // margen
const CW = ANCHO - 2 * M; // ancho útil
const PIE = 28; // reserva inferior para el pie de página

// ── Maquetación en flujo ────────────────────────────────────────────────────

class Maqueta {
  readonly doc = new PdfDoc(ANCHO, ALTO);
  y = 0;
  private readonly negocio: string;
  private readonly periodo: string;

  constructor(negocio: string, periodo: string) {
    this.negocio = negocio;
    this.periodo = periodo;
    this.encabezado();
  }

  private encabezado(): void {
    this.doc.texto(M, 18, this.doc.recortar(`Aether ERP · ${this.negocio}`, CW * 0.6, 7.5, true), {
      size: 7.5,
      bold: true,
      color: C.violeta,
    });
    this.doc.texto(ANCHO - M, 18, this.periodo, { size: 7.5, color: C.suave, align: "right" });
    this.doc.linea(M, 24, ANCHO - M, 24, C.linea, 0.6);
    this.y = 40;
  }

  /** Garantiza `h` puntos libres; si no, salta de página. */
  espacio(h: number): void {
    if (this.y + h > ALTO - PIE) {
      this.doc.nuevaPagina();
      this.encabezado();
    }
  }

  seccion(titulo: string, subtitulo?: string): void {
    this.espacio(56);
    this.y += 6;
    this.doc.rect(M, this.y - 10, 3, 13, { relleno: C.violeta });
    this.doc.texto(M + 8, this.y, titulo, { size: 12, bold: true, color: C.texto });
    this.y += 13;
    if (subtitulo) this.parrafo(subtitulo, { size: 8, color: C.suave });
    this.y += 4;
  }

  parrafo(t: string, o: { size?: number; color?: string; bold?: boolean } = {}): void {
    const size = o.size ?? 8.5;
    const lh = size * 1.35;
    for (const l of this.doc.envolver(t, CW, size, o.bold)) {
      this.espacio(lh);
      this.doc.texto(M, this.y + size * 0.8, l, { size, color: o.color ?? C.texto, bold: o.bold });
      this.y += lh;
    }
  }

  fila(label: string, valor: string, o: { bold?: boolean; color?: string; nota?: string } = {}): void {
    const size = o.bold ? 9.5 : 9;
    const notaLineas = o.nota ? this.doc.envolver(o.nota, CW, 7) : [];
    const h = 17 + notaLineas.length * 9;
    this.espacio(h);
    const base = this.y + 11;
    const wValor = this.doc.medir(valor, size, true);
    this.doc.texto(M, base, this.doc.recortar(label, CW - wValor - 10, size, o.bold), {
      size,
      bold: o.bold,
      color: C.texto,
    });
    this.doc.texto(ANCHO - M, base, valor, { size, bold: true, color: o.color ?? C.texto, align: "right" });
    let yy = base;
    for (const l of notaLineas) {
      yy += 9;
      this.doc.texto(M, yy, l, { size: 7, color: C.suave });
    }
    this.y += h;
    this.doc.linea(M, this.y - 2, ANCHO - M, this.y - 2, C.linea, 0.4);
  }

  /** Recuadro con punto de color: semáforos y avisos. */
  aviso(tono: "verde" | "rojo" | "ambar" | "violeta", titulo: string, texto: string): void {
    const fondo = { verde: C.verdeFondo, rojo: C.rojoFondo, ambar: C.ambarFondo, violeta: C.violetaFondo }[tono];
    const color = { verde: C.verde, rojo: C.rojo, ambar: C.ambar, violeta: C.violeta }[tono];
    const lineas = this.doc.envolver(texto, CW - 30, 8);
    const h = 26 + lineas.length * 10.5;
    this.espacio(h + 6);
    this.doc.rect(M, this.y, CW, h, { relleno: fondo, borde: color, grosor: 0.6 });
    this.doc.circulo(M + 12, this.y + 13, 4.5, color);
    this.doc.texto(M + 22, this.y + 16, this.doc.recortar(titulo, CW - 30, 9.5, true), {
      size: 9.5,
      bold: true,
      color,
    });
    let yy = this.y + 16;
    for (const l of lineas) {
      yy += 10.5;
      this.doc.texto(M + 22, yy, l, { size: 8, color: C.texto });
    }
    this.y += h + 8;
  }

  pies(generado: string): void {
    const total = this.doc.totalPaginas;
    for (let i = 0; i < total; i++) {
      this.doc.irAPagina(i);
      this.doc.linea(M, ALTO - 20, ANCHO - M, ALTO - 20, C.linea, 0.4);
      this.doc.texto(M, ALTO - 10, `Generado ${generado}`, { size: 6.5, color: C.tenue });
      this.doc.texto(ANCHO - M, ALTO - 10, `Página ${i + 1} de ${total}`, {
        size: 6.5,
        color: C.tenue,
        align: "right",
      });
    }
  }
}

// ── Datos de entrada ────────────────────────────────────────────────────────

export interface DatosReportePdf {
  negocio: string;
  reporte: FinancialReportSummary;
  /** null si no se pudieron leer (se indica en el PDF en vez de fallar). */
  salidas: CashExpense[] | null;
  salidasError: string | null;
  simulador: { inputs: SimInputs; resultado: SimResultado } | null;
  generadoEn: Date;
}

const MAX_FILAS_SALIDAS = 150;

/** Construye el PDF completo. Función pura: no toca el DOM ni la red. */
export function construirReportePdf(d: DatosReportePdf): ArrayBuffer {
  const r = d.reporte;
  const l1 = r.layer1_store_health;
  const l2 = r.layer2_owner_wallet;
  const cov = r.cogs_coverage;
  const op = r.operational;
  const dias = Math.max(1, fin(r.meta.days));
  const negocio = d.negocio.trim() || "Mi negocio";
  const periodo = `${fechaCorta(r.meta.start_date, true)} – ${fechaCorta(r.meta.end_date, true)}`;
  const generado = d.generadoEn.toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  const m = new Maqueta(negocio, periodo);
  const doc = m.doc;

  // ── Portada ──
  doc.rect(M, m.y - 4, CW, 74, { relleno: C.violetaFondo });
  doc.texto(M + 12, m.y + 14, "INFORME FINANCIERO", { size: 8, bold: true, color: C.violeta });
  doc.texto(M + 12, m.y + 34, doc.recortar(negocio, CW - 24, 17, true), { size: 17, bold: true, color: C.texto });
  doc.texto(M + 12, m.y + 50, `Período de ${dias} días: ${periodo}`, { size: 8.5, color: C.suave });
  doc.texto(M + 12, m.y + 62, `Fecha de emisión: ${generado}`, { size: 8.5, color: C.suave });
  m.y += 82;

  // ── Capa 1 ──
  m.seccion("Capa 1 · Salud del negocio", "¿El local gana plata por sí solo? Ventas menos costo de lo vendido y gastos del local.");
  m.fila("Ventas netas", cop(l1.net_revenue), { nota: `${entero(op.sales_count)} ventas · netas de devoluciones (${cop(op.refunded_amount)})` });
  m.fila("Costo de lo vendido (COGS)", cop(l1.cogs));
  m.fila("Utilidad bruta", cop(l1.gross_profit), { bold: true, nota: `Margen bruto ${pct(l1.gross_margin_pct)}` });
  m.fila("Gastos del local", cop(l1.store_expenses));
  m.fila("Otros gastos", cop(l1.other_expenses));
  m.fila("Utilidad operativa", cop(l1.operating_profit), {
    bold: true,
    color: fin(l1.operating_profit) < 0 ? C.rojo : C.verde,
    nota: `Margen operativo ${pct(l1.operating_margin_pct)}`,
  });
  m.fila("Pagos de mercancía (flujo de caja)", cop(l1.inventory_purchases_cash), {
    nota: "Compras pagadas en el periodo. No se suman al costo de lo vendido.",
  });

  // Cobertura de costos
  m.y += 4;
  m.espacio(70);
  doc.texto(M, m.y + 9, "Cobertura de costos", { size: 9.5, bold: true, color: C.texto });
  m.y += 16;
  const totalCogs = fin(cov.cogs_total);
  const partes = [
    { v: fin(cov.exact), color: C.verde, label: "Costo real" },
    { v: fin(cov.category_estimated), color: C.ambar, label: "Estimado por categoría" },
    { v: fin(cov.tenant_estimated), color: C.gris, label: "Estimado por margen" },
  ];
  if (totalCogs > 0) {
    let x = M;
    for (const p of partes) {
      const w = Math.max(0, Math.min(CW, (p.v / totalCogs) * CW));
      doc.rect(x, m.y, Math.min(w, M + CW - x), 8, { relleno: p.color });
      x += w;
    }
  } else {
    doc.rect(M, m.y, CW, 8, { relleno: C.linea });
  }
  m.y += 14;
  m.fila("Costo real (precio de costo exacto)", `${cop(cov.exact)} · ${pct(cov.exact_pct, 0)}`, {
    nota: `${entero(cov.lines_exact)} líneas vendidas`,
  });
  m.fila("Estimado por categoría", cop(cov.category_estimated), {
    nota: `${entero(cov.lines_category_estimated)} líneas`,
  });
  m.fila("Estimado por margen del negocio", cop(cov.tenant_estimated), {
    nota: `${entero(cov.lines_tenant_estimated)} líneas · margen por defecto ${pct(r.meta.settings.default_gross_margin_pct)}`,
  });
  if (fin(cov.sales_without_lines) > 0) {
    m.fila("Ventas sin detalle (importadas)", cop(cov.sales_without_lines_amount), {
      nota: `${entero(cov.sales_without_lines)} ventas estimadas completas con el margen del negocio`,
    });
  }

  // ── Capa 2 ──
  m.seccion("Capa 2 · Billetera del dueño", "Lo que el dueño sacó del negocio (en efectivo y en mercancía) frente a lo que el local ganó.");
  m.fila("Retiros personales", cop(l2.cash_draws));
  m.fila("Autoconsumo (a costo)", cop(l2.self_consumption_at_cost), {
    nota: "Mercancía tomada para uso personal, valorada a precio de costo.",
  });
  m.fila("Total retiros", cop(l2.total_withdrawals), { bold: true });
  m.fila("Utilidad disponible del local", cop(l2.available_profit));
  const excedente = fin(l2.surplus_after_withdrawals);
  m.fila("Excedente tras retiros", cop(excedente), { bold: true, color: excedente < 0 ? C.rojo : C.verde });
  if (fin(l2.salary_target_monthly) > 0) {
    m.fila("Meta de salario del dueño (periodo)", cop(l2.salary_target_period), {
      nota: `Cobertura ${pct(l2.salary_coverage_pct, 0)} · meta mensual ${cop(l2.salary_target_monthly)}`,
    });
  }

  const verde = l2.traffic_light === "green";
  let mensaje: string;
  if (verde) mensaje = `Los retiros caben en la utilidad real del local. Sobran ${cop(excedente)}.`;
  else if (l2.traffic_light_reason === "withdrawals_exceed_profit")
    mensaje = `Déficit de ${cop(-excedente)}: se retiró más de lo que ganó el local.`;
  else mensaje = `El local no dejó utilidad en el periodo. Déficit de ${cop(Math.max(0, -excedente))}.`;
  m.y += 4;
  m.aviso(verde ? "verde" : "rojo", verde ? "Semáforo en verde" : "Semáforo en rojo: descapitalización", mensaje);

  const rf = l2.reserve_fund;
  const metaReserva = fin(rf.target);
  const aporteIdeal = (metaReserva / MESES_CONSTRUCCION_RESERVA) * (dias / 30);
  const aporte = Math.max(0, Math.min(Math.max(excedente, 0), aporteIdeal));
  m.fila("Fondo de reserva · meta", cop(metaReserva), {
    nota: `${entero(rf.months)} meses de gasto operativo promedio (${cop(rf.avg_monthly_operating_expenses)} / mes)`,
  });
  m.fila("Aporte sugerido este periodo", cop(aporte), {
    nota: `Plan: completar la meta en ${MESES_CONSTRUCCION_RESERVA} meses, sin superar el excedente.`,
  });
  m.fila("Caja libre tras reserva", cop(excedente - aporte), { bold: true, color: excedente - aporte < 0 ? C.rojo : C.texto });

  // ── Salidas de caja ──
  m.seccion("Salidas de caja", "Movimientos registrados en el periodo (gastos, retiros, autoconsumo y pagos de mercancía).");
  if (d.salidas === null) {
    m.aviso("ambar", "No se pudo leer el detalle", d.salidasError ?? "Intenta de nuevo más tarde.");
  } else if (d.salidas.length === 0) {
    m.parrafo("No hay salidas registradas en el periodo.", { color: C.suave });
  } else {
    const porCat = new Map<CashExpenseCategory, { total: number; n: number }>();
    for (const s of d.salidas) {
      const a = porCat.get(s.category) ?? { total: 0, n: 0 };
      a.total += fin(s.amount);
      a.n += 1;
      porCat.set(s.category, a);
    }
    for (const c of ORDEN_CATEGORIAS) {
      const a = porCat.get(c);
      if (a) m.fila(CATEGORIA_LABEL[c], cop(a.total), { nota: `${a.n} movimiento${a.n === 1 ? "" : "s"}` });
    }
    const totalSalidas = d.salidas.reduce((s, x) => s + fin(x.amount), 0);
    m.fila("Total salidas", cop(totalSalidas), { bold: true });

    m.y += 6;
    m.espacio(30);
    doc.texto(M, m.y + 9, "Detalle", { size: 9.5, bold: true, color: C.texto });
    m.y += 16;
    const filas = d.salidas.slice(0, MAX_FILAS_SALIDAS);
    for (const s of filas) {
      const detalle =
        s.category === "self_consumption" && s.productName
          ? `${s.productName} × ${entero(s.quantity)}`
          : (s.description ?? "").trim();
      const titulo = detalle ? `${CATEGORIA_LABEL[s.category]} · ${detalle}` : CATEGORIA_LABEL[s.category];
      m.espacio(14);
      const base = m.y + 9;
      const monto = cop(s.amount);
      const wMonto = doc.medir(monto, 8, true);
      doc.texto(M, base, fechaCorta(s.expenseDate), { size: 7.5, color: C.suave });
      doc.texto(M + 36, base, doc.recortar(titulo, CW - 36 - wMonto - 8, 8), { size: 8, color: C.texto });
      doc.texto(ANCHO - M, base, monto, { size: 8, bold: true, color: C.texto, align: "right" });
      m.y += 13;
      doc.linea(M, m.y - 1, ANCHO - M, m.y - 1, C.linea, 0.3);
    }
    if (d.salidas.length > filas.length) {
      m.y += 3;
      m.parrafo(
        `Se muestran ${filas.length} de ${d.salidas.length} movimientos (los más recientes). Los totales por categoría incluyen todos.`,
        { size: 7.5, color: C.suave },
      );
    }
  }

  // ── Productos más vendidos ──
  m.seccion("Productos más vendidos", "Por unidades vendidas en el periodo, netas de devoluciones.");
  if (r.top_products.length === 0) {
    m.parrafo("Aún no hay ventas con detalle en el periodo.", { color: C.suave });
  } else {
    r.top_products.forEach((p, i) => {
      m.espacio(28);
      const ingreso = cop(p.revenue);
      const wIng = doc.medir(ingreso, 9, true);
      doc.texto(M, m.y + 10, `${i + 1}.`, { size: 9, bold: true, color: C.violeta });
      doc.texto(M + 16, m.y + 10, doc.recortar(p.name, CW - 16 - wIng - 8, 9, true), {
        size: 9,
        bold: true,
        color: C.texto,
      });
      doc.texto(ANCHO - M, m.y + 10, ingreso, { size: 9, bold: true, color: C.texto, align: "right" });
      doc.texto(M + 16, m.y + 20, `${entero(p.units)} unidades · utilidad bruta ${cop(p.gross_profit)}`, {
        size: 7.5,
        color: C.suave,
      });
      m.y += 26;
      doc.linea(M, m.y - 1, ANCHO - M, m.y - 1, C.linea, 0.3);
    });
  }

  // ── Ventas diarias ──
  const serie = r.daily_series.filter((p) => p.date >= r.meta.start_date && p.date <= r.meta.end_date);
  m.seccion("Ventas diarias", `Resumen de los ${serie.length} días del periodo.`);
  const totalSerie = serie.reduce((s, p) => s + fin(p.revenue), 0);
  const conVentas = serie.filter((p) => fin(p.revenue) > 0);
  const mejor = conVentas.reduce<(typeof serie)[number] | null>((a, p) => (!a || fin(p.revenue) > fin(a.revenue) ? p : a), null);
  const peor = conVentas.reduce<(typeof serie)[number] | null>((a, p) => (!a || fin(p.revenue) < fin(a.revenue) ? p : a), null);

  // Mini gráfico de barras
  if (serie.length > 0) {
    const hG = 70;
    m.espacio(hG + 24);
    const max = Math.max(1, ...serie.map((p) => fin(p.revenue)));
    const paso = CW / serie.length;
    const anchoBarra = Math.max(1, paso * 0.7);
    doc.linea(M, m.y + hG, ANCHO - M, m.y + hG, C.gris, 0.5);
    serie.forEach((p, i) => {
      const v = Math.max(0, fin(p.revenue));
      const h = (v / max) * (hG - 4);
      const esMejor = mejor !== null && p.date === mejor.date;
      doc.rect(M + i * paso + (paso - anchoBarra) / 2, m.y + hG - h, anchoBarra, h, {
        relleno: esMejor ? C.violeta : "#c4b5fd",
      });
    });
    doc.texto(M, m.y + hG + 10, fechaCorta(serie[0].date), { size: 6.5, color: C.suave });
    doc.texto(ANCHO - M, m.y + hG + 10, fechaCorta(serie[serie.length - 1].date), {
      size: 6.5,
      color: C.suave,
      align: "right",
    });
    doc.texto(ANCHO - M, m.y + 6, `Máx. ${cop(max)}`, { size: 6.5, color: C.suave, align: "right" });
    m.y += hG + 18;
  }

  m.fila("Total vendido", cop(totalSerie), { bold: true });
  m.fila("Promedio por día", cop(totalSerie / Math.max(1, serie.length)));
  m.fila("Días con ventas", `${conVentas.length} de ${serie.length}`);
  m.fila("Ticket promedio", op.avg_ticket === null ? "—" : cop(op.avg_ticket));
  if (mejor) m.fila("Mejor día", `${fechaCorta(mejor.date)} · ${cop(mejor.revenue)}`);
  if (peor && peor !== mejor) m.fila("Día más flojo (con ventas)", `${fechaCorta(peor.date)} · ${cop(peor.revenue)}`);

  if (serie.length > 0) {
    m.y += 6;
    m.espacio(30);
    doc.texto(M, m.y + 9, "Día por día", { size: 9.5, bold: true, color: C.texto });
    doc.texto(ANCHO - M - 90, m.y + 9, "Ventas", { size: 7, color: C.suave, align: "right" });
    doc.texto(ANCHO - M, m.y + 9, "Total", { size: 7, color: C.suave, align: "right" });
    m.y += 15;
    for (const p of [...serie].reverse()) {
      m.espacio(12);
      const sin = fin(p.revenue) === 0 && fin(p.sales_count) === 0;
      const col = sin ? C.tenue : C.texto;
      doc.texto(M, m.y + 8.5, fechaCorta(p.date), { size: 7.5, color: col });
      doc.texto(ANCHO - M - 90, m.y + 8.5, sin ? "—" : entero(p.sales_count), { size: 7.5, color: col, align: "right" });
      doc.texto(ANCHO - M, m.y + 8.5, sin ? "Sin ventas" : cop(p.revenue), {
        size: 7.5,
        bold: !sin,
        color: col,
        align: "right",
      });
      m.y += 11.5;
    }
  }

  // ── Simulador ──
  if (d.simulador) {
    const { inputs: i, resultado: s } = d.simulador;
    m.seccion("Simulador · ¿Qué pasa si...?", "Escenario hipotético armado en pantalla. No son datos reales.");
    m.fila("Venta diaria objetivo", cop(i.ventaDiaria));
    m.fila("Margen bruto", pct(i.margenPct));
    m.fila("Gastos fijos / mes", cop(i.gastosFijosMes));
    m.fila("Retiros + autoconsumo / mes", cop(i.retirosMes));
    m.fila("Horizonte", `${i.horizonteMeses} ${i.horizonteMeses === 1 ? "mes" : "meses"}`);
    m.y += 4;
    m.fila("Punto de equilibrio diario", s.equilibrioDiario === null ? "Sin margen" : cop(s.equilibrioDiario), {
      bold: true,
      nota: s.margenValido ? undefined : "Con margen de 0 % o menos no existe punto de equilibrio.",
    });
    m.fila(
      "Día estimado de equilibrio",
      s.diaEquilibrio === null ? `No se alcanza en ${DIAS_MES} días` : `Día ${s.diaEquilibrio} del mes`,
    );
    m.fila("Utilidad operativa / mes", cop(s.utilidadOperativaMes));
    m.fila("Caja libre / mes", cop(s.cajaLibreMes), {
      color: s.cajaLibreMes < 0 ? C.rojo : C.texto,
      nota: `Ya descuenta ${cop(s.aporteReservaMes)} de aporte a la reserva.`,
    });
    m.fila(`Caja libre proyectada (${s.horizonteMeses} m)`, cop(s.cajaLibreProyectada), {
      bold: true,
      color: s.cajaLibreProyectada < 0 ? C.rojo : C.verde,
    });
    m.y += 4;
    const tono = s.semaforo === "verde" ? "verde" : s.semaforo === "amarillo" ? "ambar" : "rojo";
    const tit = s.semaforo === "verde" ? "Sin riesgo de descapitalización" : s.semaforo === "amarillo" ? "Margen de seguridad bajo" : "Riesgo de descapitalización";
    m.aviso(tono, tit, s.motivo);
  }

  m.y += 6;
  m.parrafo(
    "Cifras calculadas por Aether ERP a partir de las ventas, costos y salidas registradas. Los valores marcados como estimados dependen de los costos cargados en el catálogo.",
    { size: 7, color: C.tenue },
  );

  m.pies(generado);
  return doc.generar({ titulo: `Informe financiero · ${negocio} · ${periodo}`, fecha: d.generadoEn });
}

/**
 * Descarga segura en móvil (iOS Safari / Android Chrome): Blob + object URL
 * en un <a download> efímero. El URL se revoca SIEMPRE desde el `finally`;
 * se difiere unos segundos porque Safari iOS lee el blob de forma asíncrona
 * después del click y revocarlo en el acto deja una descarga vacía.
 */
export function descargarArchivoPdf(datos: ArrayBuffer, nombre: string): void {
  let url: string | null = null;
  let enlace: HTMLAnchorElement | null = null;
  try {
    const blob = new Blob([datos], { type: "application/pdf" });
    url = URL.createObjectURL(blob);
    enlace = document.createElement("a");
    enlace.href = url;
    enlace.download = nombre;
    enlace.rel = "noopener";
    enlace.style.display = "none";
    document.body.appendChild(enlace);
    enlace.click();
  } finally {
    enlace?.remove();
    if (url) {
      const u = url;
      window.setTimeout(() => URL.revokeObjectURL(u), 15_000);
    }
  }
}
