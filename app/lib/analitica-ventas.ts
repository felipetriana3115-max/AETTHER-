/**
 * Analítica de ventas — agregaciones PURAS sobre las ventas ya cargadas.
 *
 * Todo lo que hay aquí se calcula EN EL CLIENTE a partir del arreglo `Sale[]`
 * que ya tiene <DashboardProvider> (leído de `public.ventas` con RLS). No abre
 * conexiones, no consulta Supabase y no necesita ninguna tabla, vista ni RPC
 * nueva: el gráfico interactivo y el buscador por día se alimentan del mismo
 * estado que ya pinta el historial de Transacciones.
 *
 * Módulo PURO (sin red ni DOM), igual que `lib/pagos.ts`, para poder usarlo
 * desde cualquier vista y razonarlo con una prueba de escritorio.
 *
 * Dos criterios que se respetan en TODAS las cifras de este archivo:
 *
 * 1. INGRESO NETO. Una venta 'Reembolsado' no aporta nada y una con devolución
 *    PARCIAL aporta `total - devuelto`. Es el mismo criterio de
 *    `deriveMonthlyRevenue` y de la RPC `total_ventas_empresa`, así que las
 *    tarjetas, el gráfico y el buscador no se contradicen entre sí.
 *
 * 2. DÍA DE NEGOCIO EN `America/Bogota`. Un `created_at` es `timestamptz`: el
 *    día al que pertenece se resuelve en la zona del negocio, NO en la del
 *    dispositivo ni en UTC, para que "hoy" signifique lo mismo que en
 *    `public.hoy_negocio()` y que en el corte de caja.
 */

import { MONTHS, monthIndexFromDate, type Sale } from "./data-model";

// ── Día de negocio ──────────────────────────────────────────────────────────

/**
 * Formateador del día de negocio en `America/Bogota` (locale `en-CA` →
 * `YYYY-MM-DD`). Se construye UNA sola vez: agrupar un histórico lo invoca una
 * vez por venta y crear un `Intl.DateTimeFormat` dentro del bucle es caro.
 *
 * Deliberadamente duplicado del de `lib/corte.ts` (que no lo exporta) para que
 * este módulo siga sin depender del cliente de Supabase. Si uno cambia de zona,
 * el otro también debe hacerlo.
 */
const FMT_DIA_BOGOTA = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Bogota",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** Día de negocio de HOY (`YYYY-MM-DD` en `America/Bogota`). */
export function hoyNegocioISO(): string {
  return FMT_DIA_BOGOTA.format(new Date());
}

/**
 * Día de negocio (`YYYY-MM-DD`) al que pertenece la fecha de una venta, o
 * `null` si no es una fecha utilizable (quien agrupa la descarta en vez de
 * inventarle un día).
 *
 * Distingue tres formas porque el histórico es mixto: el POS escribe un
 * `timestamptz` ISO completo, mientras que una importación de Excel puede traer
 * una fecha SIN hora. Una fecha sin hora ya viene expresada en el calendario
 * del negocio: convertirla con `new Date()` la interpretaría como medianoche
 * UTC y en Bogotá (UTC−5) retrocedería un día.
 */
