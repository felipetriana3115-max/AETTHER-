"use client";

import { Search } from "lucide-react";
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { findByBarcode, isOnline } from "../lib/offline/catalog";
import { buscarCodigoRAM } from "../lib/offline/catalogo-ram";
import { normalizarCodigoBarras } from "../lib/codigo-barras";
import type { ProductoLocal } from "../lib/offline/db";

/**
 * Escáner de código de barras reutilizable para el POS.
 *
 * Es un input con `autoFocus`: un lector físico "teclea" los dígitos y cierra con
 * Enter, así que capturamos Enter, buscamos el producto por `codigo_barras`
 * EXACTO y emitimos el resultado por callback. NO gestiona el carrito: eso es
 * responsabilidad del padre (venta_actual), lo que mantiene el componente
 * desacoplado y reusable (POS, entradas de inventario, etc.).
 *
 * RUTA RÁPIDA (la normal): el POS carga el catálogo vivo del tenant en un `Map`
 * en RAM al abrir la caja, así que resolver un código es un `Map.get` SÍNCRONO:
 * cero red, cero IndexedDB, cero `await`. Entre el pitido del lector y la línea
 * en el carrito no hay ni un tick de E/S.
 *
 * RUTA LENTA (índice aún sin cargar, o código ausente de él al pulsar Enter con
 * red): se cae a `findByBarcode` (app/lib/offline/catalog), que consulta
 * Supabase con red y el espejo de Dexie sin ella, y siembra el acierto en RAM.
 * Es el único camino asíncrono que queda, y no se toma mientras se teclea.
 *
 * AISLAMIENTO: el índice en RAM está llaveado por `empresaId` y `buscarCodigoRAM`
 * exige ese mismo id (se purga si no coincide); online manda RLS. El prop
 * `empresaId` lo resuelve el POS UNA vez al montar, para que el escaneo no tenga
 * que tocar `auth` en cada lectura.
 */

/**
 * Handle imperativo que el componente expone por `ref`. Permite al padre (p. ej.
 * el POS tras cobrar) devolver el foco al escáner sin acoplarse al input interno.
 */
export type BarcodeScannerHandle = {
  focus: () => void;
  /**
   * Inyecta un código leído por OTRA vía (la cámara del móvil) y dispara la
   * MISMA búsqueda que el Enter del lector físico. Así el escaneo por cámara
   * reusa `findByBarcode` tal cual —y con él RLS y el espejo local de la
   * empresa— en lugar de abrir una segunda ruta de consulta.
   */
  escanear: (codigo: string) => void;
};

/** Producto devuelto por el escaneo (espejo de `public.productos`). */
export type ProductoEscaneado = ProductoLocal;

type Props = {
  /** Se invoca con el producto hallado (para agregarlo a la venta actual). */
  onScan: (producto: ProductoEscaneado) => void;
  /** Se invoca cuando el código no existe en la empresa (feedback en el padre). */
  onNotFound?: (codigo: string) => void;
  /** Se invoca ante un error de consulta a Supabase. */
  onError?: (mensaje: string) => void;
  /** Texto del placeholder (por defecto orientado a escaneo). */
  placeholder?: string;
  /** Autofoco al montar (activo por defecto: es el flujo de caja rápido). */
  autoFocus?: boolean;
  /**
   * Empresa (tenant) activa. Es la llave del índice en RAM: sin ella —o si no
   * coincide con la del índice— no se usa la ruta rápida y se cae al camino
   * asíncrono, que vuelve a resolver la empresa por su cuenta.
   */
  empresaId?: string | null;
  /**
   * Teclado virtual a pedir al enfocar. `"none"` (el POS táctil) deja que el
   * lector USB/Bluetooth teclee sin que Android levante su teclado encima del
   * carrito; un teclado físico sigue funcionando igual.
   */
  inputMode?: "numeric" | "none" | "text";
};

/** Debounce de la búsqueda al escribir (ms). */
const DEBOUNCE_MS = 150;

