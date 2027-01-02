"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Bell, Check, CheckCircle2, Loader2, OctagonAlert, Settings, type LucideIcon } from "lucide-react";
import {
  MAX_VISIBLES,
  contarNoLeidas,
  listarNotificaciones,
  marcarLeidas,
  ordenarNotificaciones,
  type Notificacion,
} from "../../lib/notifications/client";
import { ACCIONES, type Severidad } from "../../lib/notifications/engine";
import { ModalFinanzas, btnSecundario, mensajeError } from "../finanzas/ui";
import AlertasDispositivo from "./AlertasDispositivo";
import PreferenciasNotificaciones from "./PreferenciasNotificaciones";

export type PanelProps = {
  onClose: () => void;
  /** Mantiene el badge de la campana al día sin volver a consultar. */
  onNoLeidas: (n: number) => void;
};

/** Mismos tonos que el semáforo de Capa 2; los tokens ya resuelven claro/oscuro. */
const ESTILO: Record<Severidad, { icono: LucideIcon; etiqueta: string; caja: string; texto: string }> = {
  critical: { icono: OctagonAlert, etiqueta: "Crítica", caja: "border-red-500/30 bg-red-500/10", texto: "text-red-300" },
  warning: { icono: AlertTriangle, etiqueta: "Advertencia", caja: "border-amber-500/30 bg-amber-500/10", texto: "text-amber-300" },
  positive: { icono: CheckCircle2, etiqueta: "Buena noticia", caja: "border-emerald-500/30 bg-emerald-500/10", texto: "text-emerald-300" },
};

const FMT_FECHA = new Intl.DateTimeFormat("es-CO", {
  timeZone: "America/Bogota",
  day: "numeric",
  month: "short",
  hour: "numeric",
  minute: "2-digit",
});

export default function PanelNotificaciones({ onClose, onNoLeidas }: PanelProps) {
  const router = useRouter();
  const [lista, setLista] = useState<Notificacion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [intento, setIntento] = useState(0);
  const [enPreferencias, setEnPreferencias] = useState(false);
  const ultimaMarca = useRef(0);

  useEffect(() => {
    let activo = true;
    listarNotificaciones()
      .then((l) => {
        if (!activo) return;
        setLista(l);
        setError(null);
        // Con la lista llena puede haber más sin leer: vale el conteo de la campana.
        if (l.length < MAX_VISIBLES) onNoLeidas(l.filter((n) => !n.leida).length);
      })
      .catch((e: unknown) => {
        if (activo) setError(mensajeError(e));
      });
    return () => {
      activo = false;
    };
  }, [intento, onNoLeidas]);

  const pendientes = (lista ?? []).filter((n) => !n.leida);

  /** Optimista: se pinta ya y, si el servidor falla, se recarga lo real. */
  async function marcar(ids: string[]) {
    if (!lista || ids.length === 0) return;
    const marca = ++ultimaMarca.current;
    const nueva = lista.map((n) => (ids.includes(n.id) ? { ...n, leida: true } : n));
    setLista(ordenarNotificaciones(nueva));
    onNoLeidas(nueva.filter((n) => !n.leida).length);
    try {
      await marcarLeidas(ids);
      // Conteo real: puede haber pendientes que no caben en el panel.
      const quedan = await contarNoLeidas();
      if (quedan !== null && marca === ultimaMarca.current) onNoLeidas(quedan);
    } catch (e) {
      setError(mensajeError(e));
      setIntento((i) => i + 1);
    }
  }

  function ejecutar(n: Notificacion) {
    if (n.actionType === "none") return;
    if (!n.leida) void marcar([n.id]);
    onClose();
    router.push(ACCIONES[n.actionType].ruta);
  }

  return (
    <ModalFinanzas
      titulo={enPreferencias ? "Preferencias de alertas" : "Notificaciones"}
      subtitulo={enPreferencias ? "Elige qué temas quieres recibir." : "Lo importante de tu negocio, sin ruido."}
      icono={enPreferencias ? Settings : Bell}
      bloqueado={false}
      onClose={onClose}
      pie={
        enPreferencias ? (
          <button type="button" onClick={() => setEnPreferencias(false)} className={btnSecundario}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Volver
          </button>
        ) : (
          <>
            <button type="button" onClick={() => setEnPreferencias(true)} className={`${btnSecundario} mr-auto`}>
              <Settings className="h-4 w-4" aria-hidden="true" />
              Preferencias
            </button>
            {pendientes.length > 0 && (
              <button type="button" onClick={() => void marcar(pendientes.map((n) => n.id))} className={btnSecundario}>
                <Check className="h-4 w-4" aria-hidden="true" />
                Marcar todas
              </button>
            )}
          </>
        )
      }
    >
      {enPreferencias ? (
        <PreferenciasNotificaciones />
      ) : (
        <div className="space-y-3">
          <AlertasDispositivo />
          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 flex-1">{error}</span>
              <button type="button" onClick={() => setIntento((i) => i + 1)} className="shrink-0 font-semibold underline">
                Reintentar
              </button>
            </div>
          )}
          {lista === null && !error && (
            <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-zinc-500">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              Cargando…
            </p>
          )}
          {lista?.length === 0 && (
            <div className="py-10 text-center">
              <p className="text-sm text-zinc-300">No tienes notificaciones</p>
              <p className="mt-1 text-xs text-zinc-500">Te avisaremos cuando haya algo que valga la pena revisar.</p>
            </div>
          )}
          {lista && lista.length > 0 && (
            <ul className="space-y-3">
              {lista.map((n) => (
                <Tarjeta key={n.id} n={n} onLeida={() => void marcar([n.id])} onAccion={() => ejecutar(n)} />
              ))}
            </ul>
          )}
        </div>
      )}
    </ModalFinanzas>
  );
}

