"use client";

import { useSyncExternalStore } from "react";
import { getEmpresaIdActivaConReintentos, supabase } from "./auth";

/**
 * Ajuste por empresa "Permitir venta sin stock (negativo)".
 *
 * FUENTE DE VERDAD: `empresas.permitir_stock_negativo` (ver
 * `supabase/2026-12-permitir-stock-negativo.sql`). Las 4 RPC de venta lo leen
 * de la empresa del llamador y, solo si está en true, omiten el guard
 * `stock_actual >= qty`. Así el servidor nunca acepta un negativo que el
 * tenant no haya autorizado, por mucho que se manipule el navegador.
 *
 * CACHÉ LOCAL: `localStorage["aether_permitir_stock_negativo:<empresa_id>"]`.
 * Sirve para la lectura instantánea (y sin red) del POS y se sincroniza entre
 * pestañas con el evento `storage`. Va SEGMENTADA por empresa para que el
 * valor de un tenant nunca se aplique a otro que use el mismo navegador.
 *
 * FAIL-CLOSED: mientras no se sepa nada, el valor es `false` (bloqueo actual).
 */

const CACHE_BASE = "aether_permitir_stock_negativo";
const cacheKey = (empresaId: string) => `${CACHE_BASE}:${empresaId}`;

type Estado = { empresaId: string | null; valor: boolean };
let estado: Estado = { empresaId: null, valor: false };
const oyentes = new Set<() => void>();

function emitir(): void {
  for (const fn of oyentes) fn();
}

function fijar(empresaId: string, valor: boolean): void {
  if (estado.empresaId === empresaId && estado.valor === valor) return;
  estado = { empresaId, valor };
  emitir();
}

function leerCache(empresaId: string): boolean | null {
  try {
    const v = window.localStorage.getItem(cacheKey(empresaId));
    return v === "true" ? true : v === "false" ? false : null;
  } catch {
    return null;
  }
}

function escribirCache(empresaId: string, valor: boolean): void {
  try {
    window.localStorage.setItem(cacheKey(empresaId), valor ? "true" : "false");
  } catch {
    // Modo privado / cuota: se pierde solo la lectura instantánea.
  }
}

/** Otra pestaña cambió el ajuste de ESTA empresa → se refleja aquí al instante. */
function alCambiarStorage(e: StorageEvent): void {
  const empresaId = estado.empresaId;
  if (!empresaId || e.key !== cacheKey(empresaId)) return;
  fijar(empresaId, e.newValue === "true");
}

function suscribir(fn: () => void): () => void {
  oyentes.add(fn);
  if (oyentes.size === 1 && typeof window !== "undefined") {
    window.addEventListener("storage", alCambiarStorage);
  }
  return () => {
    oyentes.delete(fn);
    if (oyentes.size === 0 && typeof window !== "undefined") {
      window.removeEventListener("storage", alCambiarStorage);
    }
  };
}

/** Valor actual (síncrono) para validaciones dentro de callbacks. */
export function permiteStockNegativo(): boolean {
  return estado.valor;
}

/** Hook reactivo: `true` si la empresa activa permite vender sin stock. */
export function usePermitirStockNegativo(): boolean {
  return useSyncExternalStore(suscribir, permiteStockNegativo, () => false);
}

/**
 * Resuelve la empresa de la sesión, pinta primero el caché de ESA empresa y
 * después confirma contra Supabase. Llamar al montar el POS y el Inventario.
 */
export async function sincronizarPermitirStockNegativo(): Promise<boolean> {
  const empresaId = await getEmpresaIdActivaConReintentos();
  if (!empresaId) {
    estado = { empresaId: null, valor: false };
    emitir();
    return false;
  }

  // Cambio de tenant: nunca se arrastra el valor del anterior.
  fijar(empresaId, leerCache(empresaId) ?? false);

  const { data, error } = await supabase
    .from("empresas")
    .select("permitir_stock_negativo")
    .eq("id", empresaId)
    .maybeSingle();

  if (error) {
    // 42703 = la columna no existe (migración sin aplicar): las RPC siguen con
    // el guard, así que el cliente tampoco debe permitirlo.
    if (error.code === "42703") {
      escribirCache(empresaId, false);
      fijar(empresaId, false);
      return false;
    }
    // Sin red u otro fallo: se conserva el caché de esta empresa.
    console.warn("[stock-negativo] No se pudo leer el ajuste:", error.message);
    return estado.valor;
  }
  if (!data) return estado.valor;

  const valor = (data as { permitir_stock_negativo?: boolean | null }).permitir_stock_negativo === true;
  escribirCache(empresaId, valor);
  fijar(empresaId, valor);
  return valor;
}

/**
 * Guarda el ajuste vía la RPC `actualizar_permitir_stock_negativo` (SECURITY
 * DEFINER, acotada a `mi_empresa()` y reservada al administrador). Lanza si el
 * servidor lo rechaza, para que la UI no muestre un estado que no se guardó.
 */
export async function guardarPermitirStockNegativo(valor: boolean): Promise<boolean> {
  const empresaId = await getEmpresaIdActivaConReintentos();
  if (!empresaId) throw new Error("No hay una empresa activa en la sesión.");

  const { data, error } = await supabase.rpc("actualizar_permitir_stock_negativo", {
    p_valor: valor,
  });
  if (error) {
    throw new Error(
      `No se pudo guardar el ajuste: ${error.message}` + (error.code ? ` (code=${error.code})` : ""),
    );
  }

  const guardado = data === true;
  escribirCache(empresaId, guardado);
  fijar(empresaId, guardado);
  return guardado;
}
