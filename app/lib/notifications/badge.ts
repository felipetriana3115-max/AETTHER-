/**
 * Número de no leídas en el ícono de la app instalada (Badging API).
 *
 * Módulo sin dependencias: lo importa `lib/auth.ts`, que también carga el proxy.
 * iPhone solo lo admite con la app instalada y el permiso de notificaciones
 * concedido; donde no exista o falle, no pasa nada.
 */

/** Ventana de la campana. El servidor cuenta con la misma para el `badgeCount`. */
export const DIAS_VISIBLES = 30;

type ConBadge = {
  setAppBadge?: (n?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

/** Pinta el conteo; con 0 lo quita. Nunca lanza. */
export async function actualizarBadgeApp(noLeidas: number): Promise<void> {
  if (typeof navigator === "undefined") return;
  const nav = navigator as unknown as ConBadge;
  try {
    if (noLeidas > 0) await nav.setAppBadge?.(noLeidas);
    else await nav.clearAppBadge?.();
  } catch {
    // Sin permiso o sin soporte: el badge es un adorno, no interrumpe nada.
  }
}
