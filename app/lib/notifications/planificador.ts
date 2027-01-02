/**
 * Planificador — decide QUÉ toca en cada pasada. Puro: recibe la hora y el
 * historial, no consulta nada.
 *
 * La tarea corre cada 30 minutos y estas ventanas son más anchas que eso: si una
 * ejecución falla o llega tarde, la siguiente la recupera. Que no se repita nada
 * lo garantiza la base (índice único por día y `notif_reservar_push`).
 */

import type { ISODate } from "../finanzas";
import type { AgentInsight } from "./engine";

const FMT_BOGOTA = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Bogota",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

export interface Momento {
  hoy: ISODate;
  /** 8:00 a. m. – 12:00 m. */
  esManana: boolean;
  /** 8:30 p. m. – 11:00 p. m. */
  esCierre: boolean;
}

export function momentoBogota(ahora: Date): Momento {
  const p = Object.fromEntries(FMT_BOGOTA.formatToParts(ahora).map((x) => [x.type, x.value]));
  const minutos = Number(p.hour) * 60 + Number(p.minute);
  return {
    hoy: `${p.year}-${p.month}-${p.day}`,
    esManana: minutos >= 8 * 60 && minutos < 12 * 60,
    esCierre: minutos >= 20 * 60 + 30 && minutos < 23 * 60,
  };
}

/** Lo que interesa de una fila previa de `notifications`. */
export interface Previa {
  dedupeKey: string;
  fecha: ISODate;
  score: number;
  huella: string | null;
}

/** Mismo factor que `notif_reservar_push`: 50 % más grave rompe la espera. */
const FACTOR_EMPEORA = 1.5;
/** Con la misma lista de compras, se insiste como mucho cada 3 días. */
const DIAS_MISMA_LISTA = 3;

const dias = (desde: ISODate, hasta: ISODate) =>
  Math.round((Date.parse(`${hasta}T00:00:00Z`) - Date.parse(`${desde}T00:00:00Z`)) / 86_400_000);

/** ¿Esta alerta merece una fila nueva en la campana hoy? */
export function debeMostrarse(i: AgentInsight, previas: readonly Previa[], hoy: ISODate): boolean {
  const ultima = previas
    .filter((p) => p.dedupeKey === i.dedupeKey)
    .reduce<Previa | null>((a, p) => (a === null || p.fecha > a.fecha ? p : a), null);
  if (!ultima) return true;
  const pasaron = dias(ultima.fecha, hoy);
  if (pasaron <= 0) return false;

  const huella = i.actionPayload.huella;
  if (huella) return huella !== ultima.huella || pasaron >= DIAS_MISMA_LISTA;

  if (pasaron >= i.repetirTrasDias) return true;
  return ultima.score > 0 && i.severityScore >= ultima.score * FACTOR_EMPEORA;
}

/**
 * Alertas que van a la campana en esta pasada.
 *   · Por la mañana, todas. El resto del día solo las críticas.
 *   · "compras:reponer" se omite: su lista ya viaja en el resumen de la mañana y
 *     mostrar las dos sería decir lo mismo dos veces.
 */
export function seleccionar(
  insights: readonly AgentInsight[],
  resumen: AgentInsight | null,
  previas: readonly Previa[],
  m: { hoy: ISODate; completa: boolean },
): AgentInsight[] {
  const visibles = insights.filter(
    (i) => i.dedupeKey !== "compras:reponer" && (m.completa || i.severity === "critical"),
  );
  return [...visibles, ...(resumen ? [resumen] : [])].filter((i) => debeMostrarse(i, previas, m.hoy));
}
