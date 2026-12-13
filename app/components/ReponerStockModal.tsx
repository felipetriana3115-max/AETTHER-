"use client";

import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, PackagePlus, Search, X } from "lucide-react";
import { useDashboard } from "./DashboardProvider";
import { useRolSesion } from "../lib/useRol";
import { MAX_UNIDADES_REPOSICION } from "../lib/resumen";
import { CRITICAL_STOCK_THRESHOLD, isCriticalStock, type InventoryItem } from "../lib/data-model";

/**
 * Panel de REPOSICIÓN RÁPIDA de los productos en stock crítico.
 *
 * - Bottom-sheet en celular, centrado en tablet/escritorio.
 * - Búsqueda instantánea EN MEMORIA (nombre o código) sobre el inventario que el
 *   dashboard ya tiene cargado de la empresa activa: cero consultas extra.
 * - Render progresivo (de a `PAGINA` filas) para abrir al instante en terminales
 *   Android con catálogos grandes.
 * - Suma stock vía `reponerStock` del provider (UPDATE bajo RLS, acotado por id
 *   + empresa_id), con actualización optimista.
 */

const PAGINA = 40;
const INCREMENTOS = [5, 10, 20] as const;
/** Cuánto sigue visible (en verde) un producto ya repuesto antes de salir de la lista. */
const MS_CONFIRMACION = 1800;

