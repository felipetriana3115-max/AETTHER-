/**
 * Modo Sin Internet — catálogo de productos con fallback local.
 *
 * TRES NIVELES, de más rápido a más lento:
 *  1. RAM (`catalogo-ram.ts`) — el índice que usa el flujo crítico del POS.
 *     Lo llena `cargarCatalogoEnRAM()` al abrir la caja y a partir de ahí el
 *     escaneo y la búsqueda son `Map.get`: cero red, cero disco.
 *  2. Dexie/IndexedDB — espejo en disco, sellado con el `empresa_id` dueño.
 *     Es lo que permite abrir la caja SIN RED; un espejo de otro tenant no se
 *     usa, se borra.
 *  3. Supabase — fuente de verdad (RLS aísla por empresa, y además filtramos
 *     por `empresa_id` explícitamente como defensa en profundidad).
 *
 * Las funciones puntuales (`findByBarcode`) siguen siendo online-first con
 * fallback al espejo: las usa el ALTA de productos, donde el servidor tiene que
 * mandar. El POS no pasa por ahí salvo mientras el índice aún se carga.
 */

import { supabase, getEmpresaIdActiva } from "../auth";
import { normalizarCodigoBarras } from "../codigo-barras";
import { getDB, META_TENANT, type ProductoLocal } from "./db";
import {
  ajustarStockRAM,
  cargarCatalogoRAM,
  olvidarProductoRAM,
  upsertProductoRAM,
} from "./catalogo-ram";

/** ¿Hay conexión de red? En SSR asumimos que sí (no hay `navigator`). */
export function isOnline(): boolean {
  if (typeof navigator === "undefined") return true;
  return navigator.onLine;
}

/**
 * Columnas reales de `public.productos` con los alias que usa el POS.
 *
 * `imagen_url` requiere la migración `2026-08-imagen-productos.sql`; sin ella
 * PostgREST responde 42703 y el catálogo no cargaría.
 */
const SELECT_PRODUCTO =
  "id, nombre:descripcion, precio:precio_venta, codigo_barras, stock_actual, imagen_url";

/**
 * Nombre de la columna de borrado lógico de `public.productos`
 * (`2026-11-soft-delete-productos.sql`): NULL = producto vivo.
 *
 * TODAS las lecturas del catálogo filtran `deleted_at is null`, que es justo el
 * predicado del índice único PARCIAL `productos_empresa_codigo_barras_vivos_uniq`.
 * Sin este filtro un producto archivado sigue "existiendo" para la app: el POS lo
 * ofrecería y —el bug que esto cierra— la validación de duplicados del alta
 * bloquearía reutilizar su código de barras, aunque el INSERT sí lo permitiría.
 *
 * Nota: no filtramos en el espejo de Dexie, que no guarda la columna; basta con
 * no cachear nunca una fila archivada (ver `cacheCatalogo`/`findByBarcode`).
 */
const COL_BORRADO = "deleted_at";

/**
 * Filas por petición al descargar el catálogo.
 *
 * PostgREST TRUNCA cada respuesta (1000 filas por defecto, `db-max-rows`) sin
 * avisar: no hay error, simplemente llegan menos filas. Con un catálogo de
 * 1300+ referencias eso dejaba ~330 productos FUERA del índice en RAM y del
 * espejo de Dexie, y el POS respondía "Código no encontrado" para unos
 * productos que el módulo de Inventario —que sí pagina— sí listaba.
 *
 * Por eso aquí se pide por páginas hasta agotar el catálogo, con el mismo
 * criterio de orden estable que usa /inventario.
 */
const PAGINA = 1000;

/** Normaliza una fila de PostgREST (numeric puede llegar como string). */
function normalizar(row: Record<string, unknown>): ProductoLocal {
  return {
    id: row.id as string | number,
    nombre: String(row.nombre ?? ""),
    precio: Number(row.precio ?? 0),
    // Normalizado al leer: el espejo de Dexie se indexa por este valor, así que
    // guardarlo con espacios haría que el escaneo del POS no lo encontrase.
    codigo_barras: normalizarCodigoBarras(row.codigo_barras as string | null),
    stock_actual: Number(row.stock_actual ?? 0),
    // Cadena vacía → null: para la UI "sin imagen" es un solo caso.
    imagen_url: (row.imagen_url as string | null) || null,
  };
}

