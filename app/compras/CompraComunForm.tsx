"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Marca que distingue una "compra común" en `public.compras.eta` (sin columnas nuevas). */
export const COMPRA_COMUN = "Compra común";

export type CompraComunInput = {
  descripcion: string;
  proveedor: string | null;
  unidades: number;
  costo: number;
};

type Props = {
  open: boolean;
  suppliers: string[];
  onClose: () => void;
  onSubmit: (input: CompraComunInput) => Promise<void>;
};

const INPUT =
  "w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 outline-none transition-colors focus:border-violet-500/60 focus:ring-1 focus:ring-violet-500/40";

/**
 * Registro rápido de una compra/gasto del día (bolsas, hielo, transporte…).
 * Se guarda en `public.compras` como orden "Recibido" SIN vínculo al catálogo y
 * sin llamar a `recibir_compra`: suma a los costos de compras pero NO toca el
 * inventario.
 */
export default function CompraComunForm({ open, suppliers, onClose, onSubmit }: Props) {
  const [descripcion, setDescripcion] = useState("");
  const [proveedor, setProveedor] = useState("");
  const [unidades, setUnidades] = useState("1");
  const [costo, setCosto] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const firstRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setDescripcion("");
    setProveedor("");
    setUnidades("1");
    setCosto("");
    setError(null);
    setSaving(false);
    firstRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const handleSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      if (saving) return;
      const desc = descripcion.trim();
      const u = Number.parseInt(unidades, 10);
      const c = Number.parseFloat(costo);
      if (!desc) {
        setError("Describe qué se compró.");
        return;
      }
      if (!Number.isFinite(u) || u <= 0) {
        setError("La cantidad debe ser un número mayor que 0.");
        return;
      }
      if (!Number.isFinite(c) || c <= 0) {
        setError("El costo total debe ser mayor que 0.");
        return;
      }
      setSaving(true);
      try {
        await onSubmit({ descripcion: desc, proveedor: proveedor.trim() || null, unidades: u, costo: c });
      } finally {
        setSaving(false);
      }
      onClose();
    },
    [saving, descripcion, proveedor, unidades, costo, onSubmit, onClose],
  );

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="compra-comun-title"
      className="fixed inset-0 z-50 flex items-center justify-center p-4"
    >
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} aria-hidden="true" />

      <div className="relative flex max-h-full w-full max-w-md flex-col overflow-hidden rounded-xl border border-violet-500/30 bg-zinc-950 shadow-2xl shadow-violet-950/50 ring-1 ring-violet-500/10">
        <div className="relative flex items-center justify-between border-b border-zinc-800 p-5">
          <div>
            <h3 id="compra-comun-title" className="text-sm font-semibold text-zinc-100">
              Compra común
            </h3>
            <p className="mt-0.5 text-xs text-zinc-500">Gasto o compra rápida del día · no afecta el inventario</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar"
            className="rounded-md p-1 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
          >
            <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 overflow-y-auto p-5">
          <div className="space-y-1.5">
            <label htmlFor="cc-desc" className="block text-xs font-medium text-zinc-400">
              Descripción / artículo
            </label>
            <input
              id="cc-desc"
              ref={firstRef}
              type="text"
              value={descripcion}
              onChange={(e) => setDescripcion(e.target.value)}
              placeholder="Ej.: Bolsas, hielo, transporte…"
              className={INPUT}
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="cc-prov" className="block text-xs font-medium text-zinc-400">
              Proveedor <span className="text-zinc-600">(opcional)</span>
            </label>
            <input
              id="cc-prov"
              type="text"
              list="cc-prov-list"
              value={proveedor}
              onChange={(e) => setProveedor(e.target.value)}
              placeholder="Tienda, mercado, persona…"
              className={INPUT}
            />
            <datalist id="cc-prov-list">
              {suppliers.map((s) => (
                <option key={s} value={s} />
              ))}
            </datalist>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="cc-units" className="block text-xs font-medium text-zinc-400">
                Cantidad
              </label>
              <input
                id="cc-units"
                type="number"
                min={1}
                step={1}
                inputMode="numeric"
                value={unidades}
                onChange={(e) => setUnidades(e.target.value)}
                className={`${INPUT} tabular-nums`}
              />
            </div>
            <div className="space-y-1.5">
              <label htmlFor="cc-cost" className="block text-xs font-medium text-zinc-400">
                Costo total (COP)
              </label>
              <input
                id="cc-cost"
                type="number"
                min={0}
                step="any"
                inputMode="decimal"
                value={costo}
                onChange={(e) => setCosto(e.target.value)}
                placeholder="0"
                className={`${INPUT} tabular-nums`}
              />
            </div>
          </div>

          {error && (
            <div className="rounded-lg border border-red-500/20 bg-red-500/10 px-3 py-2 text-xs text-red-300">{error}</div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-2 rounded-lg border border-violet-500/30 bg-violet-600/20 px-3 py-2 text-xs font-medium text-violet-100 transition-colors hover:bg-violet-600/30 disabled:opacity-60"
            >
              {saving ? "Guardando…" : "Registrar compra"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