/** Minúsculas y sin tildes, para que "cafe" encuentre "Café". */
function normalizar(texto: string): string {
  return texto.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

type Props = { onClose: () => void };

export default function ReponerStockModal({ onClose }: Props) {
  const { inventory, reponerStock } = useDashboard();
  const { esAdministrador, permisos } = useRolSesion();
  // Pista de UI: el permiso real lo impone RLS (`tengo_permiso('inventario')`).
  const puedeEditar = esAdministrador || permisos.includes("inventario");

  const [busqueda, setBusqueda] = useState("");
  const busquedaDiferida = useDeferredValue(busqueda);
  const [visibles, setVisibles] = useState(PAGINA);

  /**
   * Productos repuestos hace un instante: siguen en la lista con su confirmación
   * aunque ya hayan superado el umbral, y salen solos al cabo de MS_CONFIRMACION.
   */
  const [recientes, setRecientes] = useState<Record<string, number>>({});
  const temporizadores = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const mapa = temporizadores.current;
    return () => mapa.forEach((t) => clearTimeout(t));
  }, []);

  /**
   * `unidades > 0` → guardado: muestra la confirmación y programa la salida.
   * `unidades === 0` → guardando: retiene la fila (la suma optimista ya pudo
   * sacarla del umbral) sin mensaje ni temporizador.
   * `unidades < 0` → falló: la suelta de inmediato (el stock ya se revirtió).
   */
  const marcarReciente = useCallback((clave: string, unidades: number) => {
    const previo = temporizadores.current.get(clave);
    if (previo) clearTimeout(previo);
    temporizadores.current.delete(clave);
    if (unidades < 0) {
      setRecientes((prev) => {
        const resto = { ...prev };
        delete resto[clave];
        return resto;
      });
      return;
    }
    setRecientes((prev) => ({ ...prev, [clave]: unidades }));
    if (unidades === 0) return;
    temporizadores.current.set(
      clave,
      setTimeout(() => {
        temporizadores.current.delete(clave);
        setRecientes((prev) => {
          const resto = { ...prev };
          delete resto[clave];
          return resto;
        });
      }, MS_CONFIRMACION),
    );
  }, []);

  // Orden congelado al abrir: los más urgentes (menos stock) primero. Si se
  // reordenara con cada suma, la fila saltaría de sitio bajo el dedo del cajero.
  const [orden] = useState(() => {
    const mapa = new Map<string, number>();
    [...inventory]
      .sort((a, b) => a.stock - b.stock || a.name.localeCompare(b.name, "es"))
      .forEach((i, idx) => mapa.set(String(i.id), idx));
    return mapa;
  });

  // Índice de búsqueda: se rehace solo cuando cambia el inventario.
  const candidatos = useMemo(
    () =>
      inventory
        .filter((i) => isCriticalStock(i) || String(i.id) in recientes)
        .sort(
          (a, b) =>
            (orden.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) -
              (orden.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER) ||
            a.stock - b.stock,
        )
        .map((item) => ({ item, clave: normalizar(`${item.name} ${item.sku} ${item.category}`) })),
    [inventory, recientes, orden],
  );

  const filtrados = useMemo(() => {
    const q = normalizar(busquedaDiferida);
    if (!q) return candidatos;
    const terminos = q.split(/\s+/);
    return candidatos.filter((c) => terminos.every((t) => c.clave.includes(t)));
  }, [candidatos, busquedaDiferida]);

  const totalCriticos = useMemo(() => inventory.filter(isCriticalStock).length, [inventory]);

  // Escape cierra; el scroll del fondo se bloquea mientras el panel está abierto.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    const overflowPrevio = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflowPrevio;
    };
  }, [onClose]);

  // Solo con ratón/teclado físico se enfoca el buscador: en táctil abriría el
  // teclado virtual y taparía media lista.
  const buscadorRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (window.matchMedia?.("(pointer: fine)").matches) buscadorRef.current?.focus();
  }, []);

  const pagina = filtrados.slice(0, visibles);

  const panel = (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reponer-titulo"
      onClick={onClose}
    >
      <div
        className="flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-900 shadow-2xl sm:max-h-[85vh] sm:max-w-2xl sm:rounded-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Asa del bottom-sheet (solo celular) */}
        <div className="flex justify-center pt-2 sm:hidden" aria-hidden="true">
          <span className="h-1.5 w-10 rounded-full bg-zinc-700" />
        </div>

        {/* Cabecera */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-800 px-4 pb-3 pt-3 sm:p-5">
          <div className="min-w-0">
            <h3 id="reponer-titulo" className="flex items-center gap-2 text-base font-semibold text-zinc-100">
              <PackagePlus className="h-5 w-5 text-red-400" aria-hidden="true" />
              Reponer stock bajo
            </h3>
            <p className="mt-0.5 text-xs text-zinc-500">
              {totalCriticos === 0
                ? "No quedan productos en stock crítico."
                : `${totalCriticos} producto${totalCriticos === 1 ? "" : "s"} con menos de ${CRITICAL_STOCK_THRESHOLD} unidades`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="touch-manipulation rounded-lg p-2 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 active:scale-95"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Buscador */}
        <div className="border-b border-zinc-800 px-4 py-3 sm:px-5">
          <label className="relative block">
            <span className="sr-only">Buscar por nombre o código de barras</span>
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" aria-hidden="true" />
            <input
              ref={buscadorRef}
              type="search"
              value={busqueda}
              onChange={(e) => {
                setBusqueda(e.target.value);
                // Nueva búsqueda → vuelve a la primera página.
                setVisibles(PAGINA);
              }}
              placeholder="Buscar por nombre o código…"
              autoComplete="off"
              className="w-full rounded-xl border border-zinc-700 bg-zinc-950 py-2.5 pl-9 pr-3 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
            />
          </label>
          {!puedeEditar && (
            <p className="mt-2 text-xs text-amber-300">
              Tu usuario no tiene permiso de inventario: puedes ver la lista pero no sumar stock.
            </p>
          )}
        </div>

        {/* Lista */}
        <div className="flex-1 overflow-y-auto overscroll-contain px-2 py-2 sm:px-3">
          {pagina.length === 0 ? (
            <p className="px-3 py-10 text-center text-sm text-zinc-500">
              {busqueda ? "Ningún producto en stock bajo coincide con la búsqueda." : "Todo el inventario está por encima del umbral crítico."}
            </p>
          ) : (
            <ul className="space-y-2">
              {pagina.map(({ item }) => {
                const clave = String(item.id);
                return (
                  <FilaReposicion
                    key={clave}
                    item={item}
                    puedeEditar={puedeEditar}
                    repuesto={recientes[clave]}
                    onReponer={reponerStock}
                    onRepuesto={marcarReciente}
                  />
                );
              })}
            </ul>
          )}

          {filtrados.length > visibles && (
            <button
              type="button"
              onClick={() => setVisibles((v) => v + PAGINA)}
              className="mx-auto mt-3 block touch-manipulation rounded-xl border border-zinc-700 px-5 py-2.5 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-95"
            >
              Cargar más ({filtrados.length - visibles} restantes)
            </button>
          )}
        </div>

        {/* Pie */}
        <div className="border-t border-zinc-800 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
          <button
            type="button"
            onClick={onClose}
            className="w-full touch-manipulation rounded-xl bg-zinc-800 py-3 text-sm font-semibold text-zinc-100 transition hover:bg-zinc-700 active:scale-[0.98] sm:ml-auto sm:block sm:w-auto sm:px-6 sm:py-2.5"
          >
            Cerrar
          </button>
        </div>
      </div>
    </div>
  );

  // Portal a <body>: el banner es `sticky` con `backdrop-blur`, que crearía un
  // bloque contenedor y recortaría un `fixed` anidado.
  return createPortal(panel, document.body);
}

