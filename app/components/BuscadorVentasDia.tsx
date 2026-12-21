"use client";

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { formatCOP, type Sale } from "../lib/data-model";
import {
  agruparVentasPorDia,
  desplazarDia,
  diasConVentas,
  formatearDiaCorto,
  formatearDiaLargo,
  hoyNegocioISO,
  resumirDia,
  resumirDiaDeVentas,
} from "../lib/analitica-ventas";
import { fetchVentasDelDia } from "../lib/resumen";
import DesgloseMetodos from "./DesgloseMetodos";

/**
 * Buscador de ventas POR DÍA con desglose por método de pago.
 *
 * Responde la pregunta de todos los días del dueño —"¿cuánto se vendió el
 * martes y con qué me pagaron?"— sin salir del módulo de Ventas y sin tener
 * que leer el historial transacción por transacción.
 *
 * DE DÓNDE SALEN LOS DATOS (dos caminos, un solo cálculo)
 * -------------------------------------------------------
 * El lote que ya tiene el dashboard en memoria son las ventas MÁS RECIENTES
 * hasta el tope de filas de PostgREST. Con 60–90 ventas diarias eso cubre un
 * par de semanas, así que:
 *
 *  · Día dentro del lote → se resuelve al instante contra el índice en
 *    memoria, sin tocar la red.
 *  · Día anterior al corte → se pide SOLO ese día al servidor
 *    (`fetchVentasDelDia`, consulta acotada al rango local de la jornada). No
 *    se descarga el histórico ni se engorda la carga inicial que comparten los
 *    demás módulos.
 *
 * Vengan de donde vengan, las ventas pasan por el MISMO resumen
 * (`resumirDiaDeVentas`): ingreso neto de devoluciones y desglose por medio de
 * pago. Las cifras no dependen de qué camino las trajo.
 *
 * El día es siempre el DÍA DE NEGOCIO en `America/Bogota`, el mismo del arqueo
 * y el cierre de caja (`hoy_negocio()`), no el del dispositivo.
 */

/** Tope de filas que devuelve PostgREST por respuesta (ver lib/resumen.ts). */
const LIMITE_VENTAS_CARGADAS = 1000;

/** El día de negocio no cambia durante la sesión: no hay nada a qué suscribirse. */
const SIN_SUSCRIPCION = () => () => {};

/** Lo que devolvió una consulta puntual: las ventas del día, o que falló. */
type DiaRemoto = Sale[] | "error";

/**
 * Días traídos bajo demanda, atados al lote en memoria con el que se
 * resolvieron. Guardar la `fuente` es lo que impide que un día cacheado
 * sobreviva a un cambio de empresa (o a una importación/devolución que
 * reescribe el histórico) y se muestre fuera de contexto.
 */
type CacheRemota = { fuente: Sale[]; dias: Record<string, DiaRemoto> };

/** Botón pequeño de la barra de controles. */
function BotonRapido({
  onClick,
  disabled,
  activo,
  children,
  label,
}: {
  onClick: () => void;
  disabled?: boolean;
  activo?: boolean;
  children: React.ReactNode;
  label?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      className={`inline-flex h-9 items-center justify-center rounded-lg border px-3 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
        activo
          ? "border-violet-500/40 bg-violet-500/10 text-violet-300"
          : "border-zinc-800 text-zinc-400 hover:border-violet-500/40 hover:bg-violet-500/10 hover:text-violet-300"
      }`}
    >
      {children}
    </button>
  );
}