/**
 * Descarga el catálogo completo de la empresa y lo guarda en Dexie para uso sin
 * conexión. Se llama al abrir el POS cuando hay red. Reemplaza el espejo local
 * por completo para no dejar productos fantasma que ya no existen.
 *
 * Devuelve el nº de productos cacheados, o -1 si no se pudo (sin red / error).
 */
export async function cacheCatalogo(): Promise<number> {
  if (!isOnline()) return -1;

  // DEFENSA EN PROFUNDIDAD: además de RLS, filtramos por la empresa de la sesión
  // viva para no cachear jamás productos de otro tenant en el espejo local.
  const empresaId = await getEmpresaIdActiva();
  if (!empresaId) return -1;

  // Catálogo COMPLETO, por páginas: una sola petición se queda en las primeras
  // 1000 filas y el resto del inventario sería invisible para el escáner.
  const productos: ProductoLocal[] = [];
  for (let desde = 0; ; desde += PAGINA) {
    const { data, error } = await supabase
      .from("productos")
      .select(SELECT_PRODUCTO)
      .eq("empresa_id", empresaId)
      .is(COL_BORRADO, null) // solo catálogo vivo: los archivados no se espejan
      // `id` como desempate: sin él, dos productos con la misma descripción
      // pueden saltarse o repetirse en el corte entre páginas.
      .order("descripcion", { ascending: true })
      .order("id", { ascending: true })
      .range(desde, desde + PAGINA - 1);

    if (error || !data) {
      console.warn("[offline] No se pudo cachear el catálogo:", error?.message);
      // Catálogo a medias = peor que no tenerlo: quien llama cae al espejo de
      // Dexie, que al menos es una foto completa y consistente.
      return -1;
    }

    for (const row of data as unknown as Record<string, unknown>[]) {
      productos.push(normalizar(row));
    }
    if (data.length < PAGINA) break; // última página
  }

  // RAM PRIMERO: el escaneo y la búsqueda del POS quedan operativos en cuanto
  // llega la respuesta, sin esperar a que IndexedDB termine de escribir (que en
  // un disco lento con miles de filas puede tardar cientos de ms).
  cargarCatalogoRAM(empresaId, productos);
  void escribirEspejo(productos, empresaId);
  return productos.length;
}

/**
 * Vuelca el catálogo al espejo de Dexie en UNA sola transacción `rw`
 * (clear + bulkPut + sello de tenant). Se invoca sin `await` desde el flujo del
 * POS: el espejo solo hace falta en el próximo arranque sin red, nunca en el
 * cobro en curso.
 *
 * El sello va DENTRO de la misma transacción a propósito: o quedan los productos
 * con su dueño, o no queda nada. Un espejo sin sello (o con otro) se descarta.
 */
async function escribirEspejo(productos: ProductoLocal[], empresaId: string): Promise<void> {
  const db = getDB();
  if (!db) return;
  try {
    await db.transaction("rw", db.productos, db.meta, async () => {
      await db.productos.clear();
      await db.productos.bulkPut(productos);
      await db.meta.put({ clave: META_TENANT, valor: empresaId });
    });
  } catch (e) {
    console.warn("[offline] No se pudo escribir el espejo local:", e);
  }
}

/**
 * Deja el catálogo del tenant LISTO EN RAM para el flujo crítico del POS.
 *
 * Con red descarga el catálogo vivo (y de paso refresca el espejo); sin red
 * levanta el índice desde Dexie, que es la última foto buena. Devuelve cuántos
 * productos quedaron indexados (0 = no hay nada con lo que operar).
 *
 * El `empresaId` se resuelve UNA vez aquí y se usa como llave del índice: a
 * partir de este punto ni el escaneo ni la búsqueda vuelven a tocar auth.
 */
