"use client";

import { useCallback, useEffect, useRef, useState, type ComponentType } from "react";
import { actualizarBadgeApp } from "../../lib/notifications/badge";
import { contarNoLeidas } from "../../lib/notifications/client";
import { useRolSesion } from "../../lib/useRol";
import type { PanelProps } from "./PanelNotificaciones";

/** Separación mínima entre consultas del badge al volver a la app. */
const REFRESCO_MS = 60_000;

/**
 * Campana del header. Solo existe para el administrador de la empresa: a los
 * demás RLS no les devolvería nada.
 *
 * Vive también en la caja, así que es deliberadamente liviana: un conteo al
 * montar y al volver a la app, sin sondeo continuo. El panel se descarga al
 * abrirlo y, si no hay red, la campana lo dice sin tumbar la pantalla de venta
 * (por eso `import()` a mano y no `next/dynamic`, que lanzaría al renderizar).
 */
export default function CampanaNotificaciones() {
  const { rol } = useRolSesion();
  const esAdminEmpresa = rol === "empresa_admin";

  const [noLeidas, setNoLeidas] = useState(0);
  const [Panel, setPanel] = useState<ComponentType<PanelProps> | null>(null);
  const [abierto, setAbierto] = useState(false);
  const [sinConexion, setSinConexion] = useState(false);
  const ultimaConsulta = useRef(0);

  /** La campana y el ícono de la app muestran siempre el mismo número. */
  const aplicarNoLeidas = useCallback((n: number) => {
    setNoLeidas(n);
    void actualizarBadgeApp(n);
  }, []);

  useEffect(() => {
    if (!esAdminEmpresa) return;
    let activo = true;
    const consultar = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - ultimaConsulta.current < REFRESCO_MS) return;
      ultimaConsulta.current = Date.now();
      void contarNoLeidas().then((n) => {
        if (!activo) return;
        if (n === null) ultimaConsulta.current = 0; // falló: se reintenta al volver a la app
        else aplicarNoLeidas(n);
      });
    };
    ultimaConsulta.current = 0;
    consultar();
    document.addEventListener("visibilitychange", consultar);
    return () => {
      activo = false;
      document.removeEventListener("visibilitychange", consultar);
    };
  }, [esAdminEmpresa, aplicarNoLeidas]);

  const cerrar = useCallback(() => setAbierto(false), []);

  async function abrir() {
    setSinConexion(false);
    if (!Panel) {
      try {
        const modulo = await import("./PanelNotificaciones");
        setPanel(() => modulo.default);
      } catch {
        setSinConexion(true);
        return;
      }
    }
    setAbierto(true);
  }

  if (!esAdminEmpresa) return null;

  const etiqueta = sinConexion
    ? "Notificaciones: sin conexión, toca para reintentar"
    : noLeidas > 0
      ? `Notificaciones: ${noLeidas} sin leer`
      : "Notificaciones";

  return (
    <>
      <button
        type="button"
        onClick={() => void abrir()}
        aria-label={etiqueta}
        title={etiqueta}
        aria-haspopup="dialog"
        aria-expanded={abierto}
        className={`relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors hover:bg-zinc-800 hover:text-zinc-100 ${
          sinConexion ? "border-amber-500/30 text-amber-300" : "border-zinc-800 text-zinc-400"
        }`}
      >
        <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {noLeidas > 0 && (
          <span
            aria-hidden="true"
            className="absolute -right-1.5 -top-1.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-red-600 px-1 text-[11px] font-semibold tabular-nums text-white"
          >
            {noLeidas > 9 ? "9+" : noLeidas}
          </span>
        )}
      </button>
      {abierto && Panel && <Panel onClose={cerrar} onNoLeidas={aplicarNoLeidas} />}
    </>
  );
}
