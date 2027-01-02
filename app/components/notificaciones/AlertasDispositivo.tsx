"use client";

import { useEffect, useState } from "react";
import { Info } from "lucide-react";
import { darDeBajaDispositivo } from "../../lib/notifications/baja-dispositivo";
import { activarDispositivo, estadoDispositivo, type EstadoDispositivo } from "../../lib/notifications/dispositivo";
import { MAX_PUSH_DIA } from "../../lib/notifications/engine";
import { ToggleRow } from "../config/primitives";
import { mensajeError } from "../finanzas/ui";

/** Por qué no se puede activar; null = se puede con el interruptor. */
const AVISO: Record<EstadoDispositivo, string | null> = {
  activo: null,
  inactivo: null,
  "ios-sin-instalar":
    "Para recibir alertas en iPhone, agrega Aether a tu pantalla de inicio: toca Compartir y luego “Agregar a inicio”.",
  bloqueado: "Las notificaciones están bloqueadas. Actívalas para Aether en los ajustes del navegador o del celular.",
  "no-soportado": "Este navegador no admite notificaciones push.",
};

/** Interruptor "Alertas en este celular", visible arriba en el panel. */
export default function AlertasDispositivo() {
  const [estado, setEstado] = useState<EstadoDispositivo | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let activo = true;
    estadoDispositivo()
      .then((e) => {
        if (activo) setEstado(e);
      })
      .catch((e: unknown) => {
        if (!activo) return;
        setEstado("inactivo");
        setError(mensajeError(e));
      });
    return () => {
      activo = false;
    };
  }, []);

  async function cambiar(encender: boolean) {
    if (ocupado) return;
    setOcupado(true);
    setError(null);
    try {
      if (encender) {
        setEstado(await activarDispositivo());
      } else {
        await darDeBajaDispositivo();
        setEstado("inactivo");
      }
    } catch (e) {
      setError(mensajeError(e));
    } finally {
      setOcupado(false);
    }
  }

  const aviso = estado ? AVISO[estado] : null;
  return (
    <div className="rounded-xl border border-zinc-800 bg-zinc-950 p-3.5">
      {aviso ? (
        <p className="flex items-start gap-2 text-xs text-zinc-400">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-violet-400" aria-hidden="true" />
          {aviso}
        </p>
      ) : (
        <ToggleRow
          label="Alertas en este celular"
          description={
            ocupado
              ? "Guardando…"
              : estado === "activo"
                ? `Activadas · máximo ${MAX_PUSH_DIA} avisos push al día. El resto queda en esta lista.`
                : "Recíbelas aunque Aether esté cerrada"
          }
          checked={estado === "activo"}
          disabled={estado === null || ocupado}
          onChange={(v) => void cambiar(v)}
        />
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {error}
        </p>
      )}
    </div>
  );
}