// ── Fila ──────────────────────────────────────────────────────────────────────

type FilaProps = {
  item: InventoryItem;
  puedeEditar: boolean;
  /** Unidades recién sumadas (para la confirmación), o undefined. */
  repuesto: number | undefined;
  onReponer: (id: InventoryItem["id"], unidades: number) => Promise<number>;
  onRepuesto: (clave: string, unidades: number) => void;
};

const FilaReposicion = memo(function FilaReposicion({
  item,
  puedeEditar,
  repuesto,
  onReponer,
  onRepuesto,
}: FilaProps) {
  const [cantidad, setCantidad] = useState("");
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agregar = useCallback(
    async (unidades: number) => {
      if (guardando) return;
      if (!Number.isInteger(unidades) || unidades <= 0 || unidades > MAX_UNIDADES_REPOSICION) {
        setError(`Ingresa un entero entre 1 y ${MAX_UNIDADES_REPOSICION.toLocaleString("es-CO")}.`);
        return;
      }
      setError(null);
      setGuardando(true);
      const clave = String(item.id);
      onRepuesto(clave, 0);
      try {
        await onReponer(item.id, unidades);
        setCantidad("");
        onRepuesto(clave, unidades);
      } catch (e) {
        onRepuesto(clave, -1);
        setError(e instanceof Error ? e.message : "No se pudo guardar el stock.");
      } finally {
        setGuardando(false);
      }
    },
    [guardando, item.id, onReponer, onRepuesto],
  );

  const critico = isCriticalStock(item);
  const tonoStock = !critico
    ? "bg-emerald-500/15 text-emerald-300 ring-emerald-500/30"
    : item.stock <= 2
      ? "bg-red-500/15 text-red-300 ring-red-500/30"
      : "bg-amber-500/15 text-amber-300 ring-amber-500/30";

  const deshabilitado = !puedeEditar || guardando;

  return (
    <li
      className={`rounded-xl border p-3 transition-colors ${
        repuesto && repuesto > 0 ? "border-emerald-500/40 bg-emerald-500/5" : "border-zinc-800 bg-zinc-950/40"
      }`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-zinc-100">{item.name}</p>
          <p className="truncate font-mono text-xs text-zinc-500">
            {item.sku}
            {item.category && item.category !== "General" ? ` · ${item.category}` : ""}
          </p>
        </div>
        <span
          className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums ring-1 ring-inset ${tonoStock}`}
        >
          {item.stock.toLocaleString("es-CO")} und
        </span>
      </div>

      {repuesto !== undefined && repuesto > 0 && (
        <p className="mt-2 flex items-center gap-1 text-xs font-medium text-emerald-300" role="status">
          <Check className="h-3.5 w-3.5" aria-hidden="true" />+{repuesto} und guardadas
          {!critico && " · fuera de stock crítico"}
        </p>
      )}

      {puedeEditar && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {INCREMENTOS.map((n) => (
            <button
              key={n}
              type="button"
              disabled={deshabilitado}
              onClick={() => agregar(n)}
              className="min-h-11 min-w-14 touch-manipulation rounded-lg border border-zinc-700 bg-zinc-800 px-3 text-sm font-semibold text-zinc-100 transition hover:border-violet-500/60 hover:bg-zinc-700 active:scale-95 disabled:opacity-50"
            >
              +{n}
            </button>
          ))}
          <form
            className="flex min-w-0 flex-1 basis-44 items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              agregar(Number(cantidad));
            }}
          >
            <input
              type="number"
              inputMode="numeric"
              min={1}
              max={MAX_UNIDADES_REPOSICION}
              step={1}
              value={cantidad}
              onChange={(e) => setCantidad(e.target.value)}
              placeholder="Cant."
              aria-label={`Unidades a agregar a ${item.name}`}
              disabled={deshabilitado}
              className="min-h-11 w-full min-w-0 rounded-lg border border-zinc-700 bg-zinc-950 px-3 text-sm tabular-nums text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={deshabilitado || cantidad.trim() === ""}
              className="min-h-11 shrink-0 touch-manipulation rounded-lg bg-violet-600 px-4 text-sm font-semibold text-white transition hover:bg-violet-500 active:scale-95 disabled:opacity-50"
            >
              {guardando ? "Guardando…" : "Agregar"}
            </button>
          </form>
        </div>
      )}

      {error && (
        <p className="mt-2 text-xs text-red-400" role="alert">
          {error}
        </p>
      )}
    </li>
  );
});