export async function cargarCatalogoEnRAM(empresaId: string): Promise<number> {
  if (!empresaId) return 0;
  if (isOnline()) {
    const n = await cacheCatalogo();
    if (n >= 0) return n;
  }
  // Sin red (o fallo de la descarga): índice desde el espejo local, PERO solo
  // si lleva el sello de esta misma empresa. IndexedDB sobrevive al logout, así
  // que un espejo de otro tenant en este equipo se borra en vez de usarse.
  const db = getDB();
  if (!db) return 0;
  try {
    const sello = await db.meta.get(META_TENANT);
    if (sello?.valor !== empresaId) {
      await db.transaction("rw", db.productos, db.meta, async () => {
        await db.productos.clear();
        await db.meta.delete(META_TENANT);
      });
      return 0;
    }
    const locales = await db.productos.toArray();
    cargarCatalogoRAM(empresaId, locales);
    return locales.length;
  } catch (e) {
    console.warn("[offline] No se pudo levantar el catálogo local:", e);
    return 0;
  }
}

/**
 * Busca un producto VIVO por código de barras EXACTO. Con red consulta Supabase
 * (y cachea el resultado); sin red o ante error de red, cae al espejo local.
 * Devuelve null si no existe en ninguno.
 *
 * Un producto con `deleted_at` no cuenta como existente: su código vuelve a
 * estar libre, así que esto devuelve null y el alta puede reutilizarlo.
 */
export async function findByBarcode(
  codigo: string,
  /**
   * `permitirEspejo: false` desactiva el fallback a Dexie: si el servidor no
   * puede responder, se devuelve `null` en vez de una copia local que puede ser
   * ANTERIOR al archivado. Lo usa el alta de productos, donde un falso "ya
   * existe" bloquea reutilizar un código que en realidad está libre; un falso
   * "libre" es inofensivo porque el índice único sigue siendo el juez.
   */
  { permitirEspejo = true }: { permitirEspejo?: boolean } = {},
): Promise<ProductoLocal | null> {
  const valor = normalizarCodigoBarras(codigo);
  if (!valor) return null;
  const db = getDB();

  // Solo consultamos online si hay empresa resuelta; sin ella caemos al espejo
  // local (aislamiento: nunca leemos productos de otro tenant desde el servidor).
  const empresaId = isOnline() ? await getEmpresaIdActiva() : null;
  if (empresaId) {
    try {
      const { data, error } = await supabase
        .from("productos")
        .select(SELECT_PRODUCTO)
        .eq("empresa_id", empresaId)
        .eq("codigo_barras", valor)
        .is(COL_BORRADO, null) // un archivado NO ocupa el código
        .limit(1)
        .maybeSingle();
      if (!error) {
        // El servidor manda: si no hay fila viva, el código está libre. No se
        // consulta el espejo local, que puede traer una copia previa al archivado
        // (sería el falso "ya existe" que bloqueaba el alta).
        if (!data) {
          olvidarProductoRAM({ codigo: valor });
          if (db) await db.productos.where("codigo_barras").equals(valor).delete();
          return null;
        }
        const prod = normalizar(data as Record<string, unknown>);
        // El código existía en el servidor pero no en el índice: lo sembramos en
        // RAM (y en el espejo) para que el SIGUIENTE escaneo vuelva a ser O(1)
        // sin tocar la red. El upsert exige el mismo tenant del índice.
        upsertProductoRAM(empresaId, prod);
        if (db) await db.productos.put(prod); // mantiene el espejo fresco
        return prod;
      }
      // error de consulta → intentamos el fallback local antes de rendirnos.
    } catch {
      // caída de red pese a navigator.onLine → fallback local.
    }
  }

  if (!db || !permitirEspejo) return null;
  return (await db.productos.where("codigo_barras").equals(valor).first()) ?? null;
}

