"use client";

/**
 * Catálogo en RAM del POS — índice O(1) por código de barras + índice ligero
 * para búsqueda por texto.
 *
 * POR QUÉ
 * -------
 * El flujo crítico de caja (escanear → agregar → cobrar) no puede depender de
 * disco ni de red. Antes cada escaneo disparaba `getEmpresaIdActiva()` (que hace
 * un round-trip HTTP a /auth/v1/user), un SELECT a PostgREST y una escritura en
 * IndexedDB: 200–1500 ms por producto en un equipo lento. Aquí el catálogo vivo
 * del tenant se mantiene en memoria y el lookup es un `Map.get`: microsegundos,
 * cero E/S.
 *
 * AISLAMIENTO MULTI-TENANT
 * ------------------------
 * El índice guarda SIEMPRE el `empresaId` al que pertenece y TODA lectura exige
 * ese mismo id. Si no coincide (cambio de tienda, otro usuario en el mismo
 * navegador) el índice se considera inexistente y se purga. `limpiarCatalogoRAM()`
 * se llama en `clearSession()`. Nunca se persiste nada desde aquí: es RAM pura,
 * alimentada por `catalog.ts`, que a su vez ya filtra por `empresa_id` + RLS.
 */

import { normalizarCodigoBarras } from "../codigo-barras";
import type { ProductoLocal } from "./db";

/** Entrada del índice ligero de búsqueda: clave pre-normalizada + referencia. */
type EntradaBusqueda = {
  /** `nombre + código` en minúsculas y sin tildes. Se calcula UNA vez al cargar. */
  clave: string;
  producto: ProductoLocal;
};

/** Empresa dueña del índice actual. `null` = no hay catálogo en RAM. */
let tenantRAM: string | null = null;
/** Índice O(1) por código de barras normalizado. */
let porCodigo = new Map<string, ProductoLocal>();
/** Índice O(1) por id (para ajustar stock tras cobrar sin recorrer el array). */
let porId = new Map<string | number, ProductoLocal>();
/** Array ligero con la clave de búsqueda ya normalizada. */
let indice: EntradaBusqueda[] = [];

/** Contador de versiones para `useSyncExternalStore` (snapshot estable). */
let version = 0;
const suscriptores = new Set<() => void>();

function notificar(): void {
  version++;
  for (const fn of suscriptores) fn();
}

/** Suscripción para React (`useSyncExternalStore`). */
export function suscribirCatalogoRAM(fn: () => void): () => void {
  suscriptores.add(fn);
  return () => suscriptores.delete(fn);
}

/** Snapshot barato: cambia cuando el índice se carga o se ajusta el stock. */
export function versionCatalogoRAM(): number {
  return version;
}

/**
 * Marcas diacríticas Unicode (U+0300–U+036F) que deja `normalize("NFD")` al
 * separar la tilde de su vocal. El rango se construye con `fromCharCode` para no
 * dejar caracteres combinantes invisibles en el fuente.
 */
const DIACRITICOS = new RegExp(
  `[${String.fromCharCode(0x300)}-${String.fromCharCode(0x36f)}]`,
  "g",
);

/** Minúsculas sin tildes: una sola pasada, reutilizada en carga y en búsqueda. */
function normalizarTexto(valor: string): string {
  return valor.normalize("NFD").replace(DIACRITICOS, "").toLowerCase();
}

/**
 * Reemplaza el catálogo en RAM por el de `empresaId`. Se llama al abrir el POS
 * (desde Supabase con red, desde el espejo de Dexie sin ella).
 */
export function cargarCatalogoRAM(empresaId: string, productos: ProductoLocal[]): void {
  if (!empresaId) return;
  const codigos = new Map<string, ProductoLocal>();
  const ids = new Map<string | number, ProductoLocal>();
  const nuevo: EntradaBusqueda[] = new Array(productos.length);

  for (let i = 0; i < productos.length; i++) {
    const p = productos[i];
    ids.set(p.id, p);
    const codigo = normalizarCodigoBarras(p.codigo_barras);
    if (codigo) codigos.set(codigo, p);
    nuevo[i] = { clave: normalizarTexto(`${p.nombre} ${codigo ?? ""}`), producto: p };
  }

  tenantRAM = empresaId;
  porCodigo = codigos;
  porId = ids;
  indice = nuevo;
  notificar();
}

/** Purga el índice (logout / cambio de tienda). Idempotente. */
export function limpiarCatalogoRAM(): void {
  if (tenantRAM === null && indice.length === 0) return;
  tenantRAM = null;
  porCodigo = new Map();
  porId = new Map();
  indice = [];
  notificar();
}

/**
 * ¿Hay catálogo en RAM utilizable para ESTE tenant? Si el índice pertenece a
 * otra empresa se purga aquí mismo (defensa contra fugas entre cuentas).
 */
export function catalogoRAMListo(empresaId: string | null | undefined): boolean {
  if (!empresaId) return false;
  if (tenantRAM !== null && tenantRAM !== empresaId) {
    limpiarCatalogoRAM();
    return false;
  }
  return tenantRAM === empresaId && indice.length > 0;
}

/** Nº de productos cargados en RAM (para la UI de diagnóstico). */
export function tamanoCatalogoRAM(): number {
  return indice.length;
}

/**
 * Lookup SÍNCRONO por código de barras exacto.
 *
 * - `ProductoLocal` → encontrado.
 * - `null`          → el índice está cargado y ese código NO existe.
 * - `undefined`     → no hay índice para este tenant todavía: quien llame debe
 *                     caer al camino asíncrono (`findByBarcode`).
 */