export function diaNegocioDeVenta(fecha: string): string | null {
  if (!fecha) return null;
  const raw = String(fecha).trim();

  // 1) Fecha sin hora: "2026-07-14" → se toma literal (ya es día de calendario).
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;

  // 2) dd/mm/aaaa o dd-mm-aaaa (hojas de cálculo en español).
  const dmy = raw.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    return `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
  }

  // 3) Timestamp (ISO con hora y offset): se traduce al día de negocio.
  //
  //    Se EXIGE un año de cuatro cifras antes de confiar en `new Date` (la
  //    misma guarda de `monthIndexFromDate`): a una fecha parcial del
  //    histórico importado —"13 Jul", sin año— el parser nativo le inventa uno
  //    y la venta acabaría archivada en un día que nunca existió. Sin día
  //    utilizable es preferible devolver `null`: la venta sigue contando en su
  //    mes (que sí se puede deducir) y simplemente no aparece en el buscador
  //    diario.
  if (!/\d{4}/.test(raw)) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : FMT_DIA_BOGOTA.format(d);
}

/** `YYYY-MM-DD` → "jueves, 14 de julio de 2026" (para encabezados). */
export function formatearDiaLargo(dia: string): string {
  const [y, m, d] = dia.split("-").map(Number);
  if (!y || !m || !d) return dia;
  // Mediodía UTC: evita que el desfase de zona corra la fecha un día al
  // formatear (solo nos interesan los componentes de calendario).
  return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("es-CO", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  });
}

/** `YYYY-MM-DD` → "14/07/2026" (etiqueta compacta para botones y chips). */
export function formatearDiaCorto(dia: string): string {
  const [y, m, d] = dia.split("-");
  return y && m && d ? `${d}/${m}/${y}` : dia;
}

/** Suma `dias` (puede ser negativo) a un `YYYY-MM-DD` sin tocar zonas horarias. */
export function desplazarDia(dia: string, dias: number): string {
  const [y, m, d] = dia.split("-").map(Number);
  if (!y || !m || !d) return dia;
  const base = new Date(Date.UTC(y, m - 1, d));
  base.setUTCDate(base.getUTCDate() + dias);
  return base.toISOString().slice(0, 10);
}

// ── Métodos de pago ─────────────────────────────────────────────────────────

export type MetodoKey = "efectivo" | "nequi" | "bold" | "fiado" | "mixto" | "otro";

/**
 * Catálogo de buckets en ORDEN FIJO. El desglose siempre lista los medios en
 * este orden (no por monto) para que la lectura de dos días distintos sea
 * comparable de un vistazo y el color de cada medio no cambie nunca.
 *
 * El orden NO es cosmético: es lo que mantiene legible el desglose para un
 * daltónico. Los colores de cada medio vienen fijados desde antes (Efectivo
 * verde, Nequi fucsia, Bold azul: los mismos de "Ventas de hoy por método de
 * pago") y fucsia junto a azul es justo el par que se colapsa en deuteranopía,
 * así que "Fiado" (ámbar) se intercala entre los dos. Verificado con el
 * validador de paletas: todos los pares CONTIGUOS superan el piso de
 * separación en tema claro y oscuro. Si se reordena, hay que volver a validar.
 */
export const METODOS_VENTA: ReadonlyArray<{ key: MetodoKey; label: string }> = [
  { key: "efectivo", label: "Efectivo" },
  { key: "nequi", label: "Nequi / Daviplata" },
  { key: "fiado", label: "Fiado (crédito)" },
  { key: "bold", label: "Bold (tarjeta)" },
  { key: "mixto", label: "Mixto (fraccionado)" },
  { key: "otro", label: "Otros" },
];

/** NFD + borrado de diacríticos combinantes (U+0300–U+036F): "datáfono" → "datafono". */
const quitarTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

/**
 * Clasifica el `metodo_pago` (texto libre) en uno de los buckets del catálogo.
 * Admite los alias del histórico importado ("cash", "datáfono",
 * "transferencia") además de las etiquetas que escribe el POS. Lo que no
 * reconoce cae en "Otros": sigue sumando al total del día, pero no se le
 * atribuye un medio que no sabemos cuál es.
 */
export function clasificarMetodoVenta(metodo: string): MetodoKey {
  const m = quitarTildes(String(metodo ?? "").trim().toLowerCase());
  if (!m) return "otro";
  if (m.includes("mixto") || m.includes("fraccion")) return "mixto";
  if (m.includes("fiado") || m.includes("credito")) return "fiado";
  if (m.includes("efectivo") || m.includes("cash")) return "efectivo";
  if (m.includes("nequi") || m.includes("daviplata") || m.includes("transfer")) return "nequi";
  if (m.includes("bold") || m.includes("tarjeta") || m.includes("datafono") || m.includes("card")) {
    return "bold";
  }
  return "otro";
}

// ── Resumen de un conjunto de ventas ────────────────────────────────────────

export type MetodoTotal = {
  key: MetodoKey;
  label: string;
  /** Ingreso NETO atribuido a este medio. */
  total: number;
  /** Transacciones cobradas con este medio (sin contar las reembolsadas). */
  numVentas: number;
};

export type ResumenVentas = {
  /** Ingreso NETO del conjunto. */
  total: number;
  /** Transacciones que aportaron ingreso (excluye las reembolsadas enteras). */
  numVentas: number;
  /** `total / numVentas`, o 0 si no hubo ventas. */
  ticketPromedio: number;
  /** Dinero devuelto: parciales + el importe de las reembolsadas enteras. */
  devuelto: number;
  /** Cuántas transacciones se reembolsaron por completo. */
  reembolsadas: number;
  /** Desglose por medio, en el orden de `METODOS_VENTA`, solo con los usados. */
  porMetodo: MetodoTotal[];
};

export const RESUMEN_VACIO: ResumenVentas = {
  total: 0,
  numVentas: 0,
  ticketPromedio: 0,
  devuelto: 0,
  reembolsadas: 0,
  porMetodo: [],
};

/** Ingreso NETO de una venta: 0 si se reembolsó entera, `total − devuelto` si no. */
export function ingresoNetoVenta(venta: Sale): number {
  if (venta.status === "Reembolsado") return 0;
  return Math.max(0, venta.amount - (venta.refunded ?? 0));
}

/** Agrega un conjunto de ventas: totales, ticket promedio y desglose por medio. */
export function resumirVentas(ventas: readonly Sale[]): ResumenVentas {
  const porMetodo = new Map<MetodoKey, MetodoTotal>();
  let total = 0;
  let numVentas = 0;
  let devuelto = 0;
  let reembolsadas = 0;

  for (const venta of ventas) {
    if (venta.status === "Reembolsado") {
      reembolsadas += 1;
      devuelto += Math.max(0, venta.amount);
      continue;
    }

    const neto = ingresoNetoVenta(venta);
    total += neto;
    numVentas += 1;
    devuelto += Math.max(0, venta.refunded ?? 0);

    const key = clasificarMetodoVenta(venta.method);
    const acc = porMetodo.get(key);
    if (acc) {
      acc.total += neto;
      acc.numVentas += 1;
    } else {
      const label = METODOS_VENTA.find((m) => m.key === key)?.label ?? "Otros";
      porMetodo.set(key, { key, label, total: neto, numVentas: 1 });
    }
  }

  return {
    total,
    numVentas,
    ticketPromedio: numVentas > 0 ? total / numVentas : 0,
    devuelto,
    reembolsadas,
    // Orden del catálogo, no por monto: el medio conserva su sitio (y su color)
    // aunque un día venda más que otro.
    porMetodo: METODOS_VENTA.flatMap((m) => {
      const t = porMetodo.get(m.key);
      return t ? [t] : [];
    }),
  };
}

// ── Agrupación por día ──────────────────────────────────────────────────────

/** Índice en el mapa: día de negocio → ventas de ese día. */
export type VentasPorDia = Map<string, Sale[]>;

/**
 * Indexa las ventas por día de negocio. Se construye UNA vez (memoizado por el
 * componente) y resolver cualquier día después es una búsqueda O(1), así que
 * cambiar de fecha en el buscador no recorre el histórico otra vez.
 */
export function agruparVentasPorDia(ventas: readonly Sale[]): VentasPorDia {
  const porDia: VentasPorDia = new Map();
  for (const venta of ventas) {
    const dia = diaNegocioDeVenta(venta.date);
    if (!dia) continue;
    const lista = porDia.get(dia);
    if (lista) lista.push(venta);
    else porDia.set(dia, [venta]);
  }
  return porDia;
}

export type ResumenDia = ResumenVentas & { fecha: string; ventas: Sale[] };

/**
 * Resumen de un día a partir de SUS ventas, vengan de donde vengan: del lote
 * que ya está en memoria o de una consulta puntual al servidor. Es el único
 * sitio donde se arma un `ResumenDia`, así que las dos procedencias aplican
 * exactamente el mismo criterio de ingreso neto y el mismo desglose por medio.
 */
export function resumirDiaDeVentas(fecha: string, ventas: readonly Sale[]): ResumenDia {
  return { fecha, ventas: [...ventas], ...resumirVentas(ventas) };
}

/** Resumen de UN día concreto (vacío, no nulo, si ese día no tuvo ventas). */
export function resumirDia(porDia: VentasPorDia, fecha: string): ResumenDia {
  return resumirDiaDeVentas(fecha, porDia.get(fecha) ?? []);
}

/**
 * Rango `[inicio, fin]` del día de negocio `dia` (`YYYY-MM-DD`) como
 * `timestamptz` ISO, para filtrar `ventas.created_at` en el servidor.
 *
 * Bogotá es UTC−5 fijo (sin horario de verano), así que el offset se ancla
 * explícitamente en vez de dejar que lo ponga la zona del dispositivo: el
 * rango cubre EXACTAMENTE la jornada local, ni arrastra la noche anterior ni
 * recorta las ventas de última hora. Es el mismo anclaje de `rangoDiaHoy()` en
 * `lib/corte.ts`, para que el buscador por día y el cierre de caja cuenten
 * siempre el mismo dinero en el mismo día.
 */
export function rangoDiaNegocio(dia: string): { inicio: string; fin: string } {
  return {
    inicio: `${dia}T00:00:00.000-05:00`,
    fin: `${dia}T23:59:59.999-05:00`,
  };
}

/** Días con al menos una venta registrada, del más reciente al más antiguo. */
export function diasConVentas(porDia: VentasPorDia): string[] {
  return [...porDia.keys()].sort((a, b) => b.localeCompare(a));
}

// ── Agrupación por mes ──────────────────────────────────────────────────────

export type MesStat = ResumenVentas & {
  /** 0 = Ene … 11 = Dic. */
  indice: number;
  /** Etiqueta corta: "Ene", "Feb", … */
  mes: string;
  /** Días distintos con ventas dentro del mes. */
  diasConVentas: number;
};

/**
 * Mes (0–11) al que pertenece una venta. Se deriva del DÍA DE NEGOCIO para que
 * el gráfico mensual y el buscador diario nunca discrepen en el borde del mes
 * (una venta de las 8 p.m. del 31 es de ese día y de ese mes en Bogotá, aunque
 * en UTC ya sea el 1 del siguiente). Si la fecha no da un día utilizable, se
 * cae al parseo tolerante de `monthIndexFromDate`, que entiende los formatos
 * sueltos del histórico importado ("13 Jul", "Julio").
 */
function indiceMesDeVenta(venta: Sale): number | null {
  const dia = diaNegocioDeVenta(venta.date);
  if (dia) return Number(dia.slice(5, 7)) - 1;
  return monthIndexFromDate(venta.date);
}

/**
 * Agrega las ventas por mes calendario, en orden Ene→Dic y SOLO con los meses
 * que tengan movimiento — exactamente el mismo conjunto de barras que
 * `deriveMonthlyRevenue`, pero con el detalle extra (nº de ventas, ticket
 * promedio y desglose por medio) que necesita el gráfico interactivo.
 *
 * Los meses se colapsan por nombre, sin año: es el comportamiento que ya tenía
 * la gráfica ("Rendimiento comercial del año").
 */
export function agruparVentasPorMes(ventas: readonly Sale[]): MesStat[] {
  const porMes = new Map<number, Sale[]>();
  const diasPorMes = new Map<number, Set<string>>();

  for (const venta of ventas) {
    const indice = indiceMesDeVenta(venta);
    if (indice === null || indice < 0 || indice > 11) continue;
    const lista = porMes.get(indice);
    if (lista) lista.push(venta);
    else porMes.set(indice, [venta]);

    if (venta.status !== "Reembolsado") {
      const dia = diaNegocioDeVenta(venta.date);
      if (dia) {
        const dias = diasPorMes.get(indice);
        if (dias) dias.add(dia);
        else diasPorMes.set(indice, new Set([dia]));
      }
    }
  }

  return [...porMes.entries()]
    .sort(([a], [b]) => a - b)
    .map(([indice, delMes]) => ({
      indice,
      mes: MONTHS[indice],
      diasConVentas: diasPorMes.get(indice)?.size ?? 0,
      ...resumirVentas(delMes),
    }))
    // Un mes en el que TODO se reembolsó no pinta barra, igual que en
    // `deriveMonthlyRevenue`: no hubo ingreso que representar.
    .filter((m) => m.numVentas > 0);
}