/**
 * Saca del espejo local toda copia de un producto, por id y/o por código. Se
 * llama al ARCHIVAR: Dexie no guarda `deleted_at`, así que la única manera de
 * que un archivado deje de "existir" localmente es borrarlo de la tabla.
 *
 * Sin esto, el espejo conserva la fila y cualquier lectura que caiga al
 * fallback local (sin red o ante error de consulta) sigue viendo el producto
 * eliminado y da el falso "ya existe ese código de barras".
 */
export async function olvidarProductoLocal(ref: {
  id?: string | number;
  codigo?: string | null;
}): Promise<void> {
  // RAM primero y síncrono: es lo que consulta el escaneo. Si solo se limpiara
  // Dexie, el POS seguiría ofreciendo el producto archivado hasta recargar.
  olvidarProductoRAM(ref);
  const db = getDB();
  if (!db) return;
  if (ref.id != null) await db.productos.delete(ref.id);
  const codigo = normalizarCodigoBarras(ref.codigo);
  if (codigo) await db.productos.where("codigo_barras").equals(codigo).delete();
}

/**
 * Re-sincroniza el espejo local contra el catálogo VIVO del servidor y, de paso,
 * purga los archivados: `cacheCatalogo()` hace `clear()` + `bulkPut()` con las
 * filas `deleted_at is null`, así que lo que ya no está vivo desaparece de
 * IndexedDB.
 *
 * Pensado para llamarse al ABRIR el alta de productos, antes de que el usuario
 * teclee un código. Sin red no hay nada que purgar con criterio (no sabemos qué
 * se archivó mientras tanto), así que no se toca el espejo.
 */
export async function purgarArchivadosLocal(): Promise<void> {
  await refrescarCatalogoLocal();
}

/**
 * Vuelve a bajar el catálogo vivo del tenant y rehace el índice en RAM + el
 * espejo de Dexie. Es el punto de INVALIDACIÓN que debe llamar el módulo de
 * Inventario tras crear, editar o importar productos: sin él, la caja abierta
 * sigue trabajando con la foto del arranque y los productos nuevos dan "Código
 * no encontrado" hasta recargar la página.
 *
 * Sin red no se toca nada (no hay verdad nueva con la que reemplazar el espejo).
 */
export async function refrescarCatalogoLocal(): Promise<void> {
  if (!isOnline()) return;
  await cacheCatalogo();
}

/**
 * Descuenta stock en el espejo local tras un cobro sin conexión, para que el
 * grid y las validaciones locales reflejen el inventario disponible mientras no
 * haya red. El servidor es la fuente de verdad al sincronizar.
 */
export async function descontarStockLocal(
  items: { id: string | number; qty: number; esComun: boolean }[],
  /** Tenant dueño del índice en RAM; sin él solo se toca el espejo de Dexie. */
  empresaId?: string | null,
): Promise<void> {
  // 1) RAM primero y SÍNCRONO: es lo que ve el cajero en el grid y lo que valida
  //    el siguiente escaneo. Cuesta microsegundos.
  ajustarStockRAM(empresaId, items);

  // 2) Espejo en disco: una sola lectura `bulkGet` + un solo `bulkPut` dentro de
  //    UNA transacción, en vez de un get/put por línea (N× el coste en un disco
  //    lento). Quien llama no necesita esperar a que termine.
  const db = getDB();
  if (!db) return;
  const reales = items.filter((it) => !it.esComun);
  if (reales.length === 0) return;
  try {
    await db.transaction("rw", db.productos, async () => {
      const actuales = await db.productos.bulkGet(reales.map((it) => it.id));
      const cambios: ProductoLocal[] = [];
      for (let i = 0; i < reales.length; i++) {
        const prod = actuales[i];
        if (prod) cambios.push({ ...prod, stock_actual: prod.stock_actual - reales[i].qty });
      }
      if (cambios.length > 0) await db.productos.bulkPut(cambios);
    });
  } catch (e) {
    console.warn("[offline] No se pudo descontar stock en el espejo local:", e);
  }
}
