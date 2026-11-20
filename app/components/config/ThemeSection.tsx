"use client";

import { useSyncExternalStore } from "react";
import {
  getThemeServerSnapshot,
  getThemeSnapshot,
  setTheme,
  subscribeTheme,
  type Theme,
} from "../../lib/theme";

/**
 * Selector de apariencia (Claro / Oscuro) del módulo de Configuración.
 *
 * Es una preferencia del dispositivo, no del negocio: vive en localStorage y
 * NO se gatea por rol —un cajero puede querer el modo claro bajo la luz del
 * mostrador sin tocar nada de la operación ni de los datos.
 */

const OPCIONES: {
  value: Theme;
  label: string;
  hint: string;
  icon: React.ReactNode;
}[] = [
  {
    value: "dark",
    label: "Oscuro",
    hint: "Ideal de noche y en pantallas OLED.",
    icon: (
      <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
      </svg>
    ),
  },
  {
    value: "light",
    label: "Claro",
    hint: "Mejor legibilidad con luz directa.",
    icon: (
      <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
      </svg>
    ),
  },
];

export default function ThemeSection() {
  // El tema real vive en <html> + localStorage (lo aplica el script de <head>
  // antes del primer pintado). Aquí solo se lee ese estado externo.
  const theme = useSyncExternalStore(
    subscribeTheme,
    getThemeSnapshot,
    getThemeServerSnapshot,
  );

  return (
    <section className="relative overflow-hidden rounded-xl border border-violet-500/15 bg-zinc-900/50 p-6">
      <div className="pointer-events-none absolute -right-20 -bottom-24 h-56 w-56 rounded-full bg-violet-600/10 blur-3xl" />

      <div className="relative flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-violet-500/10 text-violet-300 ring-1 ring-violet-500/20">
          <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 3v18" />
            <path d="M12 3a9 9 0 0 1 0 18Z" fill="currentColor" stroke="none" />
          </svg>
        </span>
        <div>
          <h3 className="text-sm font-semibold text-zinc-100">Apariencia</h3>
          <p className="mt-1 max-w-md text-xs text-zinc-500">
            Elige cómo se ve la plataforma. La preferencia se guarda en este
            equipo, así que cada caja puede tener la suya.
          </p>
        </div>
      </div>

      <div
        role="radiogroup"
        aria-label="Tema de la interfaz"
        className="relative mt-6 grid gap-3 sm:grid-cols-2"
      >
        {OPCIONES.map((o) => {
          const activo = theme === o.value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={activo}
              onClick={() => setTheme(o.value)}
              className={`group flex items-start gap-3 rounded-lg border p-4 text-left transition-colors focus:outline-none focus:ring-2 focus:ring-violet-500 focus:ring-offset-2 focus:ring-offset-zinc-900 ${
                activo
                  ? "border-violet-500/40 bg-violet-600/15 shadow-[0_0_24px_-10px_rgba(139,92,246,0.9)]"
                  : "border-zinc-800 bg-zinc-900 hover:border-violet-500/25"
              }`}
            >
              <span
                className={`mt-0.5 shrink-0 transition-colors ${
                  activo ? "text-violet-300" : "text-zinc-500"
                }`}
              >
                {o.icon}
              </span>
              <span className="min-w-0 flex-1">
                <span
                  className={`block text-sm font-medium ${
                    activo ? "text-violet-200" : "text-zinc-200"
                  }`}
                >
                  {o.label}
                </span>
                <span className="mt-0.5 block text-xs text-zinc-500">{o.hint}</span>
              </span>
              {activo && (
                <svg className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M20 6 9 17l-5-5" />
                </svg>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}