export default function BuscadorVentasDia({ sales }: { sales: Sale[] }) {
  // Índice día → ventas. Se rehace solo cuando cambia el histórico (una
  // devolución, una importación), no en cada tecla del selector.
  const porDia = useMemo(() => agruparVentasPorDia(sales), [sales]);
  const dias = useMemo(() => diasConVentas(porDia), [porDia]);

  /**
   * El día de HOY se resuelve EN EL CLIENTE, nunca al prerenderizar: /ventas
   * se genera como página estática, así que una fecha calculada en el servidor
   * quedaría congelada en el HTML (la del build) y chocaría con la del
   * navegador. `useSyncExternalStore` da exactamente eso: `null` en el
   * servidor y el día real en cuanto hidrata, sin desajustes.
   */
  const hoy = useSyncExternalStore(SIN_SUSCRIPCION, hoyNegocioISO, () => null);

  // Mientras el usuario no elija nada, se muestra HOY (el caso del 99% de las
  // consultas: "¿cómo vamos hoy?").
  const [elegida, setElegida] = useState<string | null>(null);
  const fecha = elegida ?? hoy;

  /**
   * Borde del recorte: el día más antiguo del lote en memoria, PERO solo si se
   * alcanzó el tope de filas (si no se alcanzó, en memoria está todo lo que
   * hay y no falta nada por pedir).
   *
   * Ese día frontera se vuelve a consultar al servidor a propósito: el recorte
   * cae a mitad de la jornada, así que en memoria está incompleto y sumarlo
   * daría un total MENOR que el real. Todo lo posterior sí está entero.
   */
  const corte = sales.length >= LIMITE_VENTAS_CARGADAS ? (dias[dias.length - 1] ?? null) : null;
  const enMemoria = !!fecha && (!corte || fecha > corte);

  const [cache, setCache] = useState<CacheRemota>({ fuente: sales, dias: {} });
  // Cambió el lote (otra empresa, una importación, una devolución): lo traído
  // bajo demanda ya no corresponde. Se descarta DURANTE el render —el patrón
  // de React para ajustar estado ante un cambio de props— para no pintar ni un
  // fotograma con los días de la sesión anterior.
  if (cache.fuente !== sales) setCache({ fuente: sales, dias: {} });

  const remoto = fecha && !enMemoria ? cache.dias[fecha] : undefined;
  // Estados derivados: no hay un `setState(cargando)` que se pueda desincronizar.
  const cargando = !!fecha && !enMemoria && remoto === undefined;
  const fallo = remoto === "error";

  useEffect(() => {
    // Solo se va a la red por un día que no cubre el lote y que no se haya
    // pedido ya (el resultado queda cacheado: ir y volver no reconsulta).
    if (!fecha || enMemoria || cache.dias[fecha] !== undefined) return;

    // La respuesta se guarda aunque para cuando llegue el usuario ya esté
    // mirando otra fecha: está indexada por día, así que volver a ese día es
    // instantáneo en vez de disparar la misma consulta otra vez. Lo único que
    // sí se descarta es la respuesta de un lote que ya no es el vigente.
    fetchVentasDelDia(fecha)
      // `fetchVentasDelDia` ya devuelve null ante un error de Supabase; esto
      // cubre el fallo duro de red (promesa rechazada).
      .catch(() => null)
      .then((ventas) => {
        setCache((prev) =>
          prev.fuente !== sales
            ? prev
            : { ...prev, dias: { ...prev.dias, [fecha]: ventas ?? "error" } },
        );
      });
  }, [fecha, enMemoria, cache.dias, sales]);

  /** Olvida el día fallido para que el efecto vuelva a intentarlo. */
  const reintentar = () => {
    if (!fecha) return;
    setCache((prev) => {
      const dias = { ...prev.dias };
      delete dias[fecha];
      return { ...prev, dias };
    });
  };

  /**
   * El resumen del día: mismo cálculo para las dos procedencias. Mientras se
   * consulta (o si falló) se resume sobre una lista vacía, y la UI pinta
   * marcadores en vez de cifras — nunca un `$ 0` que parezca un dato real.
   */
  const resumen = useMemo(() => {
    if (!fecha) return resumirDiaDeVentas("", []);
    if (enMemoria) return resumirDia(porDia, fecha);
    return resumirDiaDeVentas(fecha, Array.isArray(remoto) ? remoto : []);
  }, [fecha, enMemoria, porDia, remoto]);

  const ultimoConVentas = dias[0] ?? null;
  const ayer = hoy ? desplazarDia(hoy, -1) : null;
  const hayDatos = !cargando && !fallo;
  const sinVentas = hayDatos && resumen.numVentas === 0 && resumen.reembolsadas === 0;
  const hayMixto = resumen.porMetodo.some((m) => m.key === "mixto");
  /** Cifra que aún no se puede afirmar: se marca, no se inventa un cero. */
  const cifra = (valor: string) => (hayDatos ? valor : "—");

  return (
    <section className="relative overflow-hidden rounded-xl border border-violet-500/15 bg-zinc-900/50 p-5 sm:p-6">
      {/* Glow con radial-gradient, NO `blur-3xl`: en iOS Safari un `filter: blur`
          dentro de `overflow-hidden` no se recorta y pinta un recuadro oscuro
          en la esquina superior izquierda (visible sobre todo en modo claro). */}
      <div className="glow-orb pointer-events-none absolute -left-24 -top-28 h-64 w-64 [--glow:rgba(124,58,237,0.1)]" />

      {/* Encabezado + controles: una sola fila de filtros, arriba de todo lo
          que acotan. */}
      <div className="relative flex flex-wrap items-end justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-zinc-100">Buscar ventas por día</h3>
          <p className="mt-0.5 text-xs text-zinc-500">
            Elige cualquier fecha y mira cuánto entró ese día y con qué te pagaron.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor="buscador-dia" className="sr-only">
            Día a consultar
          </label>
          <BotonRapido
            onClick={() => fecha && setElegida(desplazarDia(fecha, -1))}
            disabled={!fecha}
            label="Día anterior"
          >
            <span aria-hidden>←</span>
          </BotonRapido>
          {/* Sin `min`: cualquier fecha histórica es consultable, esté o no en
              el lote cargado. */}
          <input
            id="buscador-dia"
            type="date"
            value={fecha ?? ""}
            max={hoy ?? undefined}
            onChange={(e) => setElegida(e.target.value || hoy)}
            className="h-9 rounded-lg border border-zinc-800 bg-zinc-950 px-3 text-sm tabular-nums text-zinc-100 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
          />
          <BotonRapido
            onClick={() => fecha && setElegida(desplazarDia(fecha, 1))}
            // No se navega al futuro: después de hoy no hay nada que mirar.
            disabled={!fecha || !hoy || fecha >= hoy}
            label="Día siguiente"
          >
            <span aria-hidden>→</span>
          </BotonRapido>
          <BotonRapido onClick={() => hoy && setElegida(hoy)} disabled={!hoy} activo={!!hoy && fecha === hoy}>
            Hoy
          </BotonRapido>
          <BotonRapido onClick={() => ayer && setElegida(ayer)} disabled={!ayer} activo={!!ayer && fecha === ayer}>
            Ayer
          </BotonRapido>
        </div>
      </div>

      {/* Resumen del día */}
      <div className="relative mt-5 grid grid-cols-1 gap-5 lg:grid-cols-5">
        <div className="min-w-0 lg:col-span-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <p className="text-xs uppercase tracking-wide text-zinc-500">
              {fecha ? formatearDiaLargo(fecha) : "Cargando…"}
            </p>
            {/* Aviso discreto de que ese día se está trayendo del servidor. */}
            {cargando && (
              <span className="inline-flex items-center gap-1.5 text-[11px] text-violet-300/80">
                <span
                  className="h-3 w-3 animate-spin rounded-full border-2 border-violet-400/30 border-t-violet-400"
                  aria-hidden
                />
                Consultando…
              </span>
            )}
          </div>
          <p className="mt-1 text-3xl font-semibold tracking-tight text-emerald-300">
            {cifra(formatCOP(resumen.total))}
          </p>

          <dl className="mt-4 grid grid-cols-2 gap-3">
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <dt className="text-[11px] uppercase tracking-wide text-zinc-500">Ventas</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums text-zinc-100">
                {cifra(resumen.numVentas.toLocaleString("es-CO"))}
              </dd>
            </div>
            <div className="rounded-lg border border-zinc-800 bg-zinc-950/40 p-3">
              <dt className="text-[11px] uppercase tracking-wide text-zinc-500">Ticket promedio</dt>
              <dd className="mt-1 text-lg font-semibold tabular-nums text-zinc-100">
                {cifra(formatCOP(resumen.ticketPromedio))}
              </dd>
            </div>
          </dl>

          {/* Las devoluciones solo aparecen cuando las hubo: no se le pone un
              "$ 0 devuelto" delante a un día limpio. */}
          {hayDatos && resumen.devuelto > 0 && (
            <p className="mt-3 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-xs text-amber-300">
              −{formatCOP(resumen.devuelto)} devuelto este día
              {resumen.reembolsadas > 0 && (
                <span className="text-amber-400/70">
                  {" "}
                  · {resumen.reembolsadas}{" "}
                  {resumen.reembolsadas === 1 ? "venta anulada" : "ventas anuladas"}
                </span>
              )}
              <span className="mt-0.5 block text-[11px] text-amber-400/60">
                Ya descontado del total de arriba.
              </span>
            </p>
          )}
        </div>

        {/* Desglose por método de pago */}
        <div className="min-w-0 lg:col-span-3">
          <div className="h-full rounded-lg border border-zinc-800 bg-zinc-950/40 p-4">
            <p className="mb-3 text-[11px] font-medium uppercase tracking-wide text-zinc-500">
              Desglose por método de pago
            </p>

            {cargando ? (
              // Esqueleto del mismo alto que tres filas de desglose: la tarjeta
              // no pega un salto cuando llega la respuesta.
              <ul className="space-y-3.5" aria-hidden>
                {[0, 1, 2].map((i) => (
                  <li key={i} className="animate-pulse">
                    <div className="flex items-center justify-between gap-3">
                      <span className="h-3 w-28 rounded bg-zinc-800" />
                      <span className="h-3 w-20 rounded bg-zinc-800" />
                    </div>
                    <div className="mt-1.5 h-1.5 w-full rounded-full bg-zinc-800/70" />
                  </li>
                ))}
              </ul>
            ) : fallo ? (
              <div className="py-4 text-center">
                <p className="text-sm text-zinc-300">No se pudo consultar este día.</p>
                <p className="mt-1 text-xs text-zinc-500">
                  Revisa la conexión; los datos del día siguen intactos en el servidor.
                </p>
                <button
                  type="button"
                  onClick={reintentar}
                  className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 px-3 py-1.5 text-xs font-medium text-violet-300 transition-colors hover:bg-violet-500/10"
                >
                  Reintentar
                </button>
              </div>
            ) : sinVentas ? (
              <div className="py-4 text-center">
                <p className="text-sm text-zinc-400">No hay ventas registradas este día.</p>
                {ultimoConVentas && ultimoConVentas !== fecha && (
                  <button
                    type="button"
                    onClick={() => setElegida(ultimoConVentas)}
                    className="mt-3 inline-flex items-center gap-1.5 rounded-lg border border-violet-500/30 px-3 py-1.5 text-xs font-medium text-violet-300 transition-colors hover:bg-violet-500/10"
                  >
                    Ir al último día con ventas · {formatearDiaCorto(ultimoConVentas)}
                  </button>
                )}
              </div>
            ) : (
              <>
                <DesgloseMetodos metodos={resumen.porMetodo} total={resumen.total} />

                <div className="mt-4 space-y-1 border-t border-zinc-800/70 pt-3 text-[11px] text-zinc-600">
                  <p>
                    Día de negocio en America/Bogotá e importes netos de devoluciones: el mismo
                    criterio del cierre de caja.
                  </p>
                  {hayMixto && (
                    <p>
                      «Mixto» son cobros fraccionados (varios medios en una venta); el reparto exacto
                      de cada tramo está en el corte de caja.
                    </p>
                  )}
                  {!enMemoria && <p>Este día se consultó directamente en el servidor.</p>}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
