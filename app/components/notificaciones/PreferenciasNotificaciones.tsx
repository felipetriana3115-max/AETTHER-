"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { guardarPreferencia, leerPreferencias, type PreferenciasUsuario } from "../../lib/notifications/client";
import { ToggleRow } from "../config/primitives";
import { mensajeError } from "../finanzas/ui";

type Clave = keyof PreferenciasUsuario;

const CATEGORIAS: ReadonlyArray<{ clave: Clave; etiqueta: string; ayuda: string }> = [
  { clave: "push", etiqueta: "Push en todos mis dispositivos", ayuda: "Apágalo para recibir todo solo en la campana" },
  { clave: "compras", etiqueta: "Compras por rotación", ayuda: "Qué reponer, qué no comprar y órdenes demoradas" },
  { clave: "billetera", etiqueta: "Billetera del dueño", ayuda: "Retiros, gastos por revisar o disminuir y fondo de reserva" },
  { clave: "costos", etiqueta: "Costos incompletos", ayuda: "Costos estimados y ventas registradas como “Varios”" },
  { clave: "equilibrio", etiqueta: "Punto de equilibrio", ayuda: "Meta diaria y ventas que faltan para cubrir los gastos del mes" },
];

/** Pausa general e interruptores por categoría. Cada cambio se guarda al instante. */
export default function PreferenciasNotificaciones() {
  const [pref, setPref] = useState<PreferenciasUsuario | null>(null);
  const [guardando, setGuardando] = useState<Clave | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let activo = true;
    leerPreferencias()
      .then((p) => {
        if (activo) setPref(p);
      })
      .catch((e: unknown) => {
        if (activo) setError(mensajeError(e));
      });
    return () => {
      activo = false;
    };
  }, []);

  async function cambiar(clave: Clave, activa: boolean) {
    if (!pref || guardando) return;
    setGuardando(clave);
    setError(null);
    setPref({ ...pref, [clave]: activa });
    try {
      await guardarPreferencia(clave, activa);
    } catch (e) {
      setPref(pref); // vuelve a lo que de verdad está guardado
      setError(mensajeError(e));
    } finally {
      setGuardando(null);
    }
  }

  return (
    <div className="space-y-5">
      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {error}
        </p>
      )}
      {pref === null && !error && (
        <p role="status" className="flex items-center justify-center gap-2 py-10 text-sm text-zinc-500">
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          Cargando…
        </p>
      )}
      {pref && (
        <>
          {CATEGORIAS.map((c) => (
            <ToggleRow
              key={c.clave}
              label={c.etiqueta}
              description={c.ayuda}
              checked={pref[c.clave]}
              disabled={guardando !== null}
              onChange={(v) => void cambiar(c.clave, v)}
            />
          ))}
          <p className="text-[11px] text-zinc-500">
            Los temas que apagues dejan de generar alertas nuevas. Las que ya recibiste se conservan.
          </p>
        </>
      )}
    </div>
  );
}