export function buscarCodigoRAM(
  empresaId: string | null | undefined,
  codigo: string,
): ProductoLocal | null | undefined {
  if (!catalogoRAMListo(empresaId)) return undefined;
  const valor = normalizarCodigoBarras(codigo);
  if (!valor) return null;
  return porCodigo.get(valor) ?? null;
}

/**
 * Búsqueda por texto 100 % en RAM, acotada a `limite` resultados. Corta en
 * cuanto los llena: en un catálogo de 10 000 ítems eso son unas pocas decenas
 * de comparaciones, no un recorrido completo.
 *
 * Prioriza los que empiezan por el término (lo que el cajero espera ver arriba)
 * sin ordenar el array entero: dos cubetas y basta.
 */
export function buscarTextoRAM(
  empresaId: string | null | undefined,
  termino: string,
  limite = 15,
): ProductoLocal[] {
  if (!catalogoRAMListo(empresaId)) return [];
  const q = normalizarTexto(termino.trim());
  if (q.length < 2) return [];

  const prefijo: ProductoLocal[] = [];
  const contiene: ProductoLocal[] = [];
  for (let i = 0; i < indice.length; i++) {
    const pos = indice[i].clave.indexOf(q);
    if (pos < 0) continue;
    if (pos === 0) prefijo.push(indice[i].producto);
    else contiene.push(indice[i].producto);
    if (prefijo.length >= limite) break;
  }
  return prefijo.concat(contiene).slice(0, limite);
}

/**
 * Descuenta stock en RAM tras un cobro, sin tocar disco. El espejo de Dexie y
 * el servidor se actualizan aparte, en segundo plano.
 *
 * Muta la entrada y la reemplaza por una copia nueva en los tres índices, para
 * que los componentes memoizados que comparan por referencia sí se repinten.
 */
export function ajustarStockRAM(
  empresaId: string | null | undefined,
  items: readonly { id: string | number; qty: number; esComun?: boolean }[],
): void {
  if (!catalogoRAMListo(empresaId)) return;
  let hubo = false;
  for (const it of items) {
    if (it.esComun) continue;
    const prev = porId.get(it.id);
    if (!prev) continue;
    const actualizado: ProductoLocal = { ...prev, stock_actual: prev.stock_actual - it.qty };
    porId.set(it.id, actualizado);
    const codigo = normalizarCodigoBarras(actualizado.codigo_barras);
    if (codigo) porCodigo.set(codigo, actualizado);
    hubo = true;
  }
  if (!hubo) return;
  // El array de búsqueda apunta a las instancias viejas: re-apuntamos solo las
  // afectadas (recorrido lineal barato frente a reconstruir todo el índice).
  for (let i = 0; i < indice.length; i++) {
    const actual = porId.get(indice[i].producto.id);
    if (actual && actual !== indice[i].producto) indice[i] = { ...indice[i], producto: actual };
  }
  notificar();
}

/**
 * Inserta o reemplaza UN producto en el índice sin reconstruirlo.
 *
 * Lo usa el fallback en línea del escaneo: si un código no estaba en RAM (por
 * ejemplo porque se dio de alta en otro dispositivo después de abrir la caja) y
 * el servidor sí lo tiene, entra aquí y el siguiente escaneo vuelve a ser O(1).
 *
 * Si el producto cambió de código de barras, la clave vieja se retira: dejarla
 * apuntando a la fila haría que un código ya liberado siguiera resolviendo.
 */
export function upsertProductoRAM(
  empresaId: string | null | undefined,
  producto: ProductoLocal,
): void {
  if (!catalogoRAMListo(empresaId)) return;

  const codigo = normalizarCodigoBarras(producto.codigo_barras);
  const previo = porId.get(producto.id);
  const codigoPrevio = previo ? normalizarCodigoBarras(previo.codigo_barras) : null;
  if (codigoPrevio && codigoPrevio !== codigo) porCodigo.delete(codigoPrevio);

  porId.set(producto.id, producto);
  if (codigo) porCodigo.set(codigo, producto);

  const entrada: EntradaBusqueda = {
    clave: normalizarTexto(`${producto.nombre} ${codigo ?? ""}`),
    producto,
  };
  // Recorrido lineal solo en esta ruta excepcional (un escaneo suelto), nunca
  // en el camino rápido.
  const i = previo ? indice.findIndex((e) => e.producto.id === previo.id) : -1;
  if (i >= 0) indice[i] = entrada;
  else indice.push(entrada);
  notificar();
}

/**
 * Saca un producto del índice por id y/o por código (archivado desde
 * Inventario). Sin esto el POS sigue ofreciendo en RAM una referencia que ya no
 * existe en el servidor hasta el próximo arranque de la caja.
 */
export function olvidarProductoRAM(ref: { id?: string | number; codigo?: string | null }): void {
  if (tenantRAM === null) return;
  const codigo = normalizarCodigoBarras(ref.codigo);
  const objetivo = (ref.id != null ? porId.get(ref.id) : undefined) ?? (codigo ? porCodigo.get(codigo) : undefined);
  if (codigo) porCodigo.delete(codigo);
  if (!objetivo) {
    if (codigo) notificar();
    return;
  }
  porId.delete(objetivo.id);
  const suCodigo = normalizarCodigoBarras(objetivo.codigo_barras);
  if (suCodigo) porCodigo.delete(suCodigo);
  const i = indice.findIndex((e) => e.producto.id === objetivo.id);
  if (i >= 0) indice.splice(i, 1);
  notificar();
}

/** Primeros N productos del índice (grid de "frecuentes" sin tocar disco). */
export function primerosRAM(empresaId: string | null | undefined, limite = 12): ProductoLocal[] {
  if (!catalogoRAMListo(empresaId)) return [];
  const out: ProductoLocal[] = [];
  for (let i = 0; i < indice.length && out.length < limite; i++) out.push(indice[i].producto);
  return out;
}
