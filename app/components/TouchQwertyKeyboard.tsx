"use client";

import { memo, useCallback, useEffect, useRef } from "react";
import { Delete } from "lucide-react";

/**
 * Teclado QWERTY táctil propio del POS.
 *
 * Sustituye al teclado virtual de Android (que tapa media pantalla y empuja el
 * layout) en los pocos campos de texto de la caja. Es un componente
 * controlado: recibe `value` y emite el texto nuevo por `onChange`.
 *
 * Teclado físico (PC / caja con teclado USB): mientras está montado escucha
 * `keydown` en `window` y traduce caracteres, Backspace, Enter y Escape. Si el
 * evento nace en un `<input>`/`<textarea>` NO lo toca: ese campo ya escribe
 * por sí mismo (p. ej. un input con `inputMode="none"`) y se duplicaría.
 *
 * Los botones hacen `preventDefault` en `pointerdown` para no robar el foco:
 * un input enfocado lo sigue estando tras tocar una tecla.
 *
 * Colores: solo tokens `zinc`/`emerald`, que el tema claro redefine en
 * globals.css, así que respeta claro/oscuro sin clases `dark:`.
 */

const FILA_NUMEROS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];
const FILAS_LETRAS = [
  ["Q", "W", "E", "R", "T", "Y", "U", "I", "O", "P"],
  ["A", "S", "D", "F", "G", "H", "J", "K", "L", "Ñ"],
  ["Z", "X", "C", "V", "B", "N", "M"],
];

/** Longitud máxima por defecto: un nombre/término, no un párrafo. */
const MAX_LARGO = 60;

export type TouchQwertyKeyboardProps = {
  value: string;
  onChange: (value: string) => void;
  /** Botón verde "Listo / Cerrar" y tecla Enter del teclado físico. */
  onClose: () => void;
  /** Tecla Escape del teclado físico (por defecto, igual que `onClose`). */
  onEscape?: () => void;
  /** Escuchar el teclado físico en `window` (por defecto, sí). */
  capturarTecladoFisico?: boolean;
  /** Primera letra en mayúscula ("huevos" → "Huevos"). */
  autoMayuscula?: boolean;
  /** Mostrar la fila de dígitos 1-0 (por defecto, sí). */
  conNumeros?: boolean;
  maxLength?: number;
  className?: string;
};

function aplicarCaracter(prev: string, c: string, autoMayuscula: boolean, max: number): string {
  if (prev.length >= max) return prev;
  // Sin dobles espacios ni espacio inicial: ensucian el nombre del ítem.
  if (c === " " && (prev === "" || prev.endsWith(" "))) return prev;
  const ch = autoMayuscula && prev === "" ? c.toLocaleUpperCase("es") : c.toLocaleLowerCase("es");
  return prev + ch;
}

const TECLA =
  "flex h-12 min-w-0 flex-1 touch-manipulation select-none items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-base font-semibold text-zinc-100 hover:bg-zinc-800 active:scale-95 active:bg-zinc-800";

const TouchQwertyKeyboard = memo(function TouchQwertyKeyboard({
  value,
  onChange,
  onClose,
  onEscape,
  capturarTecladoFisico = true,
  autoMayuscula = false,
  conNumeros = true,
  maxLength = MAX_LARGO,
  className = "",
}: TouchQwertyKeyboardProps) {
  // Refs: el listener de `window` se registra una vez y lee siempre lo vigente.
  const estado = useRef({ value, onChange, onClose, onEscape, autoMayuscula, maxLength });
  useEffect(() => {
    estado.current = { value, onChange, onClose, onEscape, autoMayuscula, maxLength };
  });

  const escribir = useCallback((c: string) => {
    const s = estado.current;
    const nuevo = aplicarCaracter(s.value, c, s.autoMayuscula, s.maxLength);
    // `value` puede no haber repintado aún entre dos teclas muy seguidas.
    s.value = nuevo;
    s.onChange(nuevo);
  }, []);

  const borrar = useCallback(() => {
    const s = estado.current;
    const nuevo = s.value.slice(0, -1);
    s.value = nuevo;
    s.onChange(nuevo);
  }, []);

  const limpiar = useCallback(() => {
    estado.current.value = "";
    estado.current.onChange("");
  }, []);

  useEffect(() => {
    if (!capturarTecladoFisico) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      if (e.key.length === 1) {
        e.preventDefault();
        escribir(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        borrar();
      } else if (e.key === "Enter") {
        e.preventDefault();
        estado.current.onClose();
      } else if (e.key === "Escape") {
        e.preventDefault();
        (estado.current.onEscape ?? estado.current.onClose)();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [capturarTecladoFisico, escribir, borrar]);

  const sinFoco = (e: React.PointerEvent) => e.preventDefault();

  return (
    <div
      role="group"
      aria-label="Teclado en pantalla"
      onPointerDown={sinFoco}
      className={`space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-900 p-2 ${className}`}
    >
      {conNumeros && (
        <div className="flex gap-1">
          {FILA_NUMEROS.map((k) => (
            <button key={k} type="button" onClick={() => escribir(k)} className={`${TECLA} h-10 text-sm text-zinc-300`}>
              {k}
            </button>
          ))}
        </div>
      )}

      {FILAS_LETRAS.map((fila, i) => (
        <div key={i} className="flex gap-1">
          {fila.map((k) => (
            <button key={k} type="button" onClick={() => escribir(k)} className={TECLA}>
              {k}
            </button>
          ))}
          {i === FILAS_LETRAS.length - 1 && (
            <button
              type="button"
              onClick={borrar}
              aria-label="Borrar"
              className={`${TECLA} flex-[2] gap-1 text-sm text-zinc-300 hover:bg-red-500/10 hover:text-red-400`}
            >
              <Delete className="h-5 w-5" aria-hidden />
              <span className="hidden sm:inline">Borrar</span>
            </button>
          )}
        </div>
      ))}

      <div className="flex gap-1">
        <button type="button" onClick={limpiar} className={`${TECLA} flex-[1.5] text-sm text-zinc-400`}>
          Limpiar
        </button>
        <button type="button" onClick={() => escribir(" ")} aria-label="Espacio" className={`${TECLA} flex-[4] text-sm text-zinc-400`}>
          Espacio
        </button>
        <button
          type="button"
          onClick={() => estado.current.onClose()}
          className="flex h-12 min-w-0 flex-[2] touch-manipulation select-none items-center justify-center rounded-lg bg-emerald-600 text-sm font-semibold text-white hover:bg-emerald-500 active:scale-95"
        >
          Listo
        </button>
      </div>
    </div>
  );
});

export default TouchQwertyKeyboard;