function BarcodeScanner(
  {
    onScan,
    onNotFound,
    onError,
    placeholder = "Escanea o escribe el código de barras… (Enter)",
    autoFocus = true,
    empresaId = null,
    inputMode = "numeric",
  }: Props,
  ref: React.Ref<BarcodeScannerHandle>,
) {
  const [codigo, setCodigo] = useState("");
  // Evita disparar dos búsquedas concurrentes (Enter del lector + debounce).
  const buscandoRef = useRef(false);
  // Último valor ya consultado: evita re-consultar/re-agregar lo mismo.
  const ultimoRef = useRef("");
  // Temporizador del debounce de la búsqueda "al escribir".
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // Limpia el temporizador pendiente al desmontar.
  useEffect(() => () => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
  }, []);

  /**
   * Entrega el producto hallado: limpia el campo y lo manda al carrito. Está
   * aparte porque lo usan la ruta síncrona y la asíncrona.
   */
  const entregar = useCallback(
    (prod: ProductoEscaneado) => {
      setCodigo("");
      ultimoRef.current = "";
      onScan(prod);
    },
    [onScan],
  );

  /** Camino LENTO: solo cuando el índice en RAM aún no está disponible. */
  const buscarRemoto = useCallback(
    async (valor: string, reportarNoEncontrado: boolean, devolverFoco: boolean) => {
      if (buscandoRef.current) return;
      buscandoRef.current = true;
      try {
        const prod = await findByBarcode(valor);
        if (!prod) {
          if (reportarNoEncontrado) onNotFound?.(valor);
          return;
        }
        entregar(prod);
      } catch (e) {
        console.error("[BarcodeScanner] Error al buscar el producto:", e);
        onError?.("Error al buscar el producto.");
      } finally {
        buscandoRef.current = false;
        if (devolverFoco) inputRef.current?.focus();
      }
    },
    [entregar, onNotFound, onError],
  );

  /**
   * Resuelve el código. SÍNCRONO cuando el catálogo del tenant está en RAM (el
   * caso normal en caja): no devuelve promesa, no cede el hilo y el producto
   * entra al carrito en el mismo tick del Enter.
   *
   * `reportarNoEncontrado` solo se activa con Enter: mientras se escribe, un
   * código a medias no es un error que merezca aviso.
   *
   * `devolverFoco` existe por la cámara: en un móvil, reenfocar el input al
   * terminar levantaría el teclado virtual encima del carrito justo después de
   * cerrar el visor. Con el lector físico (el caso por defecto) sí queremos el
   * foco de vuelta para encadenar escaneos.
   */
  const buscar = useCallback(
    (valorCrudo: string, reportarNoEncontrado: boolean, devolverFoco = true) => {
      // MISMA normalización que usa el índice en RAM y que se grabó en la fila
      // (`normalizarCodigoBarras`): `trim()` a secas deja pasar los invisibles
      // (ancho cero, BOM) que mete un lector mal configurado o un pegado desde
      // Excel, y entonces el `Map.get` falla por un carácter que nadie ve.
      const valor = normalizarCodigoBarras(valorCrudo);
      if (!valor || buscandoRef.current) return;
      if (!reportarNoEncontrado && valor === ultimoRef.current) return;
      ultimoRef.current = valor;

      // `undefined` = no hay índice para este tenant todavía → camino lento.
      const enRam = buscarCodigoRAM(empresaId, valor);
      if (enRam) {
        entregar(enRam);
        // Solo se reenfoca tras un acierto: en el debounce "al escribir" un
        // focus() incondicional le arrebataría el cursor al cajero que acaba
        // de tocar la cantidad de una línea del carrito.
        if (devolverFoco) inputRef.current?.focus();
        return;
      }

      // `null` = el índice está cargado y ese código NO está en él. Antes eso
      // era un "no encontrado" definitivo; ahora, si el escaneo va en serio
      // (Enter o cámara) y hay red, se le pregunta al servidor: el producto
      // puede haberse dado de alta después de abrir la caja, o en otro equipo.
      // El acierto se siembra en RAM y en Dexie desde `findByBarcode`, así que
      // el siguiente escaneo del mismo código vuelve a ser O(1).
      //
      // Mientras se TECLEA no se consulta nada: un código a medias no merece un
      // viaje a la red.
      if (enRam === null && !(reportarNoEncontrado && isOnline())) {
        if (reportarNoEncontrado) {
          onNotFound?.(valor);
          if (devolverFoco) inputRef.current?.focus();
        }
        return;
      }

      void buscarRemoto(valor, reportarNoEncontrado, devolverFoco);
    },
    [empresaId, entregar, buscarRemoto, onNotFound],
  );

  // Expone `focus()` (el POS reenfoca el escáner tras cobrar) y `escanear()`
  // (código llegado por cámara) sin acoplar al padre con el input interno.
  useImperativeHandle(
    ref,
    () => ({
      focus: () => inputRef.current?.focus(),
      escanear: (valor: string) => {
        // Cancelamos el debounce en vuelo: el código de la cámara manda y no
        // queremos que una búsqueda a medio teclear lo pise.
        if (debounceRef.current) clearTimeout(debounceRef.current);
        setCodigo(valor); // visible en el input, como si lo hubiera tecleado el lector
        buscar(valor, true, false);
      },
    }),
    [buscar],
  );

  // Búsqueda "al escribir": 150 ms de debounce. Con el índice en RAM el coste
  // real de cada intento es un `Map.get`, así que el debounce existe solo para
  // no reconciliar React en cada pulsación del lector, no para ahorrar red.
  const onChange = useCallback(
    (valor: string) => {
      setCodigo(valor);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => buscar(valor, false), DEBOUNCE_MS);
    },
    [buscar],
  );

  // Enter (lector físico o manual): busca de inmediato y reporta si no existe.
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      if (debounceRef.current) clearTimeout(debounceRef.current);
      buscar(codigo, true);
    },
    [codigo, buscar],
  );

  return (
    <div className="relative">
      <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500">
        <Search className="h-5 w-5" aria-hidden />
      </span>
      <input
        ref={inputRef}
        autoFocus={autoFocus}
        inputMode={inputMode}
        value={codigo}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        className="w-full rounded-lg border border-zinc-800 bg-zinc-950 py-3.5 pl-11 pr-3 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
      />
    </div>
  );
}

export default forwardRef(BarcodeScanner);
