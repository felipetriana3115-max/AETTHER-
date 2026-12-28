"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Coffee, Info, Loader2, Search } from "lucide-react";
import { hoyNegocioISO } from "../../lib/analitica-ventas";
import { buscarProductosFinanzas, recordSelfConsumption, type ProductoFinanzas } from "../../lib/finanzas";
import { ModalFinanzas, btnPrimario, btnSecundario, cop, inputCls, mensajeError, nuevoUuid } from "./ui";

type Props = {
  onClose: () => void;
  /** Se invoca solo tras un guardado exitoso (refresca el reporte). */
  onSaved: () => void;
};

/**
 * Autoconsumo: el dueño toma mercancía para su casa. Se valora A COSTO, se
 * descuenta del inventario y cuenta como retiro en especie (Capa 2). NO es
 * merma ni robo. Todo ocurre en una transacción del RPC `record_self_consumption`.
 */
export default function AutoconsumoModal({ onClose, onSaved }: Props) {
  const hoy = hoyNegocioISO();
  const [busqueda, setBusqueda] = useState("");
  // Resultado etiquetado con el término que lo produjo: si no coincide con el
  // término vigente, está "buscando" (estado derivado, sin setState en el efecto).
  const [hallazgo, setHallazgo] = useState<{ termino: string; items: ProductoFinanzas[]; error: string | null } | null>(null);
  const [producto, setProducto] = useState<ProductoFinanzas | null>(null);
  const [cantidadTxt, setCantidadTxt] = useState("1");
  const [fecha, setFecha] = useState(hoy);
  const [descripcion, setDescripcion] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const enviandoRef = useRef(false);
  // Clave de idempotencia: se conserva entre reintentos del MISMO registro,
  // así un timeout + reintento no descuenta el stock dos veces.
  const clientUuidRef = useRef<string>(nuevoUuid());
  const termino = busqueda.trim();
  const debeBuscar = !producto && termino.length >= 2;

  useEffect(() => {
    if (!debeBuscar) return;
    let vigente = true;
    // Debounce de 300 ms; el cleanup cancela el temporizador y descarta
    // cualquier respuesta vieja que llegue tarde.
    const timer = window.setTimeout(() => {
      buscarProductosFinanzas(termino)
        .then((items) => {
          if (vigente) setHallazgo({ termino, items, error: null });
        })
        .catch((e: unknown) => {
          if (vigente) setHallazgo({ termino, items: [], error: mensajeError(e) });
        });
    }, 300);
    return () => {
      vigente = false;
      window.clearTimeout(timer);
    };
  }, [termino, debeBuscar]);

  const vigenteHallazgo = debeBuscar && hallazgo?.termino === termino ? hallazgo : null;
  const buscando = debeBuscar && vigenteHallazgo === null;
  const resultados = vigenteHallazgo?.items ?? [];
  const errorBusqueda = vigenteHallazgo?.error ?? null;

  const cantidad = /^\d+$/.test(cantidadTxt.trim()) ? Number(cantidadTxt.trim()) : 0;
  const cantidadValida = Number.isInteger(cantidad) && cantidad > 0 && cantidad <= 100000;
  const fechaValida = /^\d{4}-\d{2}-\d{2}$/.test(fecha) && fecha <= hoy;
  const costoExacto = producto !== null && producto.precioCosto > 0;
  const stockCorto = producto !== null && cantidadValida && cantidad > producto.stockActual;

  function elegir(p: ProductoFinanzas) {
    setProducto(p);
    setBusqueda(p.descripcion);
    setError(null);
    // Otro producto = otro registro: nueva clave de idempotencia.
    clientUuidRef.current = nuevoUuid();
  }

  async function guardar(e: FormEvent) {
    e.preventDefault();
    if (enviandoRef.current) return;
    if (!producto) {
      setError("Elige un producto.");
      return;
    }
    if (!cantidadValida) {
      setError("La cantidad debe ser un entero entre 1 y 100.000.");
      return;
    }
    if (!fechaValida) {
      setError("La fecha no puede ser futura.");
      return;
    }
    enviandoRef.current = true;
    setIsSubmitting(true);
    setError(null);
    try {
      await recordSelfConsumption({
        productId: producto.id,
        quantity: cantidad,
        expenseDate: fecha,
        description: descripcion.trim() || undefined,
        source: "manual",
        clientUuid: clientUuidRef.current,
      });
      onSaved();
      onClose();
    } catch (err) {
      setError(mensajeError(err));
    } finally {
      enviandoRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <ModalFinanzas
      titulo="Autoconsumo"
      subtitulo="Mercancía que toma el dueño. Se valora a costo y no se marca como merma ni robo."
      icono={Coffee}
      bloqueado={isSubmitting}
      onClose={onClose}
      pie={
        <>
          <button type="button" onClick={onClose} disabled={isSubmitting} className={btnSecundario}>
            Cancelar
          </button>
          <button
            type="submit"
            form="form-autoconsumo"
            disabled={isSubmitting || !producto || !cantidadValida || !fechaValida}
            className={btnPrimario}
          >
            {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSubmitting ? "Registrando…" : "Registrar autoconsumo"}
          </button>
        </>
      }
    >
      <form id="form-autoconsumo" onSubmit={guardar} className="space-y-4">
        <div>
          <label className="relative block">
            <span className="mb-1 block text-xs font-medium text-zinc-400">Producto</span>
            <Search className="pointer-events-none absolute left-3 top-[2.15rem] h-4 w-4 text-zinc-500" aria-hidden="true" />
            <input
              value={busqueda}
              onChange={(e) => {
                setBusqueda(e.target.value);
                if (producto) setProducto(null);
              }}
              placeholder="Nombre o código de barras"
              autoComplete="off"
              disabled={isSubmitting}
              className={`${inputCls} pl-9`}
            />
          </label>
          {buscando && <p className="mt-2 text-xs text-zinc-500">Buscando…</p>}
          {errorBusqueda && <p className="mt-2 text-xs text-red-300">{errorBusqueda}</p>}
          {!producto && !buscando && busqueda.trim().length >= 2 && resultados.length === 0 && !errorBusqueda && (
            <p className="mt-2 text-xs text-zinc-500">Sin coincidencias.</p>
          )}
          {resultados.length > 0 && (
            <ul className="mt-2 max-h-56 space-y-1 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950 p-1">
              {resultados.map((p) => (
                <li key={p.id}>
                  <button
                    type="button"
                    onClick={() => elegir(p)}
                    className="flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-zinc-800"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm text-zinc-100">{p.descripcion}</span>
                      <span className="block text-[11px] text-zinc-500">
                        Stock {p.stockActual.toLocaleString("es-CO")} ·{" "}
                        {p.precioCosto > 0 ? `costo ${cop(p.precioCosto)}` : "sin costo registrado"}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-zinc-400">Cantidad (unidades)</span>
            <input
              inputMode="numeric"
              value={cantidadTxt}
              onChange={(e) => setCantidadTxt(e.target.value.replace(/\D/g, "").slice(0, 6))}
              disabled={isSubmitting}
              className={`${inputCls} tabular-nums`}
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-zinc-400">Fecha</span>
            <input
              type="date"
              value={fecha}
              max={hoy}
              onChange={(e) => setFecha(e.target.value)}
              disabled={isSubmitting}
              className={inputCls}
            />
          </label>
        </div>

        <label className="block">
          <span className="mb-1 block text-xs font-medium text-zinc-400">Nota (opcional)</span>
          <input
            value={descripcion}
            maxLength={500}
            onChange={(e) => setDescripcion(e.target.value)}
            placeholder="Ej.: mercado de la semana"
            disabled={isSubmitting}
            className={inputCls}
          />
        </label>

        {producto && cantidadValida && (
          <div className="flex items-start gap-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-400">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" aria-hidden="true" />
            <span>
              {costoExacto ? (
                <>
                  Se registrará a costo exacto:{" "}
                  <strong className="tabular-nums text-zinc-100">{cop(producto.precioCosto * cantidad)}</strong>{" "}
                  ({cantidad} × {cop(producto.precioCosto)}).
                </>
              ) : (
                <>Este producto no tiene costo registrado: el servidor lo estimará con el margen de su departamento o el margen por defecto.</>
              )}{" "}
              Se descontarán {cantidad} unidad{cantidad === 1 ? "" : "es"} del inventario.
            </span>
          </div>
        )}

        {stockCorto && (
          <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            La cantidad supera el stock actual ({producto?.stockActual.toLocaleString("es-CO")}). Solo se
            registrará si tu empresa permite vender sin stock.
          </p>
        )}

        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
      </form>
    </ModalFinanzas>
  );
}
