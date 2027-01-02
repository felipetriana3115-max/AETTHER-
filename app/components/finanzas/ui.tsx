"use client";

import { useEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDownRight, ArrowUpRight, Minus, X, type LucideIcon } from "lucide-react";
import { formatCOP } from "../../lib/data-model";
import { FinanzasError } from "../../lib/finanzas";

// ── Números seguros ─────────────────────────────────────────────────────────

/** Número finito o 0. Nunca deja pasar NaN, ±Infinity ni -0. */
export function safe(n: number | null | undefined): number {
  return typeof n === "number" && Number.isFinite(n) && n !== 0 ? n : 0;
}

/** Pesos sin decimales; redondea antes para no pintar "-$ 0". */
export function cop(n: number | null | undefined): string {
  const r = Math.round(safe(n));
  return formatCOP(r === 0 ? 0 : r);
}

/** "37,5 %" o "—" cuando no hay base (null / no finito). */
export function pctTxt(n: number | null | undefined, digits = 1): string {
  if (typeof n !== "number" || !Number.isFinite(n)) return "—";
  return `${n.toLocaleString("es-CO", { maximumFractionDigits: digits })} %`;
}

/** Variación porcentual cur vs prev; null si el periodo anterior no tiene base. */
export function variacionPct(cur: number, prev: number): number | null {
  const c = safe(cur);
  const p = safe(prev);
  if (p === 0) return null;
  const v = ((c - p) / Math.abs(p)) * 100;
  return Number.isFinite(v) ? v : null;
}

/** Parsea un monto escrito a mano ("45.000", "45000,50", "$ 12.000"). */
export function parseMonto(raw: string): number | null {
  const limpio = raw.replace(/[^\d,.-]/g, "");
  if (!limpio) return null;
  // Formato colombiano: punto = miles, coma = decimales.
  const normal = limpio.replace(/\./g, "").replace(",", ".");
  const n = Number(normal);
  return Number.isFinite(n) ? n : null;
}

/** Mensaje legible de cualquier error (FinanzasError trae el contexto). */
export function mensajeError(e: unknown): string {
  if (e instanceof FinanzasError) return e.message;
  if (e instanceof Error && e.message) return e.message;
  return "Ocurrió un error inesperado.";
}

/** UUID v4 para idempotencia; respaldo si `crypto.randomUUID` no existe. */
export function nuevoUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ── Insignia de variación vs. periodo anterior ──────────────────────────────

/**
 * `subirEsBueno` decide el color: en ingresos subir es bueno; en costos y
 * egresos, subir es malo. Sin base previa se muestra neutro.
 */
export function VariacionBadge({ valor, subirEsBueno }: { valor: number | null; subirEsBueno: boolean }) {
  if (valor === null) {
    return (
      <span className="inline-flex items-center gap-1 rounded-md bg-zinc-800 px-1.5 py-0.5 text-[11px] font-medium text-zinc-400">
        <Minus className="h-3 w-3" aria-hidden="true" />
        Sin base previa
      </span>
    );
  }
  const plano = Math.abs(valor) < 0.05;
  const sube = valor > 0;
  const bueno = plano ? null : sube === subirEsBueno;
  const Icono: LucideIcon = plano ? Minus : sube ? ArrowUpRight : ArrowDownRight;
  const tono =
    bueno === null
      ? "bg-zinc-800 text-zinc-400"
      : bueno
        ? "bg-emerald-500/10 text-emerald-300"
        : "bg-red-500/10 text-red-300";
  const acotado = Math.max(-999, Math.min(999, valor));
  return (
    <span className={`inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-semibold tabular-nums ${tono}`}>
      <Icono className="h-3 w-3" aria-hidden="true" />
      {plano ? "0 %" : `${sube ? "+" : ""}${acotado.toLocaleString("es-CO", { maximumFractionDigits: 1 })} %`}
      <span className="sr-only"> frente al periodo anterior</span>
    </span>
  );
}

// ── Modal base (portal a <body>) ────────────────────────────────────────────

type ModalProps = {
  titulo: string;
  subtitulo?: string;
  icono: LucideIcon;
  /** Mientras es true, ni Escape ni el fondo cierran (evita perder el envío). */
  bloqueado: boolean;
  onClose: () => void;
  children: ReactNode;
  pie: ReactNode;
  ancho?: "md" | "lg";
};

export function ModalFinanzas({ titulo, subtitulo, icono: Icono, bloqueado, onClose, children, pie, ancho = "md" }: ModalProps) {
  // Escape cierra salvo durante un envío.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !bloqueado) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [bloqueado, onClose]);

  // Bloquea el scroll del fondo mientras el modal está montado.
  useEffect(() => {
    const overflowPrevio = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = overflowPrevio;
    };
  }, []);

  // En móvil el alto lo limita el propio fondo (`max-h-full` más su margen superior
  // con la zona segura), no `dvh`: Safari < 15.4 y Chrome < 108 ignoran esa unidad
  // y una lista larga empujaba el encabezado fuera de la pantalla.
  const panel = (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/60 pt-[max(2rem,calc(env(safe-area-inset-top)+0.5rem))] backdrop-blur-sm sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={titulo}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !bloqueado) onClose();
      }}
    >
      <div
        className={`flex max-h-full w-full flex-col overflow-hidden rounded-t-2xl border border-zinc-800 bg-zinc-900 shadow-2xl sm:max-h-[85vh] sm:rounded-2xl ${
          ancho === "lg" ? "sm:max-w-2xl" : "sm:max-w-lg"
        }`}
      >
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-zinc-800 px-4 py-3 sm:p-5">
          <div className="min-w-0">
            <h3 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
              <Icono className="h-5 w-5 text-violet-400" aria-hidden="true" />
              {titulo}
            </h3>
            {subtitulo && <p className="mt-0.5 text-xs text-zinc-500">{subtitulo}</p>}
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={bloqueado}
            aria-label="Cerrar"
            className="touch-manipulation rounded-lg p-2 text-zinc-400 transition-colors hover:bg-zinc-800 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <X className="h-5 w-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-5">{children}</div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-zinc-800 px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
          {pie}
        </div>
      </div>
    </div>
  );

  return createPortal(panel, document.body);
}

export const inputCls =
  "w-full rounded-xl border border-zinc-700 bg-zinc-950 px-3 py-2.5 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500 disabled:opacity-60";

export const btnPrimario =
  "inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl bg-violet-600 px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-violet-500 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50";

export const btnSecundario =
  "inline-flex touch-manipulation items-center justify-center gap-2 rounded-xl border border-zinc-700 px-4 py-2.5 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50";
