"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useEffectEvent } from "react";

type Props = {
  /** Recibe el valor de `?accion=`; la página decide qué modal suyo abrir. */
  onAccion: (accion: string) => void;
};

function Lector({ onAccion }: Props) {
  const accion = useSearchParams().get("accion");
  const ruta = usePathname();

  const atender = useEffectEvent((valor: string) => {
    onAccion(valor);
    // Limpia la URL: recargar o volver atrás no debe reabrir el modal. Con la API
    // nativa (integrada en el router) porque `router.replace` se ignora si la
    // app acaba de abrirse en esta URL, que es lo que hace una notificación push.
    window.history.replaceState(null, "", ruta);
  });

  useEffect(() => {
    if (accion) atender(accion);
  }, [accion]);

  return null;
}

/**
 * Abre un modal existente cuando se llega desde una notificación. No pinta nada.
 * El Suspense propio evita que `useSearchParams` saque a toda la página del
 * prerender.
 */
export default function AccionDesdeUrl(props: Props) {
  return (
    <Suspense fallback={null}>
      <Lector {...props} />
    </Suspense>
  );
}
