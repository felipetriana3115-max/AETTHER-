"use client";

import { useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Loader2, Package, ReceiptText, Store, Wallet, CircleDollarSign, type LucideIcon } from "lucide-react";
import { hoyNegocioISO } from "../../lib/analitica-ventas";
import { createCashExpense, type ManualCashExpenseCategory } from "../../lib/finanzas";
import { ModalFinanzas, btnPrimario, btnSecundario, cop, inputCls, mensajeError, parseMonto } from "./ui";

const OPCIONES: ReadonlyArray<{
  valor: ManualCashExpenseCategory;
  etiqueta: string;
  ayuda: string;
  icono: LucideIcon;
}> = [
  { valor: "store_expense", etiqueta: "Gasto del local", ayuda: "Arriendo, servicios, sueldos, bolsas…", icono: Store },
  { valor: "owner_draw", etiqueta: "Retiro personal", ayuda: "Dinero que el dueño saca para sí", icono: Wallet },
  { valor: "inventory", etiqueta: "Pago de mercancía", ayuda: "Flujo de caja; no cuenta como costo de lo vendido", icono: Package },
  { valor: "other", etiqueta: "Otro gasto", ayuda: "Gasto del negocio no clasificado", icono: CircleDollarSign },
];

type Props = {
  onClose: () => void;
  /** Se invoca solo tras un guardado exitoso (refresca el reporte). */
  onSaved: () => void;
};

export default function RegistrarSalidaModal({ onClose, onSaved }: Props) {
  const hoy = hoyNegocioISO();
  const [categoria, setCategoria] = useState<ManualCashExpenseCategory>("store_expense");
  const [montoTxt, setMontoTxt] = useState("");
  const [fecha, setFecha] = useState(hoy);
  const [descripcion, setDescripcion] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Candado síncrono: el estado tarda un render; el ref corta el doble clic.
  const enviandoRef = useRef(false);

  const monto = parseMonto(montoTxt);
  const montoValido = monto !== null && monto > 0;
  const fechaValida = /^\d{4}-\d{2}-\d{2}$/.test(fecha) && fecha <= hoy;

  async function guardar(e: FormEvent) {
    e.preventDefault();
    if (enviandoRef.current) return;
    if (!montoValido || monto === null) {
      setError("Escribe un monto mayor que cero.");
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
      await createCashExpense({
        category: categoria,
        amount: monto,
        expenseDate: fecha,
        description: descripcion.trim() || undefined,
        source: "manual",
      });
      onSaved();
      onClose();
    } catch (err) {
      // Error: el modal sigue abierto con los datos para reintentar.
      setError(mensajeError(err));
    } finally {
      enviandoRef.current = false;
      setIsSubmitting(false);
    }
  }

  return (
    <ModalFinanzas
      titulo="Registrar salida"
      subtitulo="Dinero que sale del negocio. No modifica el arqueo de caja."
      icono={ReceiptText}
      bloqueado={isSubmitting}
      onClose={onClose}
      pie={
        <>
          <button type="button" onClick={onClose} disabled={isSubmitting} className={btnSecundario}>
            Cancelar
          </button>
          <button
            type="submit"
            form="form-registrar-salida"
            disabled={isSubmitting || !montoValido || !fechaValida}
            className={btnPrimario}
          >
            {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            {isSubmitting ? "Guardando…" : "Guardar salida"}
          </button>
        </>
      }
    >
      <form id="form-registrar-salida" onSubmit={guardar} className="space-y-4">
        <fieldset disabled={isSubmitting}>
          <legend className="mb-2 text-xs font-medium text-zinc-400">Tipo de salida</legend>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {OPCIONES.map((o) => {
              const activo = o.valor === categoria;
              const Icono = o.icono;
              return (
                <button
                  key={o.valor}
                  type="button"
                  onClick={() => setCategoria(o.valor)}
                  aria-pressed={activo}
                  className={`flex items-start gap-2.5 rounded-xl border p-3 text-left transition-colors ${
                    activo
                      ? "border-violet-500 bg-violet-500/10"
                      : "border-zinc-800 bg-zinc-950 hover:border-zinc-700"
                  }`}
                >
                  <Icono className={`mt-0.5 h-4 w-4 shrink-0 ${activo ? "text-violet-300" : "text-zinc-500"}`} aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-zinc-100">{o.etiqueta}</span>
                    <span className="block text-[11px] text-zinc-500">{o.ayuda}</span>
                  </span>
                </button>
              );
            })}
          </div>
        </fieldset>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-zinc-400">Monto (COP)</span>
            <input
              inputMode="decimal"
              autoComplete="off"
              value={montoTxt}
              onChange={(e) => setMontoTxt(e.target.value)}
              placeholder="45.000"
              disabled={isSubmitting}
              className={`${inputCls} tabular-nums`}
            />
            {montoValido && <span className="mt-1 block text-[11px] text-zinc-500">{cop(monto)}</span>}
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
          <span className="mb-1 block text-xs font-medium text-zinc-400">Descripción (opcional)</span>
          <input
            value={descripcion}
            maxLength={500}
            onChange={(e) => setDescripcion(e.target.value)}
            placeholder="Ej.: recibo de la luz de diciembre"
            disabled={isSubmitting}
            className={inputCls}
          />
        </label>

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