function Tarjeta({ n, onLeida, onAccion }: { n: Notificacion; onLeida: () => void; onAccion: () => void }) {
  const { icono: Icono, etiqueta, caja, texto } = ESTILO[n.severity];
  const productos = n.actionPayload.productos ?? [];
  const ocultos = Math.max(0, (n.actionPayload.total ?? productos.length) - productos.length);

  return (
    <li className={`rounded-xl border p-3.5 ${n.leida ? "border-zinc-800 bg-zinc-950" : caja}`}>
      <div className="flex items-start gap-3">
        <Icono className={`mt-0.5 h-4 w-4 shrink-0 ${n.leida ? "text-zinc-500" : texto}`} aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className={`break-words text-sm font-semibold ${n.leida ? "text-zinc-300" : "text-zinc-100"}`}>{n.title}</p>
          <p className="mt-1 break-words text-xs text-zinc-400">{n.message}</p>

          {productos.length > 0 && (
            <details className="mt-2 text-xs">
              <summary className="cursor-pointer font-medium text-violet-300">Ver lista</summary>
              <ul className="mt-2 divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900">
                {productos.map((p) => (
                  <li key={p.id} className="px-3 py-2">
                    <p className="break-words font-medium text-zinc-200">{p.nombre}</p>
                    <p className="text-zinc-500">{p.detalle}</p>
                  </li>
                ))}
                {ocultos > 0 && <li className="px-3 py-2 text-zinc-500">Y {ocultos} más</li>}
              </ul>
            </details>
          )}

          <p className="mt-2 text-[11px] text-zinc-500">
            {etiqueta} · {FMT_FECHA.format(new Date(n.createdAt))}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {n.actionType !== "none" && (
              <button
                type="button"
                onClick={onAccion}
                className="touch-manipulation rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white transition hover:bg-violet-500 active:scale-95"
              >
                {ACCIONES[n.actionType].etiqueta}
              </button>
            )}
            {!n.leida && (
              <button
                type="button"
                onClick={onLeida}
                className="touch-manipulation rounded-lg border border-zinc-700 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 active:scale-95"
              >
                Marcar leída
              </button>
            )}
          </div>
        </div>
      </div>
    </li>
  );
}
