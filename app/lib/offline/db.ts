/**
 * Modo Sin Internet — base de datos local (Dexie.js / IndexedDB).
 *
 * El POS debe seguir operando aunque se caiga la red: buscar productos, calcular
 * totales y cobrar. Para eso guardamos dos cosas en el navegador:
 *
 *  1. `productos` — un espejo del catálogo de la empresa (id, descripción, precio,
 *     código de barras, stock). Se refresca desde Supabase cuando hay conexión y
 *     alimenta la búsqueda/scanner y el grid de frecuentes estando sin red.
 *  2. `outbox`   — la COLA de ventas cobradas sin conexión (o cobradas online pero
 *     aún sin confirmar). Cada venta se persiste aquí ANTES de tocar la red, así
 *     nunca se pierde una venta aunque el navegador se cierre. La sincronización
 *     las envía a Supabase y las marca como enviadas (ver outbox.ts).
 *
 * Reutilizamos los MISMOS modelos que ya usa el POS (columnas reales de
 * `public.productos` y el payload de items de `registrar_venta`), sin duplicar
 * tipos ni introducir dependencias extra: solo Dexie sobre IndexedDB.
 *
 * NOTA: Dexie solo existe en el navegador. Este módulo se importa únicamente
 * desde componentes cliente ("use client"); no debe evaluarse en el servidor.
 */

import Dexie, { type Table } from "dexie";
import type { PagoDesglose } from "../pagos";

/**
 * Producto cacheado localmente. Espejo de las columnas reales de
 * `public.productos` con los alias que usa el POS (`nombre`/`precio`).
 *
 * `id` es la clave primaria: en el catálogo real es un UUID (string), por eso lo
 * tipamos amplio. Los "artículos comunes" (ids negativos temporales del POS) NO
 * se cachean: no pertenecen al inventario.
 */
export type ProductoLocal = {
  id: string | number;
  nombre: string;
  precio: number;
  codigo_barras: string | null;
  stock_actual: number;
  /**
   * URL pública de la foto del producto (bucket `productos` de Storage), o null
   * si no tiene: el POS cae al placeholder de iniciales. No está indexada, así
   * que no requiere subir la versión del esquema de Dexie.
   */
  imagen_url?: string | null;
};

/** Estado de una venta en la cola de salida. */
export type EstadoOutbox = "pendiente" | "enviada" | "error";

/**
 * Línea de venta tal como la espera la RPC `registrar_venta`/`registrar_venta_offline`.
 * Es el MISMO shape que el POS ya envía hoy, así la sincronización no transforma
 * nada: reenvía el payload guardado.
 */
export type ItemVenta = {
  id: string | number;
  nombre: string;
  qty: number;
  precio: number;
  esComun: boolean;
};

/**
 * Venta encolada. `clientUuid` es la CLAVE DE IDEMPOTENCIA: se genera una sola vez
 * en el cliente y viaja al servidor para que reintentos/duplicados de red no creen
 * dos ventas (ver registrar_venta_offline en la migración 2026-08-ventas-offline).
 */
