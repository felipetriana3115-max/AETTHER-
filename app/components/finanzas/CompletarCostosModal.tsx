"use client";

import { useEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Percent, Tags } from "lucide-react";
import {
  actualizarCostoProducto,
  listProductosSinCosto,
  saveFinancialSettings,
  type FinancialSettings,
  type ProductoFinanzas,
} from "../../lib/finanzas";
import { ModalFinanzas, btnPrimario, btnSecundario, cop, inputCls, mensajeError, parseMonto } from "./ui";

type Props = {
  /** Ajustes vigentes (del reporte); se conservan al cambiar solo el margen. */
  settings: FinancialSettings;
  /** Solo el admin del tenant puede cambiar el margen (RLS lo exige). */
  puedeMargen: boolean;
  /** Requiere permiso de inventario para editar costos de productos. */
  puedeCostos: boolean;
  onClose: () => void;
  onSaved: () => void;
};

/**
 * Sube la cobertura de costos reales: registra `precio_costo` de los productos
 * que no lo tienen y/o ajusta el margen por defecto con el que se estiman.
 */
export default function CompletarCostosModal({ settings, puedeMargen, puedeCostos, onClose, onSaved }: Props) {
  const [productos, setProductos] = useState<ProductoFinanzas[]>([]);
  const [total, setTotal] = useState(0);
  const [cargando, setCargando] = useState(true);
  const [errorCarga, setErrorCarga] = useState<string | null>(null);
  const [costos, setCostos] = useState<Record<string, string>>({});
  const [erroresFila, setErroresFila] = useState<Record<string, string>>({});
  const [margenTxt, setMargenTxt] = useState(String(settings.defaultGrossMarginPct));
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const enviandoRef = useRef(false);

  useEffect(() => {
    let activo = true;
    listProductosSinCosto(50)
      .then((r) => {
        if (!activo) return;
        setProductos(r.items);
        setTotal(r.total);
      })
      .catch((e: unknown) => {
        if (activo) setErrorCarga(mensajeError(e));
      })
      .finally(() => {
        if (activo) setCargando(false);
      });
    return () => {
      activo = false;
    };
  }, []);

  // Porcentaje: aquí el punto o la coma son decimales ("25.5" = "25,5").
  const margenLimpio = margenTxt.trim().replace(",", ".");
  const margenNum = /^\d+(\.\d+)?$/.test(margenLimpio) ? Number(margenLimpio) : null;
  const margenValido = margenNum !== null && margenNum >= 0 && margenNum < 100;
  const margenCambio = margenValido && margenNum !== settings.defaultGrossMarginPct;

  const pendientes = productos
    .map((p) => ({ p, costo: parseMonto(costos[p.id] ?? "") }))
    .filter((x): x is { p: ProductoFinanzas; costo: number } => x.costo !== null && x.costo > 0);

  const hayCambios = pendientes.length > 0 || (puedeMargen && margenCambio);

  async function guardar() {
    if (enviandoRef.current || !hayCambios) return;
    enviandoRef.current = true;
    setIsSubmitting(true);
    setError(null);
    setAviso(null);
    const nuevosErrores: Record<string, string> = {};
    const guardados = new Set<string>();
    let errorMargen: string | null = null;
    let algoGuardado = false;

    try {
      if (puedeMargen && margenCambio && margenNum !== null) {
        try {
          await saveFinancialSettings({ ...settings, defaultGrossMarginPct: Math.round(margenNum * 100) / 100 });
          algoGuardado = true;
        } catch (e) {
          errorMargen = mensajeError(e);
        }
      }
      // Secuencial: un error por fila no detiene a las demás, y no se dispara
      // una ráfaga de UPDATE concurrentes sobre el mismo catálogo.
      for (const { p, costo } of pendientes) {
        try {
          await actualizarCostoProducto(p, costo);
          guardados.add(p.id);
          algoGuardado = true;
        } catch (e) {
          nuevosErrores[p.id] = mensajeError(e);
        }
      }

      setErroresFila(nuevosErrores);
      if (guardados.size > 0) {
        setProductos((prev) => prev.filter((p) => !guardados.has(p.id)));
        setTotal((t) => Math.max(0, t - guardados.size));
        setCostos((prev) => {
          const next = { ...prev };
          for (const id of guardados) delete next[id];
          return next;
        });
      }
      if (algoGuardado) onSaved();

      const fallas = Object.keys(nuevosErrores).length + (errorMargen ? 1 : 0);
      if (fallas === 0) {
        onClose();
        return;
      }
      setError(errorMargen ?? `No se pudieron guardar ${Object.keys(nuevosErrores).length} costo(s). Revisa las filas marcadas.`);
      if (guardados.size > 0) setAviso(`${guardados.size} costo(s) guardado(s).`);
    } finally {
      enviandoRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <ModalFinanzas
      titulo="Completar costos"
      subtitulo="Cada costo real reemplaza una estimación en el reporte."
      icono={Tags}
      bloqueado={isSubmitting}
      onClose={onClose}
      ancho="lg"
      pie={
        <>
          <button type="button" onClick={onClose} disabled={isSubmitting} className={btnSecundario}>
            Cerrar
          </button>
          <button type="button" onClick={guardar} disabled={isSubmitting || !hayCambios} className={btnPrimario}>
            {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSubmitting ? "Guardando…" : "Guardar cambios"}
          </button>
        </>
      }
    >
      <div className="space-y-5">
        <section className="rounded-xl border border-zinc-800 bg-zinc-950 p-4">
          <label className="block">
            <span className="mb-1 flex items-center gap-1.5 text-xs font-medium text-zinc-400">
              <Percent className="h-3.5 w-3.5" aria-hidden="true" />
              Margen bruto estimado por defecto
            </span>
            <input
              inputMode="decimal"
              value={margenTxt}
              onChange={(e) => setMargenTxt(e.target.value)}
              disabled={isSubmitting || !puedeMargen}
              className={`${inputCls} max-w-[10rem] tabular-nums`}
            />
          </label>
          <p className="mt-2 text-[11px] text-zinc-500">
            Se usa solo cuando un producto no tiene costo ni hay costos en su departamento. Con 25 %, una
            venta de {cop(10000)} se estima con un costo de {cop(7500)}.
            {!puedeMargen && " Solo el administrador puede cambiarlo."}
          </p>
          {margenTxt.trim() !== "" && !margenValido && (
            <p className="mt-1 text-[11px] text-red-300">Debe estar entre 0 y 99,99.</p>
          )}
        </section>

        <section>
          <div className="mb-2 flex items-baseline justify-between gap-2">
            <h4 className="text-sm font-semibold text-zinc-100">Productos sin costo</h4>
            {!cargando && !errorCarga && (
              <span className="text-xs text-zinc-500">
                {total.toLocaleString("es-CO")} en total{total > productos.length ? ` · mostrando ${productos.length}` : ""}
              </span>
            )}
          </div>

          {!puedeCostos && (
            <p className="mb-2 text-xs text-amber-300">Necesitas el permiso de inventario para registrar costos.</p>
          )}
          {cargando ? (
            <p className="py-6 text-center text-sm text-zinc-500">Cargando…</p>
          ) : errorCarga ? (
            <p className="py-6 text-center text-sm text-red-300">{errorCarga}</p>
          ) : productos.length === 0 ? (
            <p className="flex items-center justify-center gap-2 py-6 text-sm text-emerald-300">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
              Todos los productos tienen costo.
            </p>
          ) : (
            <ul className="space-y-2">
              {productos.map((p) => {
                const errFila = erroresFila[p.id];
                return (
                  <li
                    key={p.id}
                    className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3 ${
                      errFila ? "border-red-500/40 bg-red-500/5" : "border-zinc-800 bg-zinc-950"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm text-zinc-100">{p.descripcion}</p>
                      <p className="text-[11px] text-zinc-500">
                        Precio de venta {p.precioVenta > 0 ? cop(p.precioVenta) : "sin definir"}
                      </p>
                      {errFila && <p className="mt-1 text-[11px] text-red-300">{errFila}</p>}
                    </div>
                    <input
                      inputMode="decimal"
                      aria-label={`Costo de ${p.descripcion}`}
                      placeholder="Costo"
                      value={costos[p.id] ?? ""}
                      onChange={(e) => setCostos((prev) => ({ ...prev, [p.id]: e.target.value }))}
                      disabled={isSubmitting || !puedeCostos}
                      className={`${inputCls} w-32 tabular-nums`}
                    />
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {aviso && <p className="text-xs text-emerald-300">{aviso}</p>}
        {error && (
          <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            {error}
          </p>
        )}
      </div>
    </ModalFinanzas>
  );
}
