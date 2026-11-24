/**
 * Forma canónica de un código de barras. UNA sola definición para toda la app.
 *
 * Vive en su propio módulo —SIN dependencias— a propósito: lo necesitan tanto
 * `productos.ts` (que importa `auth.ts`) como el índice en RAM del POS
 * (`offline/catalogo-ram.ts`, que `auth.ts` importa para purgarlo al cerrar
 * sesión). Dejarlo en `productos.ts` crearía el ciclo auth → catalogo-ram →
 * productos → auth. `productos.ts` lo re-exporta, así que nada de lo que ya
 * existía cambia de sitio para quien lo consume.
 */

/**
 * Caracteres invisibles al principio/final de un código de barras.
 *
 * Además del espacio normal cubre los de ancho cero (U+200B..U+200D) y el BOM
 * (U+FEFF), que `trim()` NO elimina y que hacen que " 7702412100110" y
 * "7702412100110" sean dos códigos DISTINTOS para la base de datos: el índice
 * único no los ve como duplicados y una búsqueda exacta por el código tecleado
 * no encuentra la fila. (El espacio no-separable que deja un pegado desde Excel
 * sí cuenta como `\s`, así que entra por ahí.)
 */
const BORDES_INVISIBLES = /^[\s\u200b-\u200d\ufeff]+|[\s\u200b-\u200d\ufeff]+$/g;

/**
 * Forma canónica de un código de barras: sin espacios (ni invisibles) a los
 * lados, y `null` cuando no queda nada.
 *
 * Se aplica en los tres momentos —al LEER una fila, al BUSCAR/VALIDAR y al
 * GUARDAR— para que la validación de duplicados del alta, la búsqueda del
 * inventario y el escaneo del POS no puedan discrepar: todos comparan el mismo
 * valor normalizado.
 *
 * `null` (no cadena vacía) porque la columna es nullable y la unicidad de
 * Postgres ignora los NULL: un producto sin código no bloquea a los demás.
 */
export function normalizarCodigoBarras(valor: string | null | undefined): string | null {
  const limpio = (valor ?? "").replace(BORDES_INVISIBLES, "");
  return limpio || null;
}