export type VentaOutbox = {
  /** Autoincremental local de Dexie (orden de la cola). */
  localId?: number;
  /** UUID generado en el cliente; único e inmutable por venta. */
  clientUuid: string;
  /**
   * Empresa (tenant) que cobró la venta, sellada en el momento del cobro.
   *
   * IndexedDB sobrevive al logout: sin este sello, una venta que el cajero A
   * dejó pendiente sin red se subiría bajo la sesión del cajero B si B inicia
   * sesión en el mismo equipo —y entraría en el inventario y el corte de OTRA
   * empresa—. `syncOutbox` solo drena las filas de la empresa activa.
   *
   * `null` en las filas encoladas antes de que existiera el sello: se siguen
   * drenando (son del único tenant que ha usado ese equipo) para no perder
   * ventas ya cobradas.
   */
  empresaId?: string | null;
  /**
   * Método de pago. Además de los de caja ('Efectivo'/'Nequi/Daviplata'/'Bold'),
   * puede ser 'Fiado': venta a crédito que se carga al saldo de un cliente y NO
   * entra al corte de caja como efectivo (ver registrar_venta_fiado).
   *
   * 'Mixto' marca un cobro FRACCIONADO: el desglose real vive en `pagos` y la
   * sincronización lo envía por `registrar_venta_mixta` en vez de la RPC de un
   * solo método (ver supabase/2026-11-pagos-mixtos.sql).
   */
  metodo: string;
  total: number;
  items: ItemVenta[];
  /**
   * Desglose por medio de pago cuando el cobro se fraccionó. Ausente/vacío en
   * las ventas de un solo método. No está indexado, así que añadirlo no exige
   * subir la versión del esquema de Dexie (igual que `imagen_url`).
   */
  pagos?: PagoDesglose[] | null;
  /**
   * Cliente al que se carga el fiado. Solo aplica cuando `metodo === 'Fiado'`;
   * en las ventas de caja es null. `clienteNombre` se guarda para la tirilla sin
   * tener que reconsultar el CRM al reimprimir.
   */
  clienteId?: string | null;
  clienteNombre?: string | null;
  /** ISO del momento del cobro (hora local del dispositivo). */
  createdAt: string;
  estado: EstadoOutbox;
  /** Nº de intentos de envío fallidos (para diagnóstico/backoff simple). */
  intentos: number;
  /** Último error de sincronización, si lo hubo. */
  ultimoError?: string | null;
  /** id de la venta en Supabase una vez confirmada (para trazabilidad). */
  ventaId?: string | null;
};

/**
 * Par clave/valor para metadatos del espejo. Hoy solo guarda una cosa: a qué
 * empresa pertenece el catálogo cacheado.
 */
export type MetaLocal = { clave: string; valor: string | null };

/** Clave del sello de tenant dentro de `meta`. */
export const META_TENANT = "tenant";

/**
 * Base de datos local del POS. Un único esquema, versionado por Dexie.
 *
 * Índices:
 *  - productos: `codigo_barras` para el lookup del scanner sin conexión.
 *  - outbox: `estado` para drenar solo las pendientes; `clientUuid` único como
 *    red de seguridad contra doble-encolado del mismo cobro.
 *  - meta: clave/valor suelto; guarda el `empresa_id` dueño del espejo.
 *
 * SELLO DE TENANT (v2). IndexedDB NO se purga en el logout —`purgeDashboardCache`
 * solo barre localStorage/sessionStorage—, así que el espejo del cajero anterior
 * seguía en el disco del equipo. Mientras la única vía de lectura fuera online
 * daba igual (RLS mandaba), pero el arranque SIN RED levanta el catálogo desde
 * aquí: sin sello, el siguiente usuario del mismo equipo habría escaneado contra
 * el inventario del tenant anterior. Con el sello, un espejo ajeno no se usa:
 * se borra (ver `cargarCatalogoEnRAM` en catalog.ts).
 */
class PosOfflineDB extends Dexie {
  productos!: Table<ProductoLocal, string | number>;
  outbox!: Table<VentaOutbox, number>;
  meta!: Table<MetaLocal, string>;

  constructor() {
    super("aether-pos-offline");
    this.version(1).stores({
      productos: "id, codigo_barras",
      outbox: "++localId, &clientUuid, estado, createdAt",
    });
    // v2 añade `meta`. Las tablas existentes se repiten sin cambios, como exige
    // Dexie; los datos ya guardados sobreviven a la migración.
    this.version(2).stores({
      productos: "id, codigo_barras",
      outbox: "++localId, &clientUuid, estado, createdAt",
      meta: "clave",
    });
  }
}

/**
 * Instancia perezosa: solo se abre en el navegador. En SSR/build IndexedDB no
 * existe, así que devolvemos null y quien llame decide el fallback.
 */
let _db: PosOfflineDB | null = null;

export function getDB(): PosOfflineDB | null {
  if (typeof window === "undefined" || typeof indexedDB === "undefined") return null;
  if (!_db) _db = new PosOfflineDB();
  return _db;
}
