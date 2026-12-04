/**
 * Colores de los medios de pago (una sola definición para el gráfico mensual y
 * el buscador por día, para que el mismo medio sea del mismo color en toda la
 * analítica).
 *
 * Son los acentos que ya usaba "Ventas de hoy por método de pago": Efectivo
 * verde, Nequi fucsia, Bold azul. Los tres nuevos (Fiado, Mixto, Otros) se
 * eligieron con el validador de paletas sobre el ORDEN de `METODOS_VENTA`
 * (ver allí el porqué del orden). Resultado en tema claro y oscuro: banda de
 * luminosidad, contraste contra el lienzo y separación de pares contiguos en
 * regla; el único par en la franja de aviso (Bold ↔ Mixto) va acompañado
 * SIEMPRE de su etiqueta y su cifra en texto, así que el color nunca es la
 * única forma de distinguirlos.
 *
 * Se usan los pasos 500/600 de Tailwind a propósito: `globals.css` los deja
 * intactos al repintar el tema claro, así que el mismo acento vale para los
 * dos temas. "Otros" es gris deliberadamente: es el cajón de lo que no se pudo
 * atribuir a un medio concreto, y leerlo como "sin color" es la lectura
 * correcta.
 */

import type { MetodoKey } from "../lib/analitica-ventas";

/** Clase de relleno (punto de identidad y barra) por medio de pago. */
export const RELLENO_METODO: Record<MetodoKey, string> = {
  efectivo: "bg-emerald-600",
  nequi: "bg-fuchsia-600",
  fiado: "bg-amber-600",
  bold: "bg-sky-600",
  mixto: "bg-violet-500",
  otro: "bg-zinc-500",
};
