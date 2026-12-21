"use client";

import { Trash2, ArrowLeftRight, Banknote, AlertTriangle, CheckCircle2, Printer, X, RefreshCw, Plus, CircleDollarSign, User, Delete, Search, LogOut } from "lucide-react";
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useHotkeys } from "react-hotkeys-hook";
import PageShell from "../../components/PageShell";
import { useDashboard } from "../../components/DashboardProvider";
import { getEmpresaIdActiva } from "../../lib/auth";
import BarcodeScanner, { type BarcodeScannerHandle } from "../../components/BarcodeScanner";
import { soportaCamara } from "../../lib/barcode-camera";
import { formatCOP } from "../../lib/data-model";
import { fetchClientes, type Cliente } from "../../lib/clientes";
import { fetchVentasHoyPorMetodo, type VentasHoyPorMetodo } from "../../lib/corte";
import { loadDeviceSettings, type DrawerSettings, type PrinterSettings } from "../../lib/devices";
import {
  METODOS_CAJA,
  METODO_MIXTO,
  normalizarPagos,
  sumaPagos,
  type MetodoCaja,
  type PagoDesglose,
} from "../../lib/pagos";
import { fetchTirilla, DEFAULT_TIRILLA, type TirillaConfig } from "../../lib/tirilla";
import { openCashDrawer, printReceipt, type ReceiptData } from "../../lib/receipt";
import { cargarCatalogoEnRAM, descontarStockLocal } from "../../lib/offline/catalog";
import {
  buscarTextoRAM,
  primerosRAM,
  suscribirCatalogoRAM,
  versionCatalogoRAM,
} from "../../lib/offline/catalogo-ram";
import { enqueueVenta } from "../../lib/offline/outbox";
import { useOffline } from "../../lib/offline/useOffline";
import { useRolSesion } from "../../lib/useRol";
import {
  permiteStockNegativo,
  sincronizarPermitirStockNegativo,
  usePermitirStockNegativo,
} from "../../lib/stock-negativo";
import VentaDetalleModal from "../../components/VentaDetalleModal";
import TouchQwertyKeyboard from "../../components/TouchQwertyKeyboard";
import { buscarVentaPorFolio, type TicketEncontrado } from "../../lib/ventas";
import {
  MAX_EN_ESPERA,
  etiquetaPorDefecto,
  haceCuanto,
  loadEstadoCaja,
  programarGuardadoCaja,
  type CarritoEnEspera,
  type LineaCarrito,
  type Producto,
} from "../../lib/pos-carrito";

/**
 * Visor de cámara: se carga bajo demanda (`ssr: false`) porque toca
 * `navigator.mediaDevices` al montar y arrastra el decodificador ZXing (~300 KB).
 * Quien cobra con lector USB nunca lo descarga.
 */
const CameraScanner = dynamic(() => import("../../components/CameraScanner"), { ssr: false });

/**
 * Punto de Venta (POS) táctil — pensado para retail rápido (superior a Eleventa).
 *
 * Fuente de verdad: tabla `public.productos` en Supabase.
 * Columnas reales: id · descripcion · precio_venta · codigo_barras · stock_actual
 * · imagen_url (opcional; sin ella la tarjeta pinta las iniciales).
 * Las leemos con alias PostgREST (`nombre:descripcion`, `precio:precio_venta`)
 * para conservar las claves `nombre`/`precio` que usa el carrito sin renombrar
 * todo el componente.
 *
 * Flujos clave:
 *  - Escáner: input con autoFocus; al pulsar Enter busca por `codigo_barras`,
 *    añade 1 unidad al carrito y limpia el campo (listo para el siguiente código).
 *  - Grid táctil: botones grandes para los productos más frecuentes.
 *  - Cobro: valida stock, descuenta `stock_actual` por unidad vendida y registra
 *    el método de pago. El descuento usa un guard optimista (`.gte`) en la BD
 *    para impedir sobreventa aunque dos cajas cobren a la vez.
 */

// ── Tipos ────────────────────────────────────────────────────────────────────
//
// `Producto`, `LineaCarrito` y `CarritoEnEspera` viven en `lib/pos-carrito.ts`
// junto al espejo en `sessionStorage` que conserva la cuenta al navegar.

// Métodos de caja (dinero recibido) + "Fiado" (venta a crédito) + "Mixto"
// (cobro FRACCIONADO entre varios medios de caja). El fiado NO es caja: se carga
// al saldo del cliente y se cobra al abonar (ver registrar_venta_fiado). El
// mixto sí es caja, pero su importe se reparte entre los medios que lo componen
// (ver `pagosMixto` y la RPC registrar_venta_mixta).
type MetodoPago = MetodoCaja | "Fiado" | typeof METODO_MIXTO;

type Feedback = { tone: "error" | "ok"; msg: string } | null;

/**
 * Pago en efectivo capturado en el modal de cobro: lo que entrega el cliente y
 * el cambio que hay que devolverle. Solo vive en el cliente (UI + tirilla):
 * NO se envía a la cola ni a la RPC, la venta sigue registrándose igual.
 */
type PagoEfectivo = { recibido: number; devuelto: number };

/**
 * Lo que el banner del cambio mantiene anclado en pantalla tras cobrar: el
 * vuelto a entregar más el contexto para verificarlo (qué se cobró y con cuánto
 * pagó el cliente) sin reabrir la calculadora.
 *
 * En un cobro FRACCIONADO, `total` es el tramo en EFECTIVO (no el importe de la
 * venta): es contra esa porción contra la que se cuenta el vuelto, y `mixto`
 * hace que el banner lo diga con todas las letras en vez de dar a entender que
 * el cliente pagó toda la factura en billetes.
 */
type CambioPendiente = PagoEfectivo & { total: number; mixto?: boolean };

// ── Config de UI ─────────────────────────────────────────────────────────────

/** Denominaciones habituales en Colombia para agilizar la caja táctil. */
const MONTOS_RAPIDOS = [10000, 20000, 50000, 100000];

/**
 * `subscribe` vacío para `useSyncExternalStore`: el soporte de cámara del
 * navegador no cambia en caliente. Fuera del componente para que su identidad
 * sea estable entre renders.
 */
const SIN_SUSCRIPCION = () => () => {};

/** Debounce del buscador por nombre (ms). */
const BUSQUEDA_DEBOUNCE_MS = 150;

/**
 * Tope de resultados que se PINTAN. El filtro en RAM corta en cuanto los llena,
 * así que un catálogo de 10 000 ítems cuesta lo mismo que uno de 100: lo caro
 * en un equipo con poca RAM no es comparar cadenas, es montar nodos del DOM.
 */
const MAX_RESULTADOS = 15;

/** Casilla del desglose mixto editable con el teclado táctil. */
type CampoMixto = MetodoCaja | "recibido";

/** Casilla vacía del desglose mixto (un importe por medio de caja). */
const MONTOS_MIXTO_VACIO: Record<MetodoCaja, string> = {
  Efectivo: "",
  "Nequi/Daviplata": "",
  Bold: "",
};

const METODOS: { id: MetodoCaja; label: string; sub: string; classes: string }[] = [
  {
    id: "Efectivo",
    label: "Efectivo",
    sub: "Pago en caja",
    classes: "from-emerald-500 to-green-600 shadow-emerald-500/40",
  },
  {
    id: "Nequi/Daviplata",
    label: "Nequi / Daviplata",
    sub: "Billetera móvil",
    classes: "from-fuchsia-500 to-purple-600 shadow-fuchsia-500/40",
  },
  {
    id: "Bold",
    label: "Bold",
    sub: "Datáfono / tarjeta",
    classes: "from-sky-500 to-blue-600 shadow-sky-500/40",
  },
];

/**
 * Tirilla que NO salió por el canal directo (USB o puente). Guardamos el recibo
 * y su pin para poder reintentar exactamente el mismo trabajo desde el aviso.
 */
type ImpresionFallida = {
  msg: string;
  recibo: ReceiptData;
  drawerPin: 0 | 1 | null;
  reintentable: boolean;
};

/**
 * Pin del pulso ESC/POS que debe incrustarse en la tirilla para abrir el cajón
 * en esta venta, o `null` si no debe abrirse. Depende SOLO de la configuración
 * local del equipo (`localStorage`), nunca del tenant.
 *
 * EFECTIVO SIEMPRE ABRE: entra dinero físico y el cajero necesita el cajón para
 * guardar el billete y sacar el cambio, así que el pulso va sí o sí, sin
 * depender de los interruptores de Dispositivos. En un equipo sin cajón
 * conectado el pulso es inocuo (la impresora simplemente lo ignora).
 *
 * Un cobro FRACCIONADO cuenta como efectivo en cuanto UNO de sus tramos lo sea:
 * aunque solo entren $5.000 en billetes, esos billetes hay que guardarlos (y a
 * menudo dar cambio). Por eso `pagos` manda sobre la etiqueta "Mixto".
 *
 * Para el resto de métodos manda la configuración; "Fiado" queda fuera aunque
 * esté activo "cualquier método": no entra dinero a la caja, así que no hay
 * motivo para destrabar el cajón.
 */
function pinCajonPara(
  metodo: MetodoPago,
  drawer: DrawerSettings,
  pagos?: readonly PagoDesglose[],
): 0 | 1 | null {
  const entraEfectivo =
    metodo === "Efectivo" || (pagos ?? []).some((p) => p.metodo === "Efectivo" && p.monto > 0);
  if (entraEfectivo) return drawer.pin;
  if (!drawer.enabled || drawer.trigger !== "printer" || metodo === "Fiado") return null;
  return drawer.autoOpenAllMethods ? drawer.pin : null;
}

// Placeholder de imagen: iniciales del producto sobre un degradado.
function Placeholder({ nombre }: { nombre: string }) {
  const iniciales = nombre
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? "")
    .join("");
  return (
    <div className="flex h-14 w-full items-center justify-center rounded-lg bg-gradient-to-br from-violet-600/30 to-fuchsia-600/30 text-lg font-bold text-violet-200">
      {iniciales || "?"}
    </div>
  );
}

/**
 * Miniatura de la tarjeta: la foto del producto si tiene una, y si no (o si la
 * URL falla al cargar) exactamente el mismo placeholder de iniciales de antes.
 * Así la imagen es 100% opcional y un enlace roto nunca deja un hueco en el grid.
 */
const Miniatura = memo(function Miniatura({
  nombre,
  imagenUrl,
}: {
  nombre: string;
  imagenUrl?: string | null;
}) {
  const [fallo, setFallo] = useState(false);
  const url = imagenUrl?.trim();

  if (!url || fallo) return <Placeholder nombre={nombre} />;

  return (
    // eslint-disable-next-line @next/next/no-img-element -- URL remota de Storage:
    // miniatura pequeña que no necesita el optimizador de next/image (y evita
    // configurar remotePatterns por proyecto de Supabase).
    <img
      src={url}
      alt={nombre}
      loading="lazy"
      onError={() => setFallo(true)}
      className="h-14 w-full rounded-lg bg-zinc-900 object-cover"
    />
  );
});

/**
 * Tarjeta del grid táctil. MEMOIZADA a propósito: la página del POS vuelve a
 * renderizar con cada tecla del teclado numérico, cada feedback y cada línea
 * del carrito. Sin `memo`, las 12 tarjetas (con su <img>) se reconcilian en
 * todas esas pasadas, y eso es justo el lag que se siente en una tablet con
 * cola de gente. Solo recibe su producto y un `onAgregar` de identidad estable.
 */
const TarjetaProducto = memo(function TarjetaProducto({
  producto,
  onAgregar,
}: {
  producto: Producto;
  onAgregar: (p: Producto) => void;
}) {
  // Con "venta sin stock" activa, un 0 o negativo se vende igual que cualquier otro.
  const permitirNegativo = usePermitirStockNegativo();
  const agotado = !permitirNegativo && producto.stock_actual <= 0;
  return (
    <button
      type="button"
      onClick={() => onAgregar(producto)}
      disabled={agotado}
      className={`group flex flex-col gap-2 rounded-xl border p-3 text-left transition-all ${
        agotado
          ? "cursor-not-allowed border-red-500/30 bg-red-500/5 opacity-60"
          : "border-zinc-800 bg-zinc-950 hover:border-violet-500/50 hover:bg-zinc-900 active:scale-95"
      }`}
    >
      <Miniatura nombre={producto.nombre} imagenUrl={producto.imagen_url} />
      <span className="line-clamp-2 min-h-[2.5rem] text-sm font-medium text-zinc-100">
        {producto.nombre}
      </span>
      <span className="text-sm font-semibold text-violet-300">{formatCOP(producto.precio)}</span>
      <span className={`text-xs ${agotado ? "font-semibold text-red-400" : "text-zinc-500"}`}>
        {agotado ? "AGOTADO" : `Stock: ${producto.stock_actual}`}
      </span>
    </button>
  );
});

/**
 * Fila del buscador por nombre. Memoizada y deliberadamente plana: sin imagen,
 * sin gradientes y sin transiciones. Se repinta hasta 15 veces por búsqueda en
 * equipos con poca RAM, así que cada nodo de más se paga en cada pulsación.
 */
const FilaResultado = memo(function FilaResultado({
  producto,
  onAgregar,
  indice,
  activo = false,
}: {
  producto: Producto;
  onAgregar: (p: Producto) => void;
  /** Posición en la lista (para llevarla a la vista al navegar con flechas). */
  indice?: number;
  /** Resaltada por la navegación con flechas del teclado físico. */
  activo?: boolean;
}) {
  const permitirNegativo = usePermitirStockNegativo();
  const agotado = !permitirNegativo && producto.stock_actual <= 0;
  return (
    <button
      type="button"
      data-idx={indice}
      // No roba el foco al input: en PC se sigue tecleando tras clicar una fila.
      onPointerDown={(e) => e.preventDefault()}
      onClick={() => onAgregar(producto)}
      disabled={agotado}
      className={`flex min-h-12 w-full touch-manipulation items-center justify-between gap-3 rounded-lg px-3 py-3 text-left ${
        agotado
          ? "cursor-not-allowed opacity-50"
          : activo
            ? "bg-violet-500/15 ring-1 ring-violet-500/50"
            : "hover:bg-violet-500/10 active:bg-violet-500/15"
      }`}
    >
      <span className="min-w-0 flex-1 truncate text-sm text-zinc-100">{producto.nombre}</span>
      <span className="shrink-0 text-sm font-semibold tabular-nums text-violet-300">
        {formatCOP(producto.precio)}
      </span>
      <span
        className={`w-20 shrink-0 text-right text-xs tabular-nums ${
          agotado ? "font-semibold text-red-400" : "text-zinc-500"
        }`}
      >
        {agotado ? "AGOTADO" : `Stock ${producto.stock_actual}`}
      </span>
    </button>
  );
});

/**
 * Línea del carrito. Memoizada: al teclear en el modal de cobro (o al sumar
 * una unidad en OTRA línea) el resto del carrito ya no se vuelve a pintar.
 *
 * La cantidad NO es un `<input>` (abriría el teclado de Android): es un botón
 * que muestra las unidades y, al tocarlo, abre <ModalCantidad> con el teclado
 * numérico táctil y atajos (2, 5, 10, 12, 30) para fijar el total de golpe en
 * vez de pulsar + doce veces.
 */
const FilaCarrito = memo(function FilaCarrito({
  linea,
  seleccionada,
  onSeleccionar,
  onCambiarQty,
  onEditarQty,
  onQuitar,
}: {
  linea: LineaCarrito;
  seleccionada: boolean;
  onSeleccionar: (id: string | number) => void;
  onCambiarQty: (id: string | number, delta: number) => void;
  onEditarQty: (linea: LineaCarrito) => void;
  onQuitar: (id: string | number) => void;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onSeleccionar(linea.id)}
      className={`flex min-w-0 cursor-pointer flex-wrap items-center gap-x-3 gap-y-2 p-3 transition-colors ${
        seleccionada
          ? "bg-violet-500/15 ring-1 ring-inset ring-violet-500/50"
          : "hover:bg-zinc-800/30"
      }`}
    >
      <div className="min-w-0 flex-1 basis-16">
        <p className="truncate text-sm font-medium text-zinc-100">
          {linea.nombre}
          {linea.esComun && (
            <span className="ml-1.5 rounded bg-violet-500/20 px-1.5 py-0.5 text-[10px] font-medium text-violet-300">
              común
            </span>
          )}
        </p>
        <p className="truncate text-xs text-zinc-500 tabular-nums">
          {formatCOP(linea.precio)} · {formatCOP(linea.precio * linea.qty)}
        </p>
      </div>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onCambiarQty(linea.id, -1);
          }}
          className="flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-800 text-lg text-zinc-300 hover:bg-zinc-800 active:scale-95"
          aria-label="Quitar una unidad"
        >
          −
        </button>
        <button
          type="button"
          aria-label={`Cantidad de ${linea.nombre}: ${linea.qty}. Toca para cambiarla`}
          title="Toca para fijar la cantidad exacta"
          onClick={(e) => {
            e.stopPropagation();
            onEditarQty(linea);
          }}
          className="h-10 min-w-12 touch-manipulation rounded-lg border border-zinc-800 bg-zinc-950 px-2 text-center text-base font-semibold tabular-nums text-zinc-100 hover:border-violet-500/60 active:scale-95"
        >
          {linea.qty}
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onCambiarQty(linea.id, 1);
          }}
          className="flex h-10 w-10 items-center justify-center rounded-lg border border-zinc-800 text-lg text-zinc-300 hover:bg-zinc-800 active:scale-95"
          aria-label="Agregar una unidad"
        >
          +
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onQuitar(linea.id);
          }}
          className="ml-1 flex h-10 w-10 items-center justify-center rounded-lg text-zinc-500 hover:bg-red-500/10 hover:text-red-400"
          aria-label="Eliminar del carrito"
        >
          <Trash2 className="h-5 w-5" aria-hidden />
        </button>
      </div>
    </div>
  );
});

/**
 * Barra de cobro flotante — ERGONOMÍA TÁCTIL.
 *
 * Los botones de cobro vivían al fondo de la columna derecha: en hora pico
 * había que desplazar la pantalla hasta abajo para cerrar cada venta. Aquí
 * quedan FIJOS sobre el borde inferior, a la altura del pulgar y junto a la
 * zona de escaneo, con el total siempre a la vista.
 *
 * Memoizada: solo se repinta cuando cambian el importe, las unidades, el
 * cliente o el estado de cobro — no con cada tecla del resto de la página.
 */
const DockCobro = memo(function DockCobro({
  total,
  unidades,
  cobrando,
  clienteNombre,
  onEfectivo,
  onMetodo,
  onMixto,
  onFiado,
}: {
  total: number;
  unidades: number;
  cobrando: boolean;
  clienteNombre: string | null;
  onEfectivo: () => void;
  onMetodo: (m: MetodoCaja) => void;
  onMixto: () => void;
  onFiado: () => void;
}) {
  return (
    // `md:left-64` deja libre el ancho del <Sidebar>, que en escritorio ocupa
    // su propia columna. z-30: por debajo de los modales (z-50) y del menú móvil.
    <div className="fixed inset-x-0 bottom-0 z-30 md:left-64">
      {/* Fondo OPACO y sin `backdrop-blur`: este dock está fijo sobre contenido
          que se desplaza, así que el desenfoque se recalculaba en cada frame de
          scroll — el peor caso posible en una GPU Android de gama baja. */}
      <div className="pb-safe border-t border-violet-500/25 bg-zinc-950 px-3 py-2.5 shadow-[0_-12px_32px_rgba(0,0,0,0.65)]">
        <div className="mx-auto max-w-5xl">
          <div className="mb-2 flex min-w-0 items-baseline justify-between gap-3">
            <span className="min-w-0 truncate text-xs text-zinc-400">
              {unidades} und · {clienteNombre ?? "Venta general"}
            </span>
            <span className="shrink-0 whitespace-nowrap text-2xl font-bold tabular-nums text-zinc-50 sm:text-3xl">
              {formatCOP(total)}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 lg:grid-cols-5">
            {METODOS.map((m) => (
              <button
                key={m.id}
                type="button"
                disabled={cobrando}
                onClick={() => (m.id === "Efectivo" ? onEfectivo() : onMetodo(m.id))}
                title={m.sub}
                className={`flex h-16 min-w-0 items-center justify-center rounded-xl bg-gradient-to-r px-3 text-center text-sm font-semibold text-white shadow-lg transition-all active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40 ${
                  m.id === "Efectivo" ? "col-span-2 lg:col-span-1" : ""
                } ${m.classes}`}
              >
                {cobrando ? "…" : m.label}
              </button>
            ))}

            {/* Pago fraccionado: reparte el total entre varios medios de caja. */}
            <button
              type="button"
              disabled={cobrando}
              onClick={onMixto}
              title="Cobrar esta venta con varios medios de pago a la vez"
              className="flex h-16 min-w-0 items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-violet-500/50 bg-violet-500/10 px-3 text-center text-sm font-semibold text-violet-200 transition-all hover:bg-violet-500/15 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40"
            >
              <ArrowLeftRight className="h-4 w-4" aria-hidden /> Fraccionado
            </button>

            {/* Fiado (venta a crédito): carga el total al saldo del cliente. */}
            <button
              type="button"
              disabled={cobrando}
              onClick={onFiado}
              title={clienteNombre ? `Fiar a ${clienteNombre}` : "Selecciona un cliente para fiar"}
              className="flex h-16 min-w-0 flex-col items-center justify-center rounded-xl border-2 border-dashed border-amber-500/50 bg-amber-500/10 px-3 text-center text-sm font-semibold text-amber-200 transition-all hover:bg-amber-500/15 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-40"
            >
              Fiado
              <span className="max-w-full truncate text-[10px] font-normal text-amber-300/80">
                {clienteNombre ?? "Elige cliente"}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
});

/**
 * Buscador por nombre — ESTADO AISLADO.
 *
 * El texto que se teclea vive AQUÍ, no en `PosPage`. Antes cada pulsación
 * hacía un `setState` en la página entera: en una terminal Android de gama
 * baja eso es reconciliar el grid, el carrito y el dock en cada letra. Ahora
 * el padre solo se entera del `termino` ya depurado (150 ms), y entre medias
 * lo único que se repinta es este input.
 *
 * `limpiar()` se expone por ref porque el padre vacía el buscador tras agregar
 * un producto; hacerlo por prop devolvería el texto al estado del padre y
 * perderíamos justo lo que vinimos a ganar.
 */
type BuscadorNombreHandle = { limpiar: () => void };

const BuscadorNombre = memo(
  forwardRef(function BuscadorNombre(
    {
      resultados,
      mostrarLista,
      onTermino,
      onAgregar,
      onCerrar,
    }: {
      resultados: Producto[];
      mostrarLista: boolean;
      onTermino: (termino: string) => void;
      onAgregar: (p: Producto) => void;
      /** Vuelve a esconder el buscador (botón ✕ o Escape). */
      onCerrar: () => void;
    },
    ref: React.Ref<BuscadorNombreHandle>,
  ) {
    const [valor, setValor] = useState("");
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    // Último término entregado al padre: dice si `resultados` ya refleja `valor`.
    const enviadoRef = useRef("");
    // Enter pulsado con el debounce aún en vuelo: se resuelve en cuanto llegan
    // los resultados del término recién enviado.
    const enterPendienteRef = useRef(false);
    const listaRef = useRef<HTMLDivElement>(null);
    // Fila resaltada con las flechas. Va atada a la lista en la que se eligió:
    // si los resultados cambian, el resaltado se descarta sin un setState extra.
    const [sel, setSel] = useState<{ lista: Producto[]; i: number }>({ lista: resultados, i: -1 });
    const activo = sel.lista === resultados ? sel.i : -1;

    const enviar = useCallback(
      (t: string) => {
        enviadoRef.current = t;
        onTermino(t);
      },
      [onTermino],
    );

    const limpiar = useCallback(() => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      enterPendienteRef.current = false;
      setValor("");
      enviar("");
    }, [enviar]);

    useImperativeHandle(ref, () => ({ limpiar }), [limpiar]);

    // Cancela el debounce en vuelo al cerrar el buscador o salir del POS.
    useEffect(
      () => () => {
        if (debounceRef.current) clearTimeout(debounceRef.current);
      },
      [],
    );

    // Con el panel a pantalla completa, la página de abajo no debe desplazarse
    // (en iOS/Android el gesto "atravesaría" el overlay).
    useEffect(() => {
      const previo = document.body.style.overflow;
      document.body.style.overflow = "hidden";
      return () => {
        document.body.style.overflow = previo;
      };
    }, []);

    const alEscribir = (v: string) => {
      setValor(v);
      if (debounceRef.current) clearTimeout(debounceRef.current);
      debounceRef.current = setTimeout(() => enviar(v.trim()), BUSQUEDA_DEBOUNCE_MS);
    };

    /** Agrega la fila `i` si está disponible; si no, la primera con stock. */
    const elegir = useCallback(
      (lista: Producto[], i: number) => {
        // Con venta sin stock activa, cualquier fila es elegible (también 0/negativo).
        const disponible = (x: Producto) => permiteStockNegativo() || x.stock_actual > 0;
        const p =
          i >= 0 && lista[i] && disponible(lista[i])
            ? lista[i]
            : lista.find(disponible);
        if (p) onAgregar(p);
      },
      [onAgregar],
    );

    /** Enter / "Listo": agrega la fila resaltada o el primer resultado disponible. */
    const confirmar = () => {
      const t = valor.trim();
      if (t !== enviadoRef.current) {
        // El debounce aún no entregó este término: se adelanta y se espera
        // a los resultados para no agregar algo de la búsqueda anterior.
        if (debounceRef.current) clearTimeout(debounceRef.current);
        enterPendienteRef.current = true;
        enviar(t);
        return;
      }
      elegir(resultados, activo);
    };

    useEffect(() => {
      if (!enterPendienteRef.current) return;
      enterPendienteRef.current = false;
      elegir(resultados, -1);
    }, [resultados, elegir]);

    /** Flechas del teclado físico: mueve el resaltado y lo mantiene a la vista. */
    const mover = (delta: 1 | -1) => {
      const n = resultados.length;
      if (!mostrarLista || n === 0) return;
      const i = activo < 0 ? (delta === 1 ? 0 : n - 1) : (activo + delta + n) % n;
      setSel({ lista: resultados, i });
      requestAnimationFrame(() => {
        listaRef.current
          ?.querySelector(`[data-idx="${i}"]`)
          ?.scrollIntoView({ block: "nearest" });
      });
    };

    // Mensaje de la zona central cuando no hay filas que pintar. Ocupa el MISMO
    // hueco que la lista, así que nada cambia de alto al empezar a teclear.
    const aviso =
      valor.trim() === ""
        ? "Escribe para buscar productos…"
        : !mostrarLista
          ? "Escribe al menos 2 letras…"
          : resultados.length === 0
            ? "Sin coincidencias en el catálogo."
            : null;

    /*
     * Panel a pantalla completa en 3 zonas de alto FIJO (h-dvh):
     *   arriba  (shrink-0)          → campo + cerrar
     *   centro  (flex-1, min-h-0)   → resultados con scroll propio
     *   abajo   (shrink-0)          → QWERTY anclado a la base
     * El centro absorbe cualquier cambio de contenido, así que el teclado no
     * se mueve ni un píxel mientras se escribe. Se monta en <body> por portal
     * para que ningún ancestro con transform/blur rompa el `fixed`.
     */
    return createPortal(
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Buscar producto por nombre"
        className="fixed inset-0 z-50 flex h-dvh flex-col bg-zinc-950 text-zinc-100"
      >
        {/* ── Zona superior ── */}
        <div className="shrink-0 border-b border-zinc-800 bg-zinc-900 px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
          <div className="mx-auto flex w-full max-w-3xl gap-2">
            <div className="relative min-w-0 flex-1">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-zinc-500"
                aria-hidden
              />
              <input
                id="buscar-producto"
                // `inputMode="none"`: Android NO saca su teclado; se escribe con
                // el QWERTY propio de abajo. En PC el foco (autoFocus) deja
                // teclear normal con el teclado físico.
                autoFocus
                inputMode="none"
                value={valor}
                onChange={(e) => alEscribir(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    onCerrar();
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    confirmar();
                  } else if (e.key === "ArrowDown") {
                    e.preventDefault();
                    mover(1);
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    mover(-1);
                  }
                }}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="search"
                placeholder="¿Sin código? Busca por nombre…"
                aria-label="Buscar producto por nombre"
                className="h-12 w-full rounded-lg border border-zinc-800 bg-zinc-950 pl-10 pr-3 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
              />
            </div>
            <button
              type="button"
              onClick={onCerrar}
              aria-label="Cerrar la búsqueda por texto"
              className="flex h-12 w-14 shrink-0 touch-manipulation items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 active:scale-95"
            >
              <X className="h-7 w-7" aria-hidden />
            </button>
          </div>
        </div>

        {/* ── Zona central: resultados con scroll interno ── */}
        <div
          ref={listaRef}
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2"
        >
          {aviso !== null ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-sm text-zinc-500">
              {aviso}
            </div>
          ) : (
            <div className="mx-auto w-full max-w-3xl space-y-1">
              {resultados.map((p, i) => (
                <FilaResultado
                  key={p.id}
                  producto={p}
                  onAgregar={onAgregar}
                  indice={i}
                  activo={i === activo}
                />
              ))}
              {resultados.length === MAX_RESULTADOS && (
                <p className="px-3 py-2 text-[11px] text-zinc-600">
                  Se muestran los primeros {MAX_RESULTADOS}. Afina el término.
                </p>
              )}
            </div>
          )}
        </div>

        {/* ── Zona inferior: QWERTY anclado (respeta la barra del sistema) ── */}
        <div className="shrink-0 border-t border-zinc-800 bg-zinc-900 px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <TouchQwertyKeyboard
            value={valor}
            onChange={alEscribir}
            // "Listo" (o Enter fuera del input): con texto, agrega el primer
            // resultado disponible; con el campo vacío, cierra el panel.
            onClose={() => (valor.trim() === "" ? onCerrar() : confirmar())}
            onEscape={onCerrar}
            className="mx-auto w-full max-w-3xl"
          />
        </div>
      </div>,
      document.body,
    );
  }),
);

/**
 * Buscador de factura por folio — también con el texto en estado local, por el
 * mismo motivo que el de nombre: teclear un número de tirilla no tiene por qué
 * repintar la caja entera. El padre solo recibe el folio al enviar el formulario.
 */
type BuscadorFolioHandle = { limpiar: () => void };

const BuscadorFolio = memo(
  forwardRef(function BuscadorFolio(
    {
      buscando,
      onBuscar,
    }: {
      buscando: boolean;
      onBuscar: (folio: string) => void;
    },
    ref: React.Ref<BuscadorFolioHandle>,
  ) {
    const [folio, setFolio] = useState("");

    // El padre vacía el campo cuando la factura se abre con éxito.
    useImperativeHandle(ref, () => ({ limpiar: () => setFolio("") }), []);

    return (
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          onBuscar(folio);
        }}
      >
        <input
          id="folio-ticket"
          value={folio}
          onChange={(e) => setFolio(e.target.value)}
          inputMode="numeric"
          autoComplete="off"
          placeholder="Nº de factura, ej. #00291"
          className="min-w-0 flex-1 rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-3 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
        />
        <button
          type="submit"
          disabled={buscando || folio.trim() === ""}
          title="Abre esa factura para solicitar la devolución de sus ítems"
          className="inline-flex shrink-0 items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 text-sm font-semibold text-amber-200 transition-colors hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          {buscando ? "Buscando…" : "Buscar"}
        </button>
      </form>
    );
  }),
);

/**
 * Grid de productos frecuentes. Memoizar solo las tarjetas no bastaba: el
 * `.map` seguía ejecutándose y recreando 12 elementos en CADA render del POS
 * (abrir un modal, un feedback, una tecla del teclado numérico). Con la
 * sección entera memoizada, abrir el modal de cobro ya no toca este subárbol.
 */
const PanelFrecuentes = memo(function PanelFrecuentes({
  productos,
  onAgregar,
}: {
  productos: Producto[];
  onAgregar: (p: Producto) => void;
}) {
  return (
    <div className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-4">
      <h3 className="mb-3 text-sm font-semibold text-zinc-100">Productos frecuentes</h3>
      {productos.length === 0 ? (
        <p className="py-8 text-center text-sm text-zinc-500">
          No hay productos cargados en el inventario.
        </p>
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          {productos.map((p) => (
            <TarjetaProducto key={p.id} producto={p} onAgregar={onAgregar} />
          ))}
        </div>
      )}
    </div>
  );
});

/**
 * Listado de líneas del carrito. Mismo razonamiento que `PanelFrecuentes`:
 * solo se repinta cuando cambian el carrito o la línea seleccionada, nunca al
 * escribir en un buscador ni al abrir/cerrar un modal.
 */
const ListaCarrito = memo(function ListaCarrito({
  carrito,
  seleccionado,
  onSeleccionar,
  onCambiarQty,
  onEditarQty,
  onQuitar,
}: {
  carrito: LineaCarrito[];
  seleccionado: string | number | null;
  onSeleccionar: (id: string | number) => void;
  onCambiarQty: (id: string | number, delta: number) => void;
  onEditarQty: (linea: LineaCarrito) => void;
  onQuitar: (id: string | number) => void;
}) {
  return (
    <div className="max-h-[40vh] flex-1 divide-y divide-zinc-800/70 overflow-y-auto lg:max-h-[calc(100vh-24rem)]">
      {carrito.length === 0 ? (
        <p className="p-8 text-center text-sm text-zinc-500">Agrega productos para iniciar la venta.</p>
      ) : (
        carrito.map((l) => (
          <FilaCarrito
            key={l.id}
            linea={l}
            seleccionada={seleccionado === l.id}
            onSeleccionar={onSeleccionar}
            onCambiarQty={onCambiarQty}
            onEditarQty={onEditarQty}
            onQuitar={onQuitar}
          />
        ))
      )}
    </div>
  );
});

/** Nombre con el que entra al carrito un artículo común (ítem suelto). */
const NOMBRE_COMUN = "Varios";

/** Atajos de importe del artículo común (lo más vendido "suelto" en mostrador). */
const MONTOS_COMUN = [500, 1000, 2000, 5000, 10000];

/** Teclas del teclado numérico táctil (el ⌫ se pinta aparte con su icono). */
const TECLAS_NUMERICAS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "00", "0"] as const;

/**
 * Aplica una tecla del teclado numérico a un importe en dígitos: "back" borra
 * la última cifra, "clear" lo vacía; el resto se concatena sin ceros a la
 * izquierda y con tope de 9 cifras (cientos de millones de pesos).
 */
function aplicarTecla(prev: string, tecla: string): string {
  if (tecla === "back") return prev.slice(0, -1);
  if (tecla === "clear") return "";
  return (prev + tecla).replace(/^0+(?=\d)/, "").slice(0, 9);
}

/**
 * Suelta el foco del elemento activo. Con ningún input enfocado, Android
 * esconde (o no llega a sacar) su teclado virtual.
 */
function soltarFoco() {
  if (typeof document === "undefined") return;
  (document.activeElement as HTMLElement | null)?.blur();
}

/**
 * Teclado numérico táctil — sustituye al teclado virtual de Android en caja.
 * Memoizado: `onTecla` tiene identidad estable, así que teclear solo repinta
 * el display, no las 12 teclas.
 */
const TecladoNumerico = memo(function TecladoNumerico({
  onTecla,
  compacto = false,
}: {
  onTecla: (tecla: string) => void;
  /** Teclas de h-12 en vez de h-14 (modales que deben caber sin scroll). */
  compacto?: boolean;
}) {
  const alto = compacto ? "h-12" : "h-14";
  return (
    <div className="grid grid-cols-3 gap-2">
      {TECLAS_NUMERICAS.map((t) => (
        <button
          key={t}
          type="button"
          onClick={() => onTecla(t)}
          className={`${alto} touch-manipulation rounded-lg border border-zinc-800 bg-zinc-950 text-xl font-semibold text-zinc-100 hover:bg-zinc-800 active:scale-95`}
        >
          {t}
        </button>
      ))}
      <button
        type="button"
        onClick={() => onTecla("back")}
        onDoubleClick={() => onTecla("clear")}
        aria-label="Borrar último dígito"
        title="Borrar (doble toque: limpiar)"
        className={`flex ${alto} touch-manipulation items-center justify-center rounded-lg border border-zinc-800 bg-zinc-950 text-xl text-zinc-300 hover:bg-red-500/10 hover:text-red-400 active:scale-95`}
      >
        <Delete className="h-5 w-5" aria-hidden />
      </button>
    </div>
  );
});

/**
 * Teclado FÍSICO mientras un modal de importe está abierto. Con el foco fuera
 * de cualquier input (justo para que Android no saque su teclado), los
 * eventos llegan a `window`: aquí se traducen a las mismas teclas del teclado
 * táctil para no perder el flujo híbrido de las cajas con teclado USB.
 */
function useTecladoFisico(
  activo: boolean,
  onTecla: (tecla: string) => void,
  onEnter: () => void,
  onEscape: () => void,
) {
  // Refs: el listener se registra una sola vez por apertura y siempre llama a
  // la versión vigente de cada handler.
  const handlers = useRef({ onTecla, onEnter, onEscape });
  useEffect(() => {
    handlers.current = { onTecla, onEnter, onEscape };
  });
  useEffect(() => {
    if (!activo) return;
    const onKey = (e: KeyboardEvent) => {
      // Si algún input sí tiene el foco (p. ej. el de otro modal), no se roba.
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (/^\d$/.test(e.key)) {
        e.preventDefault();
        handlers.current.onTecla(e.key);
      } else if (e.key === "Backspace") {
        e.preventDefault();
        handlers.current.onTecla("back");
      } else if (e.key === "Enter") {
        e.preventDefault();
        handlers.current.onEnter();
      } else if (e.key === "Escape") {
        e.preventDefault();
        handlers.current.onEscape();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activo]);
}

/** Atajos de cantidad: un toque fija las unidades y cierra el teclado. */
const CANTIDADES_RAPIDAS = [2, 5, 10, 12, 30];

/**
 * Modal de cantidad de una línea del carrito — TECLADO TÁCTIL, SIN INPUTS.
 *
 * Arranca vacío (mostrando la cantidad actual como referencia) para que lo
 * tecleado REEMPLACE las unidades en vez de concatenarse. Los atajos confirman
 * al instante; con el teclado se confirma con "Listo". 0 quita la línea (lo
 * resuelve `fijarQty`), y el tope de stock también se aplica allí.
 */
const ModalCantidad = memo(function ModalCantidad({
  linea,
  onCerrar,
  onConfirmar,
}: {
  linea: LineaCarrito;
  onCerrar: () => void;
  onConfirmar: (id: string | number, qty: number) => void;
}) {
  const [valor, setValor] = useState("");
  const vacio = valor === "";
  const qty = vacio ? linea.qty : Number(valor);
  const limitado = Number.isFinite(linea.stock_actual);

  const teclear = useCallback((tecla: string) => {
    // 4 cifras bastan para unidades y evitan un "999999" accidental.
    setValor((prev) => aplicarTecla(prev, tecla).slice(0, 4));
  }, []);

  const confirmar = (n: number) => onConfirmar(linea.id, n);
  const listo = () => (vacio ? onCerrar() : confirmar(Number(valor)));

  useTecladoFisico(true, teclear, listo, onCerrar);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="cantidad-titulo"
      onClick={onCerrar}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-violet-500/25 bg-zinc-900 p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="cantidad-titulo" className="truncate text-base font-semibold text-zinc-100">
          Cantidad · {linea.nombre}
        </h3>
        <p className="mt-0.5 text-xs text-zinc-500">
          {formatCOP(linea.precio)} c/u{limitado ? ` · Stock ${linea.stock_actual}` : ""}
        </p>

        {/* Display (no editable): la cantidad actual en gris hasta teclear. */}
        <div className="mt-3 flex items-baseline justify-between rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-3">
          <span className="text-sm tabular-nums text-zinc-500">{formatCOP(linea.precio * qty)}</span>
          <span
            aria-live="polite"
            className={`text-4xl font-bold tabular-nums ${vacio ? "text-zinc-600" : "text-violet-200"}`}
          >
            {qty}
          </span>
        </div>

        {/* Atajos: confirman al instante */}
        <div className="mt-2.5 grid grid-cols-5 gap-1.5">
          {CANTIDADES_RAPIDAS.map((n) => (
            <button
              key={n}
              type="button"
              onClick={() => confirmar(n)}
              className="h-12 touch-manipulation rounded-lg border border-violet-500/30 bg-violet-500/10 text-base font-semibold text-violet-200 hover:bg-violet-500/20 active:scale-95"
            >
              {n}
            </button>
          ))}
        </div>

        <div className="mt-2.5">
          <TecladoNumerico onTecla={teclear} />
        </div>

        <div className="mt-4 flex gap-2.5">
          <button
            type="button"
            onClick={onCerrar}
            className="h-14 flex-1 touch-manipulation rounded-xl border border-zinc-700 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={listo}
            className="h-14 flex-[1.4] touch-manipulation rounded-xl bg-gradient-to-r from-violet-500 to-fuchsia-600 text-base font-semibold text-white active:scale-[0.98]"
          >
            {!vacio && Number(valor) === 0 ? "Quitar del carrito" : "Listo"}
          </button>
        </div>
      </div>
    </div>
  );
});

/**
 * Modal "Artículo común" (Ctrl+P) — CALCULADORA TÁCTIL, SIN INPUTS.
 *
 * Ni un solo `<input>`: el importe se arma con el teclado numérico en pantalla
 * y los atajos de billete, así que el teclado QWERTY de Android jamás aparece.
 * El ítem entra como "Varios" salvo que se le ponga nombre con el QWERTY propio
 * (botón "✎ Poner nombre" o tecleando letras en un teclado físico).
 *
 * El importe vive dentro del modal: teclear no repinta `PosPage`. Se monta al
 * abrirse (`{comunAbierto && …}`), así que siempre empieza en $ 0.
 */
const ModalArticuloComun = memo(function ModalArticuloComun({
  onCerrar,
  onConfirmar,
}: {
  onCerrar: () => void;
  onConfirmar: (nombre: string, precioTexto: string) => void;
}) {
  const [precio, setPrecio] = useState("");
  const monto = Number(precio) || 0;
  // Nombre opcional: vacío = entra como "Varios". Se escribe con el teclado
  // QWERTY propio (nunca un <input>), así Android no saca el suyo.
  const [nombre, setNombre] = useState("");
  const [editandoNombre, setEditandoNombre] = useState(false);

  const teclear = useCallback((tecla: string) => {
    setPrecio((prev) => aplicarTecla(prev, tecla));
  }, []);

  const agregar = () => {
    if (monto <= 0) return;
    onConfirmar(nombre.trim() || NOMBRE_COMUN, precio);
  };

  const cerrarNombre = useCallback(() => {
    setNombre((n) => n.trim());
    setEditandoNombre(false);
  }, []);

  // Mientras se escribe el nombre, el teclado físico es del QWERTY: dígitos y
  // Backspace no deben tocar a la vez el importe.
  useTecladoFisico(!editandoNombre, teclear, agregar, onCerrar);

  // En PC, empezar a teclear letras abre el nombre sin tener que tocar nada.
  useEffect(() => {
    if (editandoNombre) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
      if (e.ctrlKey || e.altKey || e.metaKey) return;
      if (e.key.length !== 1 || !/\p{L}/u.test(e.key)) return;
      e.preventDefault();
      const letra = e.key;
      setNombre((n) => (n === "" ? letra.toLocaleUpperCase("es") : n + letra.toLocaleLowerCase("es")));
      setEditandoNombre(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editandoNombre]);

  return (
    <div
      // Fondo sólido semitransparente: un `backdrop-blur` obliga a la GPU a
      // releer y desenfocar todo lo que hay debajo en cada frame, y en las
      // Android POS de gama baja eso se traduce en que el modal "tarda" en
      // aparecer. El velo plano cuesta un relleno de color.
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="comun-titulo"
      onClick={onCerrar}
    >
      <div
        className={`max-h-[95vh] w-full overflow-y-auto rounded-2xl border border-violet-500/25 bg-zinc-900 p-5 ${
          editandoNombre ? "max-w-lg" : "max-w-sm"
        }`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <h3 id="comun-titulo" className="shrink-0 text-base font-semibold text-zinc-100">
            Artículo común
          </h3>
          {!editandoNombre && (
            <button
              type="button"
              onClick={() => setEditandoNombre(true)}
              title={`Sin nombre entra como “${NOMBRE_COMUN}”`}
              className="min-w-0 touch-manipulation truncate rounded-lg px-2 py-1.5 text-xs font-medium text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
            >
              {nombre ? `✎ ${nombre}` : "✎ Poner nombre"}
            </button>
          )}
        </div>

        {/* Nombre: display (un div, NO un input) + teclado QWERTY propio. */}
        {editandoNombre && (
          <div className="mt-3 space-y-2">
            <div
              aria-live="polite"
              aria-label="Nombre del artículo"
              className="flex h-12 items-center rounded-xl border border-violet-500/50 bg-zinc-950 px-4 text-lg text-zinc-100"
            >
              {nombre ? (
                <span className="truncate">{nombre}</span>
              ) : (
                <span className="truncate text-zinc-500">{NOMBRE_COMUN}</span>
              )}
              <span className="ml-0.5 h-6 w-0.5 shrink-0 animate-pulse bg-violet-400" aria-hidden />
            </div>
            <TouchQwertyKeyboard
              value={nombre}
              onChange={setNombre}
              onClose={cerrarNombre}
              autoMayuscula
              maxLength={40}
            />
          </div>
        )}

        {/* Display del importe (no editable: lo controla el teclado táctil). */}
        <div
          aria-live="polite"
          className="mt-3 rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-3 text-right text-4xl font-bold tabular-nums text-violet-200"
        >
          {formatCOP(monto)}
        </div>

        {/* Calculadora del importe. Mientras se escribe el nombre se oculta:
            dos teclados apilados no caben en una POS de 8" sin scroll. */}
        {!editandoNombre && (
          <>
            {/* Atajos de importe */}
            <div className="mt-2.5 grid grid-cols-5 gap-1.5">
              {MONTOS_COMUN.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setPrecio(String(m))}
                  className="h-11 touch-manipulation rounded-lg border border-violet-500/30 bg-violet-500/10 text-xs font-semibold text-violet-200 hover:bg-violet-500/20 active:scale-95"
                >
                  {formatCOP(m)}
                </button>
              ))}
            </div>

            <div className="mt-2.5">
              <TecladoNumerico onTecla={teclear} />
            </div>
          </>
        )}

        <div className="mt-4 flex gap-2.5">
          <button
            type="button"
            onClick={onCerrar}
            className="h-14 flex-1 touch-manipulation rounded-xl border border-zinc-700 text-sm font-medium text-zinc-300 hover:bg-zinc-800"
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={agregar}
            disabled={monto <= 0}
            className="h-14 flex-[1.4] touch-manipulation rounded-xl bg-gradient-to-r from-violet-500 to-fuchsia-600 text-base font-semibold text-white active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
          >
            Agregar
          </button>
        </div>
      </div>
    </div>
  );
});

export default function PosPage() {
  const { businessName } = useDashboard();

  /**
   * "Vendido hoy" (el acumulado de caja del día) es una cifra del NEGOCIO: solo
   * la ve el dueño. El cajero empleado cobra igual, pero sin el total del día a
   * la vista. Fail-closed: oculta hasta confirmar el rol de administrador.
   * Es gateo de UI; el aislamiento de datos lo sigue imponiendo RLS.
   */
  const { esAdministrador } = useRolSesion();

  /**
   * Empresa (tenant) activa, resuelta UNA sola vez al montar la caja. Es la
   * llave del catálogo en RAM: con ella el escaneo y la búsqueda no vuelven a
   * tocar `auth` ni la red en toda la sesión de caja.
   */
  const [empresaId, setEmpresaId] = useState<string | null>(null);
  // Buscador por nombre: aquí solo vive `termino` (lo que realmente se
  // consulta, 150 ms después de la última tecla). El texto en crudo y su
  // debounce están dentro de <BuscadorNombre>, para que teclear no repinte la
  // caja. Los resultados se DERIVAN de `termino`, no viven en estado.
  const [termino, setTermino] = useState("");
  const buscadorRef = useRef<BuscadorNombreHandle>(null);
  // El buscador por nombre vive OCULTO tras el botón "Buscar por texto": un
  // input de texto siempre visible es un toque accidental de distancia de
  // levantar el teclado de Android en plena cola.
  const [busquedaTextoAbierta, setBusquedaTextoAbierta] = useState(false);
  // Confirmación al pulsar "Atrás" (triángulo de Android) sin modales abiertos.
  const [salirAbierto, setSalirAbierto] = useState(false);
  // Línea del carrito cuya cantidad se está fijando con el teclado táctil.
  const [qtyEditando, setQtyEditando] = useState<LineaCarrito | null>(null);
  const router = useRouter();
  const [carrito, setCarrito] = useState<LineaCarrito[]>([]);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [cobrando, setCobrando] = useState(false);
  // Modal de cobro en efectivo: abierto + monto recibido (solo dígitos).
  const [efectivoAbierto, setEfectivoAbierto] = useState(false);
  const [recibido, setRecibido] = useState("");
  // ── Pago fraccionado / mixto ─────────────────────────────────────────────
  // Modal de desglose: un importe por medio de caja, hasta completar el total
  // EXACTO del carrito. `recibidoMixto` es lo que entrega el cliente en billetes
  // cuando el tramo en efectivo existe (para calcular el vuelto); vacío = paga
  // justo esa porción.
  const [mixtoAbierto, setMixtoAbierto] = useState(false);
  const [montosMixto, setMontosMixto] = useState<Record<MetodoCaja, string>>(MONTOS_MIXTO_VACIO);
  const [recibidoMixto, setRecibidoMixto] = useState("");
  // Casilla del desglose que está editando el teclado táctil en pantalla.
  const [campoMixto, setCampoMixto] = useState<CampoMixto>("Efectivo");
  /**
   * Banner del cambio de la última venta en efectivo. NO se autodestruye: el
   * cajero cuenta el vuelto a su ritmo y lo tiene a la vista hasta que empieza
   * la siguiente venta (primer producto en el carrito) o lo cierra a mano. Antes
   * desaparecía solo a los 8 s y, si el cliente se demoraba, el monto exacto a
   * devolver se perdía de pantalla.
   */
  const [devuelto, setDevuelto] = useState<CambioPendiente | null>(null);
  // Pulso del cajón en vuelo (el intento por WebUSB es asíncrono).
  const [abriendoCajon, setAbriendoCajon] = useState(false);
  // Línea seleccionada del carrito (para la tecla Delete). Guarda su `id`.
  const [seleccionado, setSeleccionado] = useState<string | number | null>(null);
  // Modal "Artículo común": aquí solo su apertura. Nombre y precio son estado
  // interno de <ModalArticuloComun> (ver allí el porqué).
  const [comunAbierto, setComunAbierto] = useState(false);
  // Visor de cámara (escaneo desde móvil/tablet, sin lector físico).
  const [camaraAbierta, setCamaraAbierta] = useState(false);
  // ── Devolución desde el mostrador ────────────────────────────────────────
  // Búsqueda de UN ticket por su folio ("#00291") para poder pedir su
  // devolución sin pasar por el historial de Transacciones.
  // El folio tecleado vive dentro de <BuscadorFolio>; aquí solo si hay una
  // consulta en vuelo (y la ref para vaciarlo al abrir la factura).
  const [buscandoTicket, setBuscandoTicket] = useState(false);
  const folioRef = useRef<BuscadorFolioHandle>(null);
  // Ticket localizado: abre `VentaDetalleModal`. null = sin ticket a la vista.
  const [ticket, setTicket] = useState<TicketEncontrado | null>(null);
  // ── Carritos en espera (hold) ────────────────────────────────────────────
  // Cuentas aparcadas para atender a otro cliente sin perder la que se estaba
  // armando. Viven solo en el cliente (nada viaja a Supabase hasta cobrar).
  const [enEspera, setEnEspera] = useState<CarritoEnEspera[]>([]);
  // Modal de pausa: abierto + etiqueta con la que se identificará la cuenta.
  const [pausaAbierta, setPausaAbierta] = useState(false);
  const [etiquetaPausa, setEtiquetaPausa] = useState("");
  const etiquetaPausaRef = useRef<HTMLInputElement>(null);
  // Panel desplegable con la lista de cuentas aparcadas.
  const [esperaAbierta, setEsperaAbierta] = useState(false);
  const inputRef = useRef<BarcodeScannerHandle>(null);
  // Contador de ids para los artículos comunes. Negativo y decreciente para no
  // colisionar nunca con los ids reales de `productos` (siempre positivos).
  const comunIdRef = useRef(-1);
  // Ventas del día por método (leídas de `ventas`, no de `cortes_caja`):
  // alimentan la tarjeta "Vendido hoy". No dependen de que exista un corte hoy.
  const [ventasHoy, setVentasHoy] = useState<VentasHoyPorMetodo | null>(null);
  // Última venta cobrada: habilita reimprimir la tirilla tras vaciar el carrito.
  const [ultimaVenta, setUltimaVenta] = useState<ReceiptData | null>(null);
  // Aviso de impresión fallida (USB caído / puente sin responder). Vive aparte
  // del `feedback` porque NO debe autodesaparecer: el cajero tiene que ver que
  // esa venta se quedó sin tirilla y poder reintentarla.
  const [avisoImpresion, setAvisoImpresion] = useState<ImpresionFallida | null>(null);
  const [reintentandoImpresion, setReintentandoImpresion] = useState(false);

  // Identidad del recibo (NIT, dirección, logo, mensaje) del tenant, desde Supabase.
  // En un ref para que los handlers de impresión lean siempre el valor vigente sin
  // recomputar sus dependencias. `fetchTirilla` cae al caché local si no hay red.
  const tirillaRef = useRef<TirillaConfig>(DEFAULT_TIRILLA);

  // ── Cliente + fiado ──────────────────────────────────────────────────────
  // Directorio del CRM para asociar la venta a un cliente (necesario para fiar).
  const [clientes, setClientes] = useState<Cliente[]>([]);
  // Cliente seleccionado para esta venta (null = venta general, sin cliente).
  const [clienteSel, setClienteSel] = useState<Cliente | null>(null);
  // Modal de búsqueda/selección de cliente + su término de filtro.
  const [selectorAbierto, setSelectorAbierto] = useState(false);
  const [buscarCliente, setBuscarCliente] = useState("");
  // QWERTY propio del buscador de clientes: oculto al abrir (se elige tocando
  // la lista) y visible al tocar el campo, que tiene `inputMode="none"`.
  const [tecladoCliente, setTecladoCliente] = useState(false);
  const clienteInputRef = useRef<HTMLInputElement>(null);
  // true si el módulo de clientes/fiados aún no se ha migrado en Supabase.
  const [faltaFiado, setFaltaFiado] = useState(false);

  // ── Persistencia de la caja al navegar ───────────────────────────────────
  // `/dashboard/pos` es una ruta: salir a Inventario desmonta la página y el
  // carrito se perdía. Espejamos carrito + cuentas en espera + cliente en
  // `sessionStorage` (segmentado por empresa) y lo restauramos al volver, así
  // que consultar otra sección ya no cuesta rearmar la cuenta.
  // `hidratado` evita que el primer guardado (aún con el estado vacío del
  // montaje) pise lo que había espejado.
  const [hidratado, setHidratado] = useState(false);

  useEffect(() => {
    const guardado = loadEstadoCaja();
    if (guardado.carrito.length > 0) setCarrito(guardado.carrito);
    if (guardado.enEspera.length > 0) setEnEspera(guardado.enEspera);
    if (guardado.cliente) setClienteSel(guardado.cliente);
    setHidratado(true);
  }, []);

  // Espejado DIFERIDO: `programarGuardadoCaja` agrupa la ráfaga y hace el
  // `JSON.stringify` en un hueco libre del hilo (y lo fuerza al ocultar la
  // pestaña). Antes esto serializaba el carrito entero en cada unidad sumada.
  useEffect(() => {
    if (!hidratado) return;
    programarGuardadoCaja({ carrito, enEspera, cliente: clienteSel });
  }, [hidratado, carrito, enEspera, clienteSel]);

  // Modo Sin Internet: estado de red + cola local de ventas. Al terminar una
  // sincronización con éxito, refrescamos el corte del servidor (fuente de verdad).
  const { online, pendientes, totalPend, sincronizando, sincronizar, refresh } = useOffline(() => {
    // Solo el dueño ve el acumulado del día; para el empleado ni se consulta.
    if (esAdministrador) fetchVentasHoyPorMetodo().then(setVentasHoy);
  });

  /**
   * ¿Pintamos el botón de cámara junto al input? Es una capacidad del NAVEGADOR
   * (HTTPS + `getUserMedia`), que el servidor no puede conocer. `useSyncExternalStore`
   * la lee sin romper la hidratación: el servidor renderiza `false` (sin botón)
   * y el cliente lo recalcula al montar.
   */
  const camaraDisponible = useSyncExternalStore(SIN_SUSCRIPCION, soportaCamara, () => false);

  /**
   * Marca el <body> mientras la caja está abierta. La clase apaga transiciones
   * y `backdrop-filter` SOLO en esta vista (ver `.pos-caja` en globals.css):
   * es el repintado por frame lo que hace sentir lento el POS en una all-in-one
   * de gama baja, no el JavaScript.
   */
  useEffect(() => {
    document.body.classList.add("pos-caja");
    return () => document.body.classList.remove("pos-caja");
  }, []);

  // Autolimpia el feedback tras unos segundos para no dejar alertas pegadas.
  useEffect(() => {
    if (!feedback) return;
    const t = setTimeout(() => setFeedback(null), 3500);
    return () => clearTimeout(t);
  }, [feedback]);

  // El banner del cambio NO lleva temporizador a propósito (ver `devuelto`):
  // se cierra al iniciar la siguiente venta o con la ✕ del propio aviso.

  // Carga la identidad de la tirilla del tenant (una vez) para imprimirla en los
  // recibos. Best-effort: si falla, se imprime sin NIT/logo (degradación suave).
  useEffect(() => {
    let activo = true;
    void fetchTirilla().then((cfg) => {
      if (activo) tirillaRef.current = cfg;
    });
    return () => {
      activo = false;
    };
  }, []);

  /**
   * Arranque del catálogo: resuelve el tenant UNA vez y carga sus productos
   * vivos en RAM (desde Supabase con red, desde el espejo de Dexie sin ella).
   *
   * A partir de aquí el flujo crítico —escaneo, búsqueda y validación de
   * stock— es memoria pura. Esta es la ÚNICA llamada a `auth`/red del camino de
   * caja, y ocurre mientras el cajero todavía está abriendo la pantalla.
   */
  useEffect(() => {
    let activo = true;
    (async () => {
      const id = await getEmpresaIdActiva();
      if (!activo || !id) return;
      setEmpresaId(id);
      await cargarCatalogoEnRAM(id);
    })();
    return () => {
      activo = false;
    };
  }, []);

  /**
   * Ajuste "venta sin stock" de la empresa: caché local al instante y
   * confirmación contra `empresas` al montar y al volver a la pestaña (el
   * admin pudo cambiarlo desde otro equipo). Otras pestañas de este navegador
   * se enteran solas por el evento `storage`.
   */
  useEffect(() => {
    void sincronizarPermitirStockNegativo();
    const alVolver = () => {
      if (document.visibilityState === "visible") void sincronizarPermitirStockNegativo();
    };
    document.addEventListener("visibilitychange", alVolver);
    return () => document.removeEventListener("visibilitychange", alVolver);
  }, []);

  /**
   * Versión del índice en RAM. El cobro descuenta stock en memoria de forma
   * síncrona; suscribirse aquí hace que el grid y los resultados de búsqueda
   * reflejen ese descuento sin releer nada de disco.
   */
  const versionCatalogo = useSyncExternalStore(
    suscribirCatalogoRAM,
    versionCatalogoRAM,
    () => 0,
  );

  /**
   * Buscador por nombre: 100 % en RAM, con 150 ms de debounce y tope de 15
   * resultados en pantalla. Ni una lectura a disco ni a red por pulsación.
   */
  /**
   * Grid táctil de "frecuentes": se DERIVA del índice en RAM en vez de vivir en
   * su propio estado. Así el descuento de stock de un cobro ya se refleja aquí
   * (el `versionCatalogo` cambia) sin un `setState` extra ni recorrer el carrito.
   */
  const frecuentes = useMemo(() => {
    // `versionCatalogo` no se usa en el cuerpo: es SOLO el disparador de la
    // invalidación (el índice en RAM es un almacén externo, no estado de React).
    void versionCatalogo;
    return primerosRAM(empresaId, 12) as Producto[];
  }, [empresaId, versionCatalogo]);

  /**
   * Resultados del buscador: se derivan del índice en RAM. Con menos de 2
   * caracteres no se busca (medio catálogo coincidiría y montar esas filas es
   * justo lo caro en un equipo lento).
   */
  const resultados = useMemo(() => {
    void versionCatalogo; // disparador de invalidación (ver `frecuentes`)
    if (termino.length < 2) return [];
    return buscarTextoRAM(empresaId, termino, MAX_RESULTADOS) as Producto[];
  }, [termino, empresaId, versionCatalogo]);

  /**
   * Vacía el buscador por nombre. El texto ya no es estado de esta página, así
   * que se lo pedimos al componente (que además cancela su debounce en vuelo).
   */
  const limpiarBusqueda = useCallback(() => {
    buscadorRef.current?.limpiar();
  }, []);

  /** Esconde el buscador por texto (y descarta su término) y vuelve al escáner. */
  const cerrarBusquedaTexto = useCallback(() => {
    setBusquedaTextoAbierta(false);
    setTermino("");
    soltarFoco();
    inputRef.current?.focus();
  }, []);

  // Carga las ventas del día para la tarjeta "Vendido hoy". Solo si quien cobra
  // es el dueño: al empleado no se le pinta la tarjeta, así que tampoco se
  // consulta (se re-ejecuta cuando `useRolSesion` confirma el rol).
  useEffect(() => {
    if (!esAdministrador) return;
    let activo = true;
    (async () => {
      const ventas = await fetchVentasHoyPorMetodo();
      if (activo) setVentasHoy(ventas);
    })();
    return () => {
      activo = false;
    };
  }, [esAdministrador]);

  // Directorio de clientes para poder fiar. Con red viene de Supabase; si la
  // migración de clientes/fiados no está aplicada, marcamos `faltaFiado` para
  // guiar al usuario en el selector en vez de romper el POS.
  useEffect(() => {
    let activo = true;
    (async () => {
      const { clientes, faltaMigracion } = await fetchClientes();
      if (!activo) return;
      setClientes(clientes);
      setFaltaFiado(faltaMigracion);
    })();
    return () => {
      activo = false;
    };
  }, []);

  const total = useMemo(() => carrito.reduce((s, l) => s + l.precio * l.qty, 0), [carrito]);
  const unidades = useMemo(() => carrito.reduce((s, l) => s + l.qty, 0), [carrito]);

  // Monto tecleado (solo dígitos) y cambio en tiempo real.
  const montoRecibido = useMemo(() => Number(recibido.replace(/\D/g, "")) || 0, [recibido]);
  const cambio = montoRecibido - total;
  const puedeCobrarEfectivo = carrito.length > 0 && total > 0 && montoRecibido >= total;

  // ── Desglose del pago fraccionado ────────────────────────────────────────
  // `normalizarPagos` descarta los medios en cero y deja el orden del catálogo,
  // así que esto es EXACTAMENTE el arreglo que se persistirá en `ventas.pagos`.
  const pagosMixto = useMemo(
    () =>
      normalizarPagos(
        METODOS_CAJA.map((m) => ({
          metodo: m,
          monto: Number(montosMixto[m].replace(/\D/g, "")) || 0,
        })),
      ),
    [montosMixto],
  );
  const asignadoMixto = useMemo(() => sumaPagos(pagosMixto), [pagosMixto]);
  /** Lo que falta por repartir (negativo = se asignó de más). */
  const restanteMixto = total - asignadoMixto;
  /** Tramo en billetes del desglose (0 si el cobro no lleva efectivo). */
  const efectivoMixto = useMemo(
    () => pagosMixto.find((p) => p.metodo === "Efectivo")?.monto ?? 0,
    [pagosMixto],
  );
  /**
   * Billetes que entrega el cliente para cubrir su tramo en efectivo. Si no se
   * teclea nada se asume que paga esa porción justa (el caso habitual), así que
   * el campo es opcional y no estorba cuando no hay vuelto.
   */
  const recibidoEfectivoMixto = useMemo(() => {
    const tecleado = Number(recibidoMixto.replace(/\D/g, "")) || 0;
    return recibidoMixto.trim() === "" ? efectivoMixto : tecleado;
  }, [recibidoMixto, efectivoMixto]);
  const cambioMixto = recibidoEfectivoMixto - efectivoMixto;
  // Se cobra solo con el desglose CUADRADO al peso y sin billetes de menos: la
  // RPC vuelve a exigir la suma exacta, así que un redondeo aquí sería un
  // rechazo del servidor con la venta ya encolada.
  const puedeCobrarMixto =
    carrito.length > 0 &&
    total > 0 &&
    restanteMixto === 0 &&
    pagosMixto.length > 0 &&
    cambioMixto >= 0;

  // Clientes que casan con la búsqueda del selector (nombre / teléfono).
  const clientesFiltrados = useMemo(() => {
    const q = buscarCliente.trim().toLowerCase();
    if (!q) return clientes;
    return clientes.filter(
      (c) => c.nombre.toLowerCase().includes(q) || (c.telefono ?? "").toLowerCase().includes(q),
    );
  }, [clientes, buscarCliente]);

  // ── Carrito ────────────────────────────────────────────────────────────────

  /**
   * Agrega UNA unidad del producto al carrito (escaneo o toque en el grid).
   * Para cantidades grandes no se repite el gesto: se teclea el total en el
   * teclado de cantidad de la línea del carrito (ver `fijarQty`).
   *
   * UX proactiva de stock: nunca se pasa del disponible; si ya no cabe ni una
   * unidad más, lo dice en rojo y deja el carrito como estaba.
   */
  const agregar = useCallback((p: Producto) => {
    // "Venta sin stock" activa en la empresa: no hay tope (el servidor también
    // lo omite y deja el stock en negativo). Se lee al momento del gesto.
    const sinTope = permiteStockNegativo();
    if (!sinTope && p.stock_actual <= 0) {
      setFeedback({ tone: "error", msg: `Sin stock: "${p.nombre}" no tiene existencias.` });
      return;
    }
    // Empieza una venta nueva → el vuelto de la anterior ya se entregó.
    setDevuelto(null);
    setCarrito((prev) => {
      const existente = prev.find((l) => l.id === p.id);
      // Hueco que queda hasta el stock disponible (los artículos comunes
      // llegan con stock Infinity, así que para ellos nunca acota).
      if (!sinTope && p.stock_actual - (existente?.qty ?? 0) <= 0) {
        setFeedback({
          tone: "error",
          msg: `Solo hay ${p.stock_actual} unidad(es) de "${p.nombre}".`,
        });
        return prev;
      }
      return existente
        ? prev.map((l) => (l.id === p.id ? { ...l, qty: l.qty + 1 } : l))
        : [...prev, { ...p, qty: 1 }];
    });
  }, []);

  const cambiarQty = useCallback((id: string | number, delta: number) => {
    const sinTope = permiteStockNegativo();
    setCarrito((prev) =>
      prev
        .map((l) => {
          if (l.id !== id) return l;
          const nueva = l.qty + delta;
          if (!sinTope && nueva > l.stock_actual) {
            setFeedback({ tone: "error", msg: `Solo hay ${l.stock_actual} unidad(es) de "${l.nombre}".` });
            return l;
          }
          return { ...l, qty: nueva };
        })
        .filter((l) => l.qty > 0),
    );
  }, []);

  const quitar = useCallback((id: string | number) => {
    setCarrito((prev) => prev.filter((l) => l.id !== id));
    setSeleccionado((sel) => (sel === id ? null : sel));
  }, []);

  /**
   * Fija la cantidad EXACTA de una línea (teclado táctil del carrito): se teclea
   * "12" en vez de pulsar + doce veces. Se acota al stock disponible y 0 quita
   * la línea, que es lo que el cajero espera al borrar el número.
   */
  const fijarQty = useCallback(
    (id: string | number, qty: number) => {
      const n = Math.max(0, Math.trunc(qty) || 0);
      if (n === 0) {
        quitar(id);
        return;
      }
      const sinTope = permiteStockNegativo();
      setCarrito((prev) =>
        prev.map((l) => {
          if (l.id !== id) return l;
          if (!sinTope && n > l.stock_actual) {
            setFeedback({
              tone: "error",
              msg: `Solo hay ${l.stock_actual} unidad(es) de "${l.nombre}".`,
            });
            return { ...l, qty: l.stock_actual };
          }
          return { ...l, qty: n };
        }),
      );
    },
    [quitar],
  );

  // Teclado de cantidad: abre <ModalCantidad> para la línea tocada.
  const abrirCantidad = useCallback((linea: LineaCarrito) => {
    setQtyEditando(linea);
  }, []);
  const cerrarCantidad = useCallback(() => {
    setQtyEditando(null);
  }, []);
  const confirmarCantidad = useCallback(
    (id: string | number, qty: number) => {
      fijarQty(id, qty);
      setQtyEditando(null);
    },
    [fijarQty],
  );

  /** Alterna la línea seleccionada (para la tecla Supr). Identidad estable. */
  /**
   * Agrega desde el buscador y deja la caja lista para lo siguiente: limpia el
   * término (la lista de 15 filas desaparece del DOM) y devuelve el foco al
   * escáner, que es donde cae el próximo producto.
   */
  const agregarDesdeBusqueda = useCallback(
    (p: Producto) => {
      agregar(p);
      limpiarBusqueda();
      // El buscador de texto se vuelve a esconder: la caja regresa al modo
      // "solo escáner", sin inputs de texto a la vista.
      setBusquedaTextoAbierta(false);
      soltarFoco();
      inputRef.current?.focus();
    },
    [agregar, limpiarBusqueda],
  );

  const seleccionar = useCallback((id: string | number) => {
    setSeleccionado((sel) => (sel === id ? null : id));
  }, []);

  // Handlers del escáner con identidad estable: si se recrearan en cada render,
  // <BarcodeScanner> rehría su `buscar` y su handle imperativo en cada tecla.
  const onCodigoNoEncontrado = useCallback((codigo: string) => {
    setFeedback({ tone: "error", msg: `Código ${codigo} no encontrado.` });
  }, []);
  const onErrorEscaner = useCallback((msg: string) => {
    setFeedback({ tone: "error", msg });
  }, []);

  // ── Carritos en espera (hold) ────────────────────────────────────────────
  //
  // Flujo de mostrador: hay una cuenta a medias y llega alguien con prisa (o el
  // cliente se va a buscar otro producto). En vez de borrar el carrito, se
  // aparca con una etiqueta, se atiende al otro cliente y luego se recupera
  // intacto. Todo vive en el cliente: NADA viaja a Supabase hasta que se cobra,
  // así que una cuenta en espera no toca inventario ni caja.

  /** Abre el modal para etiquetar la cuenta que se va a aparcar. */
  const abrirPausa = useCallback(() => {
    if (carrito.length === 0) {
      setFeedback({ tone: "error", msg: "No hay ninguna cuenta que poner en espera." });
      return;
    }
    if (enEspera.length >= MAX_EN_ESPERA) {
      setFeedback({
        tone: "error",
        msg: `Ya hay ${MAX_EN_ESPERA} cuentas en espera. Cobra o descarta alguna antes de pausar otra.`,
      });
      return;
    }
    setEtiquetaPausa(etiquetaPorDefecto(enEspera));
    setPausaAbierta(true);
  }, [carrito.length, enEspera]);

  const cerrarPausa = useCallback(() => {
    setPausaAbierta(false);
    inputRef.current?.focus();
  }, []);

  // Sin autofoco en la etiqueta a propósito: ya trae un nombre por defecto
  // ("Cuenta 2"…) y enfocarla levantaría el teclado de Android en cada pausa.
  // Si el cajero quiere renombrarla, toca el campo (y ahí sí se preselecciona).

  /**
   * Aparca el carrito actual y deja la caja lista para el siguiente cliente.
   * Devuelve el ticket creado para que `recuperarEspera` pueda intercambiar
   * cuentas en una sola actualización de estado.
   */
  const pausarCarrito = useCallback(
    (lineas: LineaCarrito[], cliente: Cliente | null, etiqueta: string): CarritoEnEspera => ({
      // `crypto.randomUUID` está disponible en todo navegador con el POS (HTTPS);
      // el sufijo aleatorio del respaldo evita colisiones al pausar en ráfaga.
      id:
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `espera-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      etiqueta: etiqueta.trim() || "Cuenta en espera",
      pausadoEn: new Date().toISOString(),
      lineas,
      cliente,
    }),
    [],
  );

  /** Confirma la pausa: el carrito pasa a la lista y la caja queda limpia. */
  const confirmarPausa = useCallback(() => {
    if (carrito.length === 0) return;
    const ticket = pausarCarrito(carrito, clienteSel, etiquetaPausa);
    setEnEspera((prev) => [...prev, ticket]);
    setCarrito([]);
    setClienteSel(null);
    setSeleccionado(null);
    setDevuelto(null);
    setPausaAbierta(false);
    setFeedback({
      tone: "ok",
      msg: `"${ticket.etiqueta}" quedó en espera (${formatCOP(
        ticket.lineas.reduce((s, l) => s + l.precio * l.qty, 0),
      )}). Recupérala cuando quieras.`,
    });
    inputRef.current?.focus();
  }, [carrito, clienteSel, etiquetaPausa, pausarCarrito]);

  /**
   * Retoma una cuenta aparcada. Si en la caja hay otra cuenta a medias, se
   * APARCA automáticamente en el mismo gesto (intercambio) en vez de perderla:
   * es justo el caso de uso —atender a alguien urgente y volver— y descartar el
   * carrito activo en silencio sería la peor forma de resolverlo.
   */
  const recuperarEspera = useCallback(
    (id: string) => {
      const ticket = enEspera.find((t) => t.id === id);
      if (!ticket) return;

      const hayCuentaActiva = carrito.length > 0;
      const reemplazo = hayCuentaActiva
        ? pausarCarrito(carrito, clienteSel, etiquetaPorDefecto(enEspera))
        : null;

      setEnEspera((prev) => {
        const sinTicket = prev.filter((t) => t.id !== id);
        return reemplazo ? [...sinTicket, reemplazo] : sinTicket;
      });
      setCarrito(ticket.lineas);
      setClienteSel(ticket.cliente);
      setSeleccionado(null);
      setDevuelto(null);
      setEsperaAbierta(false);
      setFeedback({
        tone: "ok",
        msg: reemplazo
          ? `Recuperada "${ticket.etiqueta}". La cuenta que tenías abierta quedó en espera como "${reemplazo.etiqueta}".`
          : `Recuperada "${ticket.etiqueta}".`,
      });
      inputRef.current?.focus();
    },
    [enEspera, carrito, clienteSel, pausarCarrito],
  );

  /** Descarta una cuenta aparcada (nunca se cobró: no hay nada que revertir). */
  const descartarEspera = useCallback((id: string) => {
    setEnEspera((prev) => {
      const ticket = prev.find((t) => t.id === id);
      if (ticket) {
        setFeedback({ tone: "ok", msg: `"${ticket.etiqueta}" se descartó.` });
      }
      return prev.filter((t) => t.id !== id);
    });
  }, []);

  // ── Artículo común (ítem temporal sin inventario) ────────────────────────────

  /**
   * Abre el modal para capturar nombre y precio de un artículo que no está en el
   * inventario (p. ej. una venta suelta). Se dispara con el botón o con Ctrl+P.
   */
  const agregarArticuloComun = useCallback(() => {
    // Los campos no hace falta limpiarlos: el modal se monta de cero al abrir.
    setComunAbierto(true);
  }, []);

  // Cierra el modal y devuelve el foco al input principal (flujo de caja rápido).
  const cerrarComun = useCallback(() => {
    setComunAbierto(false);
    inputRef.current?.focus();
  }, []);

  /**
   * Valida el formulario y crea la línea temporal en el carrito. Usa un id
   * negativo único (`comunIdRef`) para no chocar con productos reales; al cobrar,
   * estas líneas se saltan el descuento de stock (ver `cobrar`).
   *
   * El nombre llega ya resuelto desde el modal (con el valor por defecto si el
   * cajero lo dejó vacío); aquí solo queda exigir un importe real.
   */
  const confirmarComun = useCallback((nombre: string, precioTexto: string) => {
    const precio = Math.round(Number(precioTexto.replace(/[^\d]/g, "")));
    if (!Number.isFinite(precio) || precio <= 0) {
      setFeedback({ tone: "error", msg: "El precio debe ser mayor que cero." });
      return;
    }
    const id = comunIdRef.current--;
    // Igual que en `agregar`: una línea nueva estrena venta y cierra el banner.
    setDevuelto(null);
    setCarrito((prev) => [
      ...prev,
      {
        id,
        nombre,
        precio,
        codigo_barras: null,
        stock_actual: Number.POSITIVE_INFINITY, // sin límite: no toca inventario.
        qty: 1,
        esComun: true,
      },
    ]);
    setComunAbierto(false);
    setFeedback({ tone: "ok", msg: `Artículo común agregado: "${nombre}".` });
    inputRef.current?.focus();
  }, []);

  // ── Selección + borrado por teclado ──────────────────────────────────────────

  /** Elimina la línea seleccionada del carrito (tecla Delete). */
  const borrarSeleccionado = useCallback(() => {
    if (seleccionado == null) {
      setFeedback({ tone: "error", msg: "Selecciona una línea del carrito para borrarla." });
      return;
    }
    quitar(seleccionado);
  }, [seleccionado, quitar]);

  // ── Atajos de teclado (interfaz híbrida táctil + teclado) ────────────────────

  // Ctrl+P → abrir "Artículo común". `enableOnFormTags` permite dispararlo aunque
  // el cursor esté en el input del escáner; `preventDefault` bloquea el diálogo
  // de impresión del navegador.
  useHotkeys(
    "ctrl+p",
    (e) => {
      e.preventDefault();
      agregarArticuloComun();
    },
    { enableOnFormTags: true, preventDefault: true },
    [agregarArticuloComun],
  );

  // Delete → borrar la línea seleccionada. Por defecto react-hotkeys-hook NO se
  // dispara mientras se escribe en un input, así que no interfiere con el escáner.
  useHotkeys("delete", () => borrarSeleccionado(), [borrarSeleccionado]);

  // Ctrl+E → poner la cuenta en espera sin soltar el teclado. Igual que Ctrl+P,
  // se habilita dentro del input del escáner (ahí vive el foco en caja).
  useHotkeys(
    "ctrl+e",
    (e) => {
      e.preventDefault();
      abrirPausa();
    },
    { enableOnFormTags: true, preventDefault: true },
    [abrirPausa],
  );

  // El escaneo por `codigo_barras` lo maneja ahora <BarcodeScanner>, que emite el
  // producto hallado por `onScan` y lo pasamos a `agregar` mapeando sus columnas.

  // ── Escaneo por cámara ───────────────────────────────────────────────────────

  /**
   * Código leído por la cámara. Cerramos el visor (ya sonó el beep dentro) y
   * se lo entregamos al <BarcodeScanner>, que lo pinta en el input y corre la
   * MISMA búsqueda que el lector físico: `findByBarcode` → `onScan` → `agregar`.
   * Ni la consulta ni el filtrado por empresa cambian; esto solo es otra forma
   * de teclear el código.
   */
  const onCodigoCamara = useCallback((codigo: string) => {
    setCamaraAbierta(false);
    inputRef.current?.escanear(codigo);
  }, []);

  // ── Impresión ────────────────────────────────────────────────────────────────

  /**
   * Envía la tirilla por el canal configurado (navegador, USB directo o puente).
   *
   * En USB/puente `printReceipt` NO cae a `window.print()`: devuelve el fallo y
   * aquí lo convertimos en un aviso persistente con reintento. Antes, ese
   * repliegue abría el PDF genérico del navegador en las All-in-One y la venta
   * se quedaba sin tirilla y sin cajón sin que nadie se enterara.
   */
  const imprimirTirilla = useCallback(
    async (recibo: ReceiptData, printer: PrinterSettings, drawerPin: 0 | 1 | null) => {
      const resultado = await printReceipt(
        recibo,
        { ...printer, ...tirillaRef.current },
        { drawerPin },
      );
      if (resultado.ok) {
        setAvisoImpresion(null);
        return true;
      }
      setAvisoImpresion({
        msg: resultado.message,
        recibo,
        drawerPin,
        reintentable: resultado.recoverable,
      });
      return false;
    },
    [],
  );

  /** Reintenta el ÚLTIMO trabajo fallido, tal cual (mismo recibo y mismo pin). */
  const reintentarImpresion = useCallback(async () => {
    const pendiente = avisoImpresion;
    if (!pendiente) return;
    setReintentandoImpresion(true);
    try {
      const { printer } = loadDeviceSettings();
      const ok = await imprimirTirilla(pendiente.recibo, printer, pendiente.drawerPin);
      if (ok) setFeedback({ tone: "ok", msg: "Tirilla impresa." });
    } finally {
      setReintentandoImpresion(false);
      inputRef.current?.focus();
    }
  }, [avisoImpresion, imprimirTirilla]);

  // ── Cobro (transacción de venta) ─────────────────────────────────────────────

  /**
   * Procesa la venta con el método de pago elegido. LOCAL-FIRST y SÍNCRONO:
   * la función NO devuelve promesa y no espera a nada antes de liberar la caja.
   *
   * 1) CAMINO CRÍTICO (memoria pura, milisegundos): valida stock, arma la
   *    tirilla, descuenta el stock en el índice en RAM, vacía el carrito y
   *    devuelve el foco al escáner. Sin `await`, sin disco, sin red.
   * 2) SEGUNDO PLANO: la venta entra en la cola local (IndexedDB) con su
   *    `clientUuid` de idempotencia —de donde ya no se pierde—, se manda el
   *    trabajo a la impresora y, si hay red, se drena la cola contra la RPC
   *    idempotente `registrar_venta_offline`. Sin red no se hace nada especial:
   *    el evento `online` y el latido de `useOffline` reintentan solos.
   *
   * El cobro en el servidor (descuento + venta + corte) sigue siendo una única
   * transacción atómica, y el `clientUuid` evita duplicados en los reintentos.
   * El mensaje verde definitivo solo aparece cuando el servidor lo confirma.
   */
  const cobrar = useCallback(
    (metodo: MetodoPago, efectivo?: PagoEfectivo, pagos?: PagoDesglose[]) => {
      if (carrito.length === 0) {
        setFeedback({ tone: "error", msg: "El carrito está vacío." });
        return;
      }
      // Un cobro fraccionado SIN desglose no se puede registrar: la RPC no
      // sabría a qué bucket de caja mandar el importe. No debería ocurrir (el
      // modal valida antes), pero fallar aquí es mejor que subir una venta
      // que acabaría descuadrando el arqueo.
      const esMixto = metodo === METODO_MIXTO;
      if (esMixto && (!pagos || pagos.length === 0)) {
        setFeedback({ tone: "error", msg: "Falta el desglose del pago fraccionado." });
        return;
      }
      // Fiar exige un cliente al que cargar la deuda. Si no hay, abrimos el
      // selector en vez de cobrar (el total se registraría "en el aire").
      if (metodo === "Fiado" && !clienteSel) {
        setFeedback({ tone: "error", msg: "Selecciona un cliente para registrar el fiado." });
        setTecladoCliente(false);
        setSelectorAbierto(true);
        return;
      }
      // Validación de stock en cliente: feedback inmediato. El servidor la
      // revalida al sincronizar (fuente de verdad). Los artículos comunes no
      // tienen inventario, así que se excluyen del control de stock.
      // Con "venta sin stock" activa no se bloquea: el servidor descuenta igual
      // y deja el negativo real.
      const sinStock = permiteStockNegativo()
        ? undefined
        : carrito
            .filter((l) => !l.esComun)
            .find((l) => l.stock_actual <= 0 || l.qty > l.stock_actual);
      if (sinStock) {
        setFeedback({
          tone: "error",
          msg: `Stock insuficiente para "${sinStock.nombre}" (disponibles: ${sinStock.stock_actual}).`,
        });
        return;
      }

      setCobrando(true);

      // ── CAMINO CRÍTICO ────────────────────────────────────────────────────
      // Desde aquí hasta `setCarrito([])` NO hay un solo `await`, ni una
      // petición, ni una escritura a disco: es aritmética y `setState`. La caja
      // queda libre para el siguiente cliente en un puñado de milisegundos,
      // aunque la impresora no responda, el disco esté saturado o no haya red.
      const esFiado = metodo === "Fiado";
      // `esComun` viaja en cada línea para que la RPC sepa cuáles saltan el
      // descuento de inventario (mismo shape que ya usaba registrar_venta).
      const items = carrito.map((l) => ({
        id: l.id,
        nombre: l.nombre,
        qty: l.qty,
        precio: l.precio,
        esComun: l.esComun ?? false,
      }));

      // En la tirilla dejamos claro que fue a crédito y a nombre de quién.
      const nombreFiado = esFiado ? clienteSel?.nombre ?? null : null;
      const recibo: ReceiptData = {
        businessName,
        fecha: new Date().toLocaleString("es-CO", { dateStyle: "short", timeStyle: "short" }),
        items: carrito.map((l) => ({ nombre: l.nombre, qty: l.qty, precio: l.precio })),
        total,
        // `pagos` es un desglose libre de líneas: con cobro fraccionado se
        // imprime UNA LÍNEA POR MEDIO con su importe real (que es justo lo que
        // el cliente necesita ver en la factura), y las dos extra siguen
        // sirviendo para recibido/cambio sin tocar el formato de la tirilla.
        pagos: [
          ...(pagos && pagos.length > 0
            ? pagos.map((p) => ({ metodo: p.metodo, monto: p.monto }))
            : [{ metodo: nombreFiado ? `Fiado · ${nombreFiado}` : metodo, monto: total }]),
          ...(efectivo
            ? [
                { metodo: "Recibido", monto: efectivo.recibido },
                { metodo: "Cambio", monto: efectivo.devuelto },
              ]
            : []),
        ],
      };

      const detallePagos = (pagos ?? [])
        .map((p) => `${p.metodo} ${formatCOP(p.monto)}`)
        .join(" + ");
      const okMsg = esFiado
        ? `Fiado a ${nombreFiado}: ${formatCOP(total)} cargado a su cuenta.`
        : esMixto
          ? `Venta cobrada en ${formatCOP(total)} fraccionado: ${detallePagos}.${
              efectivo && efectivo.devuelto > 0
                ? ` Devuelto ${formatCOP(efectivo.devuelto)}.`
                : ""
            }`
          : efectivo
            ? `Venta cobrada con Efectivo: ${formatCOP(total)} · Devuelto ${formatCOP(efectivo.devuelto)}.`
            : `Venta cobrada con ${metodo}: ${formatCOP(total)}.`;

      // Stock al día en RAM (lo lee el siguiente escaneo y lo pinta el grid). El
      // espejo de Dexie se actualiza en la misma llamada, pero ya sin bloquear:
      // `descontarStockLocal` ajusta la memoria ANTES de su primer `await`.
      void descontarStockLocal(items, empresaId);

      setUltimaVenta(recibo);
      setCarrito([]);
      // Soltamos el cliente tras fiar para no cargarle sin querer la próxima venta.
      if (esFiado) setClienteSel(null);
      // La venta está cobrada para el cajero; lo que falta (disco, impresora,
      // servidor) ocurre detrás. El mensaje NO afirma todavía que se subió.
      setFeedback({ tone: "ok", msg: `${okMsg} Guardando…` });
      setCobrando(false);
      // Venta cerrada: fuera cualquier foco que mantuviera el teclado de
      // Android abierto; el escáner (inputMode="none") lo recupera sin él.
      soltarFoco();
      inputRef.current?.focus();

      // ── SEGUNDO PLANO ─────────────────────────────────────────────────────
      // 1) Durabilidad: la venta entra en la cola local (IndexedDB) con su
      //    `clientUuid` de idempotencia. 2) La impresora recibe su trabajo.
      //    3) Si hay red, se drena la cola; si no, el latido de `useOffline` y
      //    el evento `online` la reintentan solos. Nada de esto bloquea la caja.
      void (async () => {
        try {
          await enqueueVenta({
            metodo,
            total,
            items,
            // Sello de tenant: esta venta solo la puede subir esta empresa.
            empresaId,
            clienteId: esFiado ? clienteSel?.id ?? null : null,
            clienteNombre: esFiado ? clienteSel?.nombre ?? null : null,
            // Con desglose, la cola lo envía por `registrar_venta_mixta`, que lo
            // guarda en `ventas.pagos` y reparte cada monto en su bucket del corte.
            pagos: pagos ?? null,
          });
        } catch (e) {
          // Sin IndexedDB la venta NO se puede encolar: hay que decirlo fuerte,
          // porque no se va a subir sola. El carrito ya se vació, así que el
          // mensaje lleva el total para poder rehacerla.
          console.error("[POS] No se pudo encolar la venta:", e);
          setFeedback({
            tone: "error",
            msg: `La venta de ${formatCOP(total)} NO se pudo guardar en este equipo (${
              e instanceof Error ? e.message : "almacenamiento local no disponible"
            }). Vuelve a cobrarla.`,
          });
          return;
        }

        const devices = loadDeviceSettings();
        // El cajón se abre con el mismo trabajo de impresión de la tirilla: el
        // pulso ESC/POS viaja en su cabecera. Si no hay impresión automática, lo
        // emitimos por separado para que el cajero no se quede sin cajón.
        const drawerPin = pinCajonPara(metodo, devices.drawer, pagos);
        if (devices.printer.enabled && devices.printer.autoPrint) {
          // Un fallo del canal directo cae en `avisoImpresion`, no en el diálogo
          // del navegador.
          void imprimirTirilla(recibo, devices.printer, drawerPin);
        } else if (drawerPin != null) {
          void openCashDrawer(drawerPin, devices.printer);
        }

        if (!online) {
          await refresh();
          setFeedback({
            tone: "ok",
            msg: esFiado
              ? `Fiado a ${nombreFiado} guardado SIN conexión (${formatCOP(total)}). Se cargará a su cuenta al volver la red.`
              : `Venta guardada SIN conexión (${formatCOP(total)}). Se sincronizará al volver la red.`,
          });
          return;
        }

        const r = await sincronizar();
        // ÉXITO REAL, y solo entonces el mensaje verde definitivo: estando EN
        // LÍNEA la venta se subió de verdad si —y solo si— la sincronización
        // confirmó progreso (`enviadas > 0`), vació la cola (`restantes === 0`) y
        // no hubo rechazos (`conError === 0`). Cualquier otro desenlace en línea
        // significa que la persistencia final NO se completó (RPC interceptada,
        // gate de sesión que salió temprano, corte de red o rechazo del
        // servidor): en ese caso mostramos ERROR VISIBLE con el motivo real, en
        // vez de un mensaje tranquilizador que haga creer que se guardó.
        const subidaConfirmada = !!r && r.conError === 0 && r.enviadas > 0 && r.restantes === 0;
        if (subidaConfirmada) {
          setFeedback({ tone: "ok", msg: okMsg });
          // Refrescamos el saldo del cliente en el selector tras cargar el fiado,
          // para que un segundo fiado al mismo cliente muestre su deuda al día.
          if (esFiado) {
            void fetchClientes().then(({ clientes }) => {
              if (clientes.length > 0) setClientes(clientes);
            });
          }
        } else {
          setFeedback({
            tone: "error",
            msg:
              r?.mensaje ??
              `La venta quedó guardada localmente pero NO se subió al servidor (${formatCOP(total)}). Revisa tu conexión y tu sesión, y pulsa Sincronizar.`,
          });
        }
      })();
    },
    [
      carrito,
      total,
      businessName,
      empresaId,
      online,
      sincronizar,
      refresh,
      clienteSel,
      imprimirTirilla,
    ],
  );

  // Disparadores del dock de cobro: envuelven `cobrar` para que el dock reciba
  // handlers sin argumentos y no tenga que conocer el tipo del método.
  const cobrarMetodo = useCallback(
    (m: MetodoCaja) => {
      cobrar(m);
    },
    [cobrar],
  );
  const cobrarFiado = useCallback(() => {
    cobrar("Fiado");
  }, [cobrar]);

  // ── Cobro en efectivo (modal con cálculo de cambio) ──────────────────────────

  /** El botón verde ya no cobra: abre el modal para capturar el monto recibido. */
  const abrirEfectivo = useCallback(() => {
    if (carrito.length === 0) {
      setFeedback({ tone: "error", msg: "El carrito está vacío." });
      return;
    }
    setRecibido("");
    setEfectivoAbierto(true);
  }, [carrito.length]);

  const cerrarEfectivo = useCallback(() => {
    setEfectivoAbierto(false);
    setRecibido("");
    inputRef.current?.focus();
  }, []);

  /** Teclado numérico táctil: dígitos, "00", borrar y limpiar. */
  const teclearMonto = useCallback((tecla: string) => {
    setRecibido((prev) => aplicarTecla(prev, tecla));
  }, []);

  /**
   * Confirma el cobro: cierra el modal, deja el banner del devuelto visible y
   * delega en `cobrar` (misma ruta de siempre: cola local → cajón → tirilla).
   */
  const confirmarEfectivo = useCallback(() => {
    if (cobrando || !puedeCobrarEfectivo) return;
    const pago: PagoEfectivo = { recibido: montoRecibido, devuelto: montoRecibido - total };
    setEfectivoAbierto(false);
    setRecibido("");
    // El banner queda anclado con el detalle del pago hasta la siguiente venta.
    setDevuelto({ ...pago, total });
    cobrar("Efectivo", pago);
  }, [cobrando, puedeCobrarEfectivo, montoRecibido, total, cobrar]);

  // El monto recibido ya no es un input: con teclado USB se sigue tecleando
  // (dígitos, Retroceso, Enter cobra, Escape cierra) sin enfocar nada.
  useTecladoFisico(efectivoAbierto, teclearMonto, confirmarEfectivo, cerrarEfectivo);

  // ── Cobro fraccionado / mixto (desglose por medio de pago) ──────────────────

  /** Abre el desglose con las casillas limpias y todo el total por repartir. */
  const abrirMixto = useCallback(() => {
    if (carrito.length === 0) {
      setFeedback({ tone: "error", msg: "El carrito está vacío." });
      return;
    }
    setMontosMixto(MONTOS_MIXTO_VACIO);
    setRecibidoMixto("");
    setCampoMixto("Efectivo");
    setMixtoAbierto(true);
  }, [carrito.length]);

  const cerrarMixto = useCallback(() => {
    setMixtoAbierto(false);
    setMontosMixto(MONTOS_MIXTO_VACIO);
    setRecibidoMixto("");
    inputRef.current?.focus();
  }, []);

  /**
   * Casilla que recibe las teclas del teclado táctil del desglose. Si era la de
   * "billetes recibidos" y el tramo en efectivo desapareció (ya no se pinta),
   * las teclas vuelven a la casilla de Efectivo.
   */
  const campoActivoMixto: CampoMixto =
    campoMixto === "recibido" && efectivoMixto === 0 ? "Efectivo" : campoMixto;

  /** Teclado táctil (y físico) del desglose: escribe en la casilla activa. */
  const teclearMixto = useCallback(
    (tecla: string) => {
      if (campoActivoMixto === "recibido") {
        setRecibidoMixto((prev) => aplicarTecla(prev, tecla));
        return;
      }
      setMontosMixto((prev) => ({
        ...prev,
        [campoActivoMixto]: aplicarTecla(prev[campoActivoMixto], tecla),
      }));
    },
    [campoActivoMixto],
  );

  /**
   * Vuelca en un medio TODO lo que queda por repartir (botón "Resto"). Es el
   * gesto natural del mostrador: se teclea lo que el cliente da en efectivo y el
   * resto se cobra de un toque por el datáfono.
   */
  const asignarRestoMixto = useCallback(
    (metodo: MetodoCaja) => {
      setMontosMixto((prev) => {
        const actual = Number(prev[metodo].replace(/\D/g, "")) || 0;
        const otros = METODOS_CAJA.reduce(
          (s, m) => (m === metodo ? s : s + (Number(prev[m].replace(/\D/g, "")) || 0)),
          0,
        );
        const resto = Math.max(0, total - otros);
        // Segundo toque sobre el mismo botón: limpia la casilla (deshacer). Sin
        // nada que repartir también se limpia, para no dejar un "$ 0" tecleado.
        const yaCuadrada = resto === 0 || actual === resto;
        return { ...prev, [metodo]: yaCuadrada ? "" : String(resto) };
      });
    },
    [total],
  );

  /**
   * Confirma el cobro fraccionado. Si al final todo el importe quedó en UN solo
   * medio, se cobra por la ruta normal de ese método (no hace falta la RPC
   * mixta); con dos o más tramos se envía el desglose completo, que es lo que
   * se persiste en `ventas.pagos` y se imprime en la factura.
   */
  const confirmarMixto = useCallback(() => {
    if (cobrando || !puedeCobrarMixto) return;

    const efectivo: PagoEfectivo | undefined =
      efectivoMixto > 0
        ? { recibido: recibidoEfectivoMixto, devuelto: cambioMixto }
        : undefined;
    const desglose = pagosMixto;
    const fraccionado = desglose.length > 1;

    setMixtoAbierto(false);
    setMontosMixto(MONTOS_MIXTO_VACIO);
    setRecibidoMixto("");
    // El banner del vuelto solo tiene sentido si de verdad hay que devolver algo.
    // En un cobro fraccionado el contexto es el tramo en efectivo, no la factura.
    if (efectivo && efectivo.devuelto > 0) {
      setDevuelto({
        ...efectivo,
        total: fraccionado ? efectivoMixto : total,
        mixto: fraccionado,
      });
    }

    if (!fraccionado) {
      const unico = desglose[0];
      cobrar(unico.metodo, unico.metodo === "Efectivo" ? efectivo : undefined);
      return;
    }
    cobrar(METODO_MIXTO, efectivo, desglose);
  }, [
    cobrando,
    puedeCobrarMixto,
    efectivoMixto,
    recibidoEfectivoMixto,
    cambioMixto,
    pagosMixto,
    total,
    cobrar,
  ]);

  // Sin inputs en el desglose: el teclado USB escribe en la casilla activa.
  useTecladoFisico(mixtoAbierto, teclearMixto, confirmarMixto, cerrarMixto);

  /**
   * Sincronización MANUAL (botón de la barra de estado). A diferencia del auto-sync
   * silencioso, aquí traducimos el ResultadoSync a un mensaje visible: así el cajero
   * sabe exactamente por qué una venta no subió (sesión sin empresa, red o rechazo
   * del servidor) en vez de ver que "no pasa nada".
   */
  const manejarSync = useCallback(async () => {
    const r = await sincronizar();
    if (!r) return; // sin conexión real: el botón ya está deshabilitado offline.

    if (r.sinEmpresa) {
      // La outbox marca `sinEmpresa` ante un 42501, pero ese código también salta
      // por carreras transitorias (token recién rehidratado cuyo JWT aún no lleva
      // la empresa). Confirmamos contra la sesión VIVA: si `mi_empresa()` resuelve
      // un empresa_id real, el rechazo fue un falso positivo y NO debemos asustar
      // al cajero con "hay que reparar tu cuenta"; basta con reintentar.
      // Nombre distinto del estado `empresaId` a propósito: aquí interesa lo que
      // responde la sesión VIVA ahora mismo, no el tenant con el que abrió la caja.
      const empresaViva = await getEmpresaIdActiva();
      if (empresaViva) {
        setFeedback({
          tone: "error",
          msg: `No se pudieron subir las ventas por un problema temporal de sesión. Quedan ${r.restantes} en la cola; pulsa Sincronizar de nuevo.`,
        });
        return;
      }
      setFeedback({
        tone: "error",
        msg:
          "Tu sesión no tiene una empresa asociada, por eso las ventas no se pueden subir. " +
          "Cierra sesión y vuelve a entrar; si persiste, hay que reparar tu cuenta.",
      });
      return;
    }
    if (r.conError > 0) {
      setFeedback({
        tone: "error",
        msg: `El servidor rechazó ${r.conError} venta${r.conError === 1 ? "" : "s"} (${
          r.mensaje ?? "revisa el stock o el cliente"
        }). Quedan ${r.restantes} en la cola.`,
      });
      return;
    }
    if (r.detuvoPorRed) {
      setFeedback({
        tone: "error",
        msg: `No hay conexión real con el servidor${
          r.mensaje ? `: ${r.mensaje}` : ""
        }. Quedan ${r.restantes} por sincronizar; se reintentará.`,
      });
      return;
    }
    if (r.enviadas > 0) {
      setFeedback({
        tone: "ok",
        msg:
          r.restantes === 0
            ? `${r.enviadas} venta${r.enviadas === 1 ? "" : "s"} sincronizada${
                r.enviadas === 1 ? "" : "s"
              } correctamente.`
            : `${r.enviadas} sincronizada${r.enviadas === 1 ? "" : "s"}; quedan ${r.restantes}.`,
      });
      return;
    }
    // Nada enviado y sin errores: o ya no había pendientes, o hay otro drenado en curso.
    setFeedback({
      tone: "ok",
      msg: r.restantes === 0 ? "Todo sincronizado." : `Reintentando… quedan ${r.restantes}.`,
    });
  }, [sincronizar]);

  /** Reimprime la tirilla de la última venta (botón manual del POS). */
  const reimprimir = useCallback(async () => {
    if (!ultimaVenta) return;
    const { printer } = loadDeviceSettings();
    // `drawerPin: null` EXPLÍCITO: una copia de la tirilla no debe volver a abrir
    // el cajón, aunque sea una orden de 80 mm / 48 columnas.
    await imprimirTirilla(ultimaVenta, printer, null);
  }, [ultimaVenta, imprimirTirilla]);

  /**
   * Abre el cajón sin cobrar (dar cambio, retirar efectivo…). Usa el pin
   * configurado en Dispositivos y no toca el carrito ni la venta.
   *
   * SOLO EL DUEÑO. Un pulso manual saca el cajón de dinero sin dejar rastro en
   * `ventas` ni en `movimientos_caja`: es justo el agujero que descuadra el
   * arqueo. El empleado cobra igual por cualquier método —ahí el pulso lo emite
   * el propio cobro en efectivo— pero no puede abrirlo "porque sí". El botón ni
   * se pinta (ver más abajo); este guard cubre el resto de caminos (hotkey
   * futura, llamada desde la consola).
   */
  const abrirCajon = useCallback(async () => {
    if (!esAdministrador) {
      setFeedback({
        tone: "error",
        msg: "Solo el administrador puede abrir el cajón sin cobrar.",
      });
      return;
    }
    setAbriendoCajon(true);
    try {
      const { drawer, printer } = loadDeviceSettings();
      const resultado = await openCashDrawer(drawer.pin, printer);
      setFeedback(
        resultado.ok
          ? {
              tone: "ok",
              msg:
                resultado.via === "print"
                  ? "Pulso del cajón enviado a la impresora."
                  : "Pulso enviado al cajón.",
            }
          : { tone: "error", msg: resultado.message },
      );
    } finally {
      setAbriendoCajon(false);
      inputRef.current?.focus();
    }
  }, [esAdministrador]);

  /**
   * Busca el ticket que trae el cliente y abre su factura para devolver ítems.
   *
   * Es la ÚNICA puerta del empleado a una venta pasada, y a propósito es una
   * cerradura, no una ventana: se pide un folio concreto y el servidor devuelve
   * como mucho esa fila, acotada al `empresa_id` de la sesión (ver
   * `buscarVentaPorFolio`). No hay listado, ni paginación, ni totales del día:
   * sin el número impreso en la tirilla no se llega a ninguna venta.
   */
  const buscarTicket = useCallback(async (folio: string) => {
    if (buscandoTicket) return;
    setBuscandoTicket(true);
    setFeedback(null);
    try {
      const { data, error } = await buscarVentaPorFolio(folio);
      if (!data) {
        setFeedback({ tone: "error", msg: error ?? "No se encontró esa factura." });
        return;
      }
      setTicket(data);
      // La factura ya está en pantalla: el campo queda listo para el siguiente
      // folio. El texto vive en el componente, así que se lo pedimos por ref.
      folioRef.current?.limpiar();
    } finally {
      setBuscandoTicket(false);
    }
  }, [buscandoTicket]);

  /** Adaptador de identidad estable para <BuscadorFolio> (que está memoizado). */
  const onBuscarFolio = useCallback(
    (folio: string) => {
      void buscarTicket(folio);
    },
    [buscarTicket],
  );

  /** Cierra la factura y devuelve el foco al escáner (la caja sigue en marcha). */
  const cerrarTicket = useCallback(() => {
    setTicket(null);
    inputRef.current?.focus();
  }, []);

  // ── Teclado virtual de Android: foco bajo control ───────────────────────────

  /**
   * ¿Hay algún modal del POS a la vista? Al abrir o cerrar cualquiera de ellos
   * se suelta el foco (`blur`) para que ningún input que lo conservara —el
   * buscador, la cantidad de una línea— deje el teclado de Android encima.
   */
  const hayModal =
    comunAbierto ||
    efectivoAbierto ||
    mixtoAbierto ||
    pausaAbierta ||
    selectorAbierto ||
    camaraAbierta ||
    salirAbierto ||
    qtyEditando !== null ||
    ticket !== null;

  useEffect(() => {
    soltarFoco();
    // Sin modal, el foco vuelve al escáner: tiene `inputMode="none"`, así que
    // el lector USB/Bluetooth sigue tecleando ahí sin levantar el teclado.
    if (!hayModal) inputRef.current?.focus();
  }, [hayModal]);

  // Selector de clientes: su buscador tiene `inputMode="none"`, así que
  // enfocarlo NO levanta el teclado de Android y en PC permite teclear de una.
  // Va después del efecto anterior para ganarle al `soltarFoco()`.
  useEffect(() => {
    if (selectorAbierto) clienteInputRef.current?.focus();
  }, [selectorAbierto]);

  // ── Botón "Atrás" de Android (triángulo) ─────────────────────────────────────

  /**
   * Estado vigente para el listener de `popstate`, que se registra UNA vez.
   * Leer refs evita re-registrarlo (y re-empujar historial) en cada render.
   */
  const modalesRef = useRef({
    comunAbierto,
    efectivoAbierto,
    mixtoAbierto,
    pausaAbierta,
    selectorAbierto,
    camaraAbierta,
    salirAbierto,
    ticketAbierto: ticket !== null,
    busquedaTextoAbierta,
    cantidadAbierta: qtyEditando !== null,
  });
  useEffect(() => {
    modalesRef.current = {
      comunAbierto,
      efectivoAbierto,
      mixtoAbierto,
      pausaAbierta,
      selectorAbierto,
      camaraAbierta,
      salirAbierto,
      ticketAbierto: ticket !== null,
      busquedaTextoAbierta,
      cantidadAbierta: qtyEditando !== null,
    };
  });
  const cerradoresRef = useRef({
    cerrarComun,
    cerrarEfectivo,
    cerrarMixto,
    cerrarPausa,
    cerrarTicket,
    cerrarBusquedaTexto,
  });
  useEffect(() => {
    cerradoresRef.current = {
      cerrarComun,
      cerrarEfectivo,
      cerrarMixto,
      cerrarPausa,
      cerrarTicket,
      cerrarBusquedaTexto,
    };
  });
  // true mientras salimos a propósito: el `popstate` resultante no se intercepta.
  const saliendoRef = useRef(false);

  /**
   * Guardia de historial: una entrada extra (misma URL) encima del POS. El
   * "Atrás" de Android la consume y dispara `popstate`; la reponemos al
   * instante y decidimos: si hay un modal, se cierra; si no, se pregunta antes
   * de abandonar la caja. Next.js integra `history.pushState` nativo con su
   * router, así que la entrada extra no provoca navegación ni recarga.
   */
  useEffect(() => {
    window.history.pushState(window.history.state, "");

    const onPopState = () => {
      if (saliendoRef.current) return;
      window.history.pushState(window.history.state, "");
      soltarFoco();

      const m = modalesRef.current;
      const c = cerradoresRef.current;
      if (m.salirAbierto) return setSalirAbierto(false);
      if (m.camaraAbierta) return setCamaraAbierta(false);
      if (m.ticketAbierto) return c.cerrarTicket();
      if (m.cantidadAbierta) return setQtyEditando(null);
      if (m.efectivoAbierto) return c.cerrarEfectivo();
      if (m.mixtoAbierto) return c.cerrarMixto();
      if (m.comunAbierto) return c.cerrarComun();
      if (m.pausaAbierta) return c.cerrarPausa();
      if (m.selectorAbierto) return setSelectorAbierto(false);
      if (m.busquedaTextoAbierta) return c.cerrarBusquedaTexto();
      setSalirAbierto(true);
    };

    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  /** "Sí, salir": deshace la guardia y vuelve a la pantalla anterior al POS. */
  const confirmarSalir = useCallback(() => {
    saliendoRef.current = true;
    setSalirAbierto(false);
    // -2 = la guardia + la propia entrada del POS.
    window.history.go(-2);
    // Si el POS fue la primera página de la pestaña (PWA abierta directo en
    // caja), no hay a dónde volver: salimos al inicio del ERP.
    setTimeout(() => {
      if (window.location.pathname.startsWith("/dashboard/pos")) router.replace("/");
    }, 400);
  }, [router]);

  // ── Render ───────────────────────────────────────────────────────────────────

  return (
    <PageShell
      title="Punto de Venta"
      subtitle="Caja rápida · Escanea, cobra y descuenta inventario"
      hideSearch
    >
      {/* ── Banner del cambio (anclado) ──
          Se pinta al confirmar el cobro y SE QUEDA: sobrevive al vaciado del
          carrito, no caduca por tiempo y viaja pegado bajo la barra superior
          mientras el cajero desplaza la pantalla. Desaparece al añadir el primer
          producto de la siguiente venta o al pulsar "Entregado". */}
      {devuelto && (
        <div
          role="status"
          aria-live="polite"
          /* Opaco y sin blur: es sticky sobre contenido que scrollea (mismo
             motivo que el dock de cobro). */
          className="sticky top-16 z-20 mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl border border-emerald-500/40 bg-emerald-950 px-5 py-4 shadow-lg shadow-emerald-900/40"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <Banknote className="h-6 w-6 shrink-0 text-emerald-300" aria-hidden />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-emerald-200">
                {devuelto.mixto
                  ? "Venta cobrada (pago fraccionado) · Cambio a entregar"
                  : "Venta cobrada en efectivo · Cambio a entregar"}
              </p>
              <p className="text-xs text-emerald-300/70 tabular-nums">
                {devuelto.mixto ? "Parte en efectivo" : "Total"} {formatCOP(devuelto.total)} ·
                Recibido {formatCOP(devuelto.recibido)}
              </p>
            </div>
          </div>
          <div className="flex min-w-0 items-center gap-3">
            <span className="min-w-0 truncate text-3xl font-bold tabular-nums text-emerald-300">
              {formatCOP(devuelto.devuelto)}
            </span>
            <button
              type="button"
              onClick={() => {
                setDevuelto(null);
                inputRef.current?.focus();
              }}
              title="Ocultar el aviso del cambio"
              className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-100 transition-colors hover:bg-emerald-500/20"
            >
              Entregado
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <div
          role="alert"
          className={`mb-4 flex items-center gap-2 rounded-lg border px-4 py-3 text-sm font-medium ${
            feedback.tone === "error"
              ? "border-red-500/30 bg-red-500/10 text-red-300"
              : "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
          }`}
        >
          {feedback.tone === "error" ? (
            <AlertTriangle className="h-5 w-5 shrink-0" aria-hidden />
          ) : (
            <CheckCircle2 className="h-5 w-5 shrink-0" aria-hidden />
          )}
          <span className="min-w-0 break-words">{feedback.msg}</span>
        </div>
      )}

      {/* ── Aviso de impresión directa fallida ──
          No autodesaparece y no se pisa con el feedback de la venta: la venta SÍ
          quedó registrada, lo que falló es la impresora. */}
      {avisoImpresion && (
        <div
          role="alert"
          className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm font-medium text-amber-200"
        >
          <Printer className="h-5 w-5 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">
            La venta se registró, pero la tirilla no salió. {avisoImpresion.msg}
          </span>
          {avisoImpresion.reintentable && (
            <button
              type="button"
              onClick={() => void reintentarImpresion()}
              disabled={reintentandoImpresion}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {reintentandoImpresion ? "Reintentando…" : "Reconectar e imprimir"}
            </button>
          )}
          <button
            type="button"
            onClick={() => setAvisoImpresion(null)}
            aria-label="Descartar aviso de impresión"
            className="rounded-lg px-2 py-1 text-xs text-amber-300/70 transition-colors hover:bg-amber-500/10 hover:text-amber-100"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
      )}

      {/* ── Barra de estado de conexión + sincronización ── */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-zinc-800 bg-zinc-900/50 px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <span
            className={`inline-flex h-2.5 w-2.5 shrink-0 rounded-full ${
              online ? "bg-emerald-400" : "bg-amber-400"
            }`}
            aria-hidden
          />
          <span className={online ? "font-medium text-emerald-300" : "font-medium text-amber-300"}>
            {online ? "En línea" : "Sin conexión"}
          </span>
          {pendientes > 0 && (
            <span className="ml-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-300">
              {pendientes} venta{pendientes === 1 ? "" : "s"} por sincronizar · {formatCOP(totalPend)}
            </span>
          )}
          {online && pendientes === 0 && (
            <span className="ml-1 text-xs text-zinc-500">Todo sincronizado</span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void manejarSync()}
          disabled={!online || sincronizando || pendientes === 0}
          className="inline-flex items-center gap-2 rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-xs font-semibold text-violet-200 transition-colors hover:bg-violet-500/20 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <RefreshCw className={`h-4 w-4 ${sincronizando ? "animate-spin" : ""}`} aria-hidden />
          {sincronizando ? "Sincronizando…" : `Sincronizar${pendientes > 0 ? ` (${pendientes})` : ""}`}
        </button>
      </div>

      <div className="grid min-w-0 grid-cols-1 gap-6 lg:grid-cols-3">
        {/* ── Columna izquierda: escáner + grid táctil ── */}
        <section className="min-w-0 space-y-4 lg:col-span-2">
          {/* Escáner / búsqueda */}
          <div className="rounded-xl border border-violet-500/15 bg-zinc-900/50 p-4">
            <label htmlFor="scan" className="mb-1.5 block text-xs font-medium text-zinc-400">
              Escanea o escribe el código de barras
            </label>
            {/* Tres vías al mismo flujo: tecleado, lector USB (teclea y cierra
                con Enter) y cámara (botón 📷, solo si el navegador puede abrirla). */}
            <div className="flex gap-2">
              <div className="min-w-0 flex-1">
                <BarcodeScanner
                  ref={inputRef}
                  empresaId={empresaId}
                  // Lector USB/Bluetooth sin teclado táctil de Android encima.
                  inputMode="none"
                  onScan={agregar}
                  onNotFound={onCodigoNoEncontrado}
                  onError={onErrorEscaner}
                />
              </div>
              {camaraDisponible && (
                <button
                  type="button"
                  onClick={() => setCamaraAbierta(true)}
                  title="Escanear con la cámara del dispositivo"
                  aria-label="Escanear el código de barras con la cámara"
                  className="flex w-14 shrink-0 items-center justify-center rounded-lg border border-violet-500/40 bg-violet-500/10 text-violet-300 transition-colors hover:bg-violet-500/20 active:scale-[0.97]"
                >
                  <svg className="h-6 w-6" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                    <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" />
                    <circle cx="12" cy="13" r="4" />
                  </svg>
                </button>
              )}
            </div>

            {/* ── Buscar por nombre ──
                Para el producto a granel o el que llega sin etiqueta legible.
                Lee del MISMO índice en RAM que el escáner: cero red, cero
                IndexedDB. 150 ms de debounce y 15 filas como tope. */}
            {/* El botón se queda siempre en su sitio (el panel se abre encima
                como overlay fijo), así el layout de la caja no cambia al abrir
                ni al cerrar la búsqueda. */}
            <button
              type="button"
              onClick={() => setBusquedaTextoAbierta(true)}
              aria-haspopup="dialog"
              aria-expanded={busquedaTextoAbierta}
              className="mt-2 inline-flex touch-manipulation items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-zinc-500 hover:bg-zinc-800 hover:text-zinc-300"
            >
              <Search className="h-3.5 w-3.5" aria-hidden />
              Buscar por texto
            </button>
            {busquedaTextoAbierta && (
              <BuscadorNombre
                ref={buscadorRef}
                resultados={resultados}
                mostrarLista={termino.length >= 2}
                onTermino={setTermino}
                onAgregar={agregarDesdeBusqueda}
                onCerrar={cerrarBusquedaTexto}
              />
            )}

            {/* Artículo común: ítem suelto sin inventario (botón grande táctil). */}
            <button
              type="button"
              onClick={agregarArticuloComun}
              className="mt-3 flex h-16 w-full items-center justify-center gap-2 rounded-lg border border-violet-500/40 bg-violet-500/10 text-base font-semibold text-violet-200 transition-all hover:bg-violet-500/20 active:scale-[0.99]"
            >
              <Plus className="h-5 w-5" aria-hidden />
              Artículo común
              <kbd className="ml-1 rounded border border-violet-400/30 bg-violet-950/60 px-1.5 py-0.5 text-xs font-normal text-violet-300">
                Ctrl+P
              </kbd>
            </button>
          </div>

          {/* ── Devolución: buscar el ticket del cliente ──
              Entrada directa a UNA factura por su folio. El cajero teclea (o
              escanea) el número impreso en la tirilla y se abre esa factura
              para elegir ítems y cantidades; al enviarla queda como SOLICITUD
              pendiente en la bandeja del administrador. Nada de historial: sin
              el número no se llega a ninguna venta, y el folio de otro negocio
              simplemente no existe desde aquí. */}
          <div className="rounded-xl border border-amber-500/20 bg-zinc-900/50 p-4">
            <label htmlFor="folio-ticket" className="mb-1.5 block text-xs font-medium text-zinc-400">
              ¿Devolución? Busca la factura del cliente
            </label>
            <BuscadorFolio
              ref={folioRef}
              buscando={buscandoTicket}
              onBuscar={onBuscarFolio}
            />
            <p className="mt-2 text-[11px] leading-relaxed text-zinc-500">
              {esAdministrador
                ? "Se abre el desglose para elegir ítems y cantidades; puedes aprobar la devolución en el acto."
                : "Se abre el desglose para elegir ítems y cantidades. La devolución queda pendiente de aprobación del administrador: no se mueve stock, ni caja, ni el cajón."}
            </p>
          </div>

          {/* Grid táctil de productos frecuentes (sección memoizada). */}
          <PanelFrecuentes productos={frecuentes} onAgregar={agregar} />
        </section>

        {/* ── Columna derecha: carrito + pago ── */}
        <section className="flex min-w-0 flex-col rounded-xl border border-violet-500/15 bg-zinc-900/50">
          {/* Vendido hoy: visibilidad del corte de caja sin salir del POS. Es la
              caja del NEGOCIO, así que solo la ve el dueño; el empleado cobra sin
              el acumulado del día a la vista (sus ventas pendientes de sincronizar
              siguen visibles arriba, en la barra de conexión). */}
          {esAdministrador && (
            <div className="flex items-center justify-between gap-3 rounded-t-xl border-b border-emerald-500/20 bg-gradient-to-r from-emerald-500/10 to-transparent p-4">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-300">
                  <CircleDollarSign className="h-5 w-5" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-emerald-400/80">Vendido hoy</p>
                  <p className="text-xs text-zinc-500">
                    {(ventasHoy?.num_ventas ?? 0) + pendientes} venta
                    {(ventasHoy?.num_ventas ?? 0) + pendientes === 1 ? "" : "s"}
                    {pendientes > 0 && (
                      <span className="text-amber-400"> · {pendientes} sin sincronizar</span>
                    )}
                  </p>
                </div>
              </div>
              <span className="shrink-0 whitespace-nowrap text-xl font-bold tracking-tight text-emerald-300 tabular-nums lg:text-lg xl:text-xl">
                {formatCOP((ventasHoy?.total_general ?? 0) + totalPend)}
              </span>
            </div>
          )}

          <div
            className={`border-b border-zinc-800 p-4 ${esAdministrador ? "" : "rounded-t-xl"}`}
          >
            <div className="flex items-center justify-between gap-3">
              <h3 className="min-w-0 truncate text-sm font-semibold text-zinc-100">
                Carrito {unidades > 0 && <span className="text-zinc-500">· {unidades} und</span>}
              </h3>
              {carrito.length > 0 && (
                <span className="hidden text-xs text-zinc-500 sm:inline lg:hidden xl:inline">
                  Selecciona y pulsa <kbd className="rounded border border-zinc-700 bg-zinc-800 px-1 py-0.5 text-[10px]">Supr</kbd> para borrar
                </span>
              )}
            </div>

            {/* ── Cuentas en espera (hold) ──
                Aparcar la cuenta en curso para atender a otro cliente y
                recuperarla después, sin perder una sola línea. */}
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={abrirPausa}
                disabled={carrito.length === 0 || cobrando}
                title="Aparca esta cuenta y deja la caja libre para otro cliente (Ctrl+E)"
                className="inline-flex min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-200 transition-colors hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <rect x="6" y="4" width="4" height="16" rx="1" />
                  <rect x="14" y="4" width="4" height="16" rx="1" />
                </svg>
                Poner en espera
              </button>
              <button
                type="button"
                onClick={() => setEsperaAbierta((v) => !v)}
                disabled={enEspera.length === 0}
                aria-expanded={esperaAbierta}
                title="Ver las cuentas aparcadas"
                className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-zinc-700 px-3 py-2 text-xs font-semibold text-zinc-300 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40"
              >
                En espera
                <span
                  className={`inline-flex min-w-5 items-center justify-center rounded-full px-1.5 py-0.5 text-[10px] font-bold ${
                    enEspera.length > 0 ? "bg-amber-500/20 text-amber-300" : "bg-zinc-800 text-zinc-500"
                  }`}
                >
                  {enEspera.length}
                </span>
                <svg
                  className={`h-3.5 w-3.5 transition-transform ${esperaAbierta ? "rotate-180" : ""}`}
                  viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            </div>

            {esperaAbierta && enEspera.length > 0 && (
              <ul className="mt-2.5 max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/70 p-2">
                {enEspera.map((t) => {
                  const totalTicket = t.lineas.reduce((s, l) => s + l.precio * l.qty, 0);
                  const unidadesTicket = t.lineas.reduce((s, l) => s + l.qty, 0);
                  return (
                    <li
                      key={t.id}
                      className="flex items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-zinc-800/40"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-semibold text-zinc-100">
                          {t.etiqueta}
                          {t.cliente && (
                            <span className="ml-1.5 font-normal text-violet-300">· {t.cliente.nombre}</span>
                          )}
                        </p>
                        <p className="truncate text-[11px] text-zinc-500 tabular-nums">
                          {unidadesTicket} und · {formatCOP(totalTicket)} · {haceCuanto(t.pausadoEn)}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => recuperarEspera(t.id)}
                        className="shrink-0 rounded-lg border border-violet-500/40 bg-violet-500/10 px-2.5 py-1.5 text-[11px] font-semibold text-violet-200 transition-colors hover:bg-violet-500/20"
                      >
                        Recuperar
                      </button>
                      <button
                        type="button"
                        onClick={() => descartarEspera(t.id)}
                        aria-label={`Descartar ${t.etiqueta}`}
                        title="Descartar esta cuenta en espera"
                        className="shrink-0 rounded-lg px-1.5 py-1.5 text-xs text-zinc-600 transition-colors hover:bg-red-500/10 hover:text-red-400"
                      >
                        <X className="h-4 w-4" aria-hidden />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Líneas del carrito (sección memoizada). */}
          <ListaCarrito
            carrito={carrito}
            seleccionado={seleccionado}
            onSeleccionar={seleccionar}
            onCambiarQty={cambiarQty}
            onEditarQty={abrirCantidad}
            onQuitar={quitar}
          />

          {/* Cliente de la venta (obligatorio para fiar) */}
          <div className="border-t border-zinc-800 p-4 pb-0">
            <div className="flex items-center justify-between gap-3 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-violet-500/15 text-violet-300">
                  <User className="h-4 w-4" aria-hidden />
                </span>
                <div className="min-w-0">
                  <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Cliente</p>
                  {clienteSel ? (
                    <p className="truncate text-sm font-semibold text-zinc-100">
                      {clienteSel.nombre}
                      {clienteSel.saldo_pendiente > 0 && (
                        <span className="ml-1.5 text-xs font-medium text-amber-400">
                          debe {formatCOP(clienteSel.saldo_pendiente)}
                        </span>
                      )}
                    </p>
                  ) : (
                    <p className="text-sm text-zinc-500">Venta general (sin cliente)</p>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {clienteSel && (
                  <button
                    type="button"
                    onClick={() => setClienteSel(null)}
                    className="rounded-lg px-2 py-1.5 text-xs font-medium text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-300"
                  >
                    Quitar
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setBuscarCliente("");
                    setTecladoCliente(false);
                    setSelectorAbierto(true);
                  }}
                  className="rounded-lg border border-violet-500/40 bg-violet-500/10 px-3 py-1.5 text-xs font-semibold text-violet-200 transition-colors hover:bg-violet-500/20"
                >
                  {clienteSel ? "Cambiar" : "Seleccionar"}
                </button>
              </div>
            </div>
          </div>

          {/* Total + utilidades de caja.
              Los BOTONES DE COBRO ya no viven aquí: se movieron al dock fijo
              del borde inferior (<DockCobro>), en la zona del pulgar, para que
              en hora pico no haya que desplazar la pantalla hasta el fondo de
              esta columna para cerrar cada venta. */}
          <div className="border-t-0 p-4">
            <div className="mb-2 flex min-w-0 flex-wrap items-baseline justify-between gap-x-3">
              <span className="shrink-0 text-sm text-zinc-400">Total</span>
              <span className="min-w-0 max-w-full truncate text-3xl font-bold tracking-tight tabular-nums text-zinc-50 lg:text-2xl xl:text-3xl">{formatCOP(total)}</span>
            </div>
            <p className="mb-3 text-[11px] leading-relaxed text-zinc-500">
              Cobra desde la barra fija de la parte inferior de la pantalla.
            </p>

            {ultimaVenta && (
              <button
                type="button"
                onClick={reimprimir}
                className="mt-2.5 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-700 py-2.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M6 9V2h12v7" />
                  <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <path d="M6 14h12v8H6z" />
                </svg>
                Reimprimir tirilla ({formatCOP(ultimaVenta.total)})
              </button>
            )}

            {/* Apertura manual del cajón (dar cambio, retiros): emite el pulso
                ESC/POS sin registrar ninguna venta.

                SOLO PARA EL DUEÑO (empresa_admin / super_admin). Al empleado no
                se le pinta: un pulso manual saca el cajón sin dejar rastro en
                caja, así que descuadraría el arqueo. Sigue cobrando con normalidad
                por cualquier método —el cobro en efectivo abre el cajón solo— y
                las devoluciones las abre el admin al aprobarlas. Fail-closed:
                hasta que `useRolSesion` confirme el rol, el botón no existe. */}
            {esAdministrador && (
              <button
                type="button"
                onClick={abrirCajon}
                disabled={abriendoCajon}
                title="Envía el pulso ESC/POS al cajón monedero sin cobrar"
                className="mt-2.5 inline-flex w-full items-center justify-center gap-2 rounded-lg border border-zinc-700 py-2.5 text-xs font-medium text-zinc-300 transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <rect x="2" y="7" width="20" height="12" rx="2" />
                  <path d="M2 11h20" />
                  <path d="M10 15h4" />
                  <path d="M7 7V5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v2" />
                </svg>
                {abriendoCajon ? "Abriendo…" : "Abrir Cajón"}
              </button>
            )}
          </div>
        </section>
      </div>

      {/* Espaciador: deja aire bajo el contenido para que el dock fijo no tape
          la última fila (botón del cajón, últimas líneas del carrito). */}
      {carrito.length > 0 && <div aria-hidden className="h-40" />}

      {/* ── Dock de cobro (zona del pulgar) ──
          Solo existe cuando hay algo que cobrar, así que no roba pantalla con
          la caja vacía. */}
      {carrito.length > 0 && (
        <DockCobro
          total={total}
          unidades={unidades}
          cobrando={cobrando}
          clienteNombre={clienteSel?.nombre ?? null}
          onEfectivo={abrirEfectivo}
          onMetodo={cobrarMetodo}
          onMixto={abrirMixto}
          onFiado={cobrarFiado}
        />
      )}

      {/* ── Modal: Artículo común ── */}
      {comunAbierto && (
        <ModalArticuloComun onCerrar={cerrarComun} onConfirmar={confirmarComun} />
      )}

      {/* ── Modal: Cantidad de una línea (teclado táctil) ──
          `key` = línea: tocar otra línea remonta el modal con su buffer vacío. */}
      {qtyEditando && (
        <ModalCantidad
          key={String(qtyEditando.id)}
          linea={qtyEditando}
          onCerrar={cerrarCantidad}
          onConfirmar={confirmarCantidad}
        />
      )}

      {/* ── Modal: Poner la cuenta en espera ──
          Solo pide una etiqueta para reconocerla después ("Mesa 3", "Señor de
          la gorra"). El carrito no se cobra ni toca inventario: se aparca. */}
      {pausaAbierta && (
        <div
          /* Velo plano, sin `backdrop-blur`: ver nota en <ModalArticuloComun>. */
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="pausa-titulo"
          onClick={cerrarPausa}
        >
          <form
            className="w-full max-w-sm rounded-2xl border border-amber-500/30 bg-zinc-900 p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              confirmarPausa();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") cerrarPausa();
            }}
          >
            <h3 id="pausa-titulo" className="text-base font-semibold text-zinc-100">
              Poner la cuenta en espera
            </h3>
            <p className="mt-1 text-xs text-zinc-500">
              {unidades} und · {formatCOP(total)}
              {clienteSel && ` · ${clienteSel.nombre}`}. La cuenta se guarda tal cual y no se cobra
              hasta que la recuperes.
            </p>

            <div className="mt-4">
              <label htmlFor="pausa-etiqueta" className="mb-1.5 block text-xs font-medium text-zinc-400">
                ¿Cómo la reconoces?
              </label>
              <input
                id="pausa-etiqueta"
                ref={etiquetaPausaRef}
                onFocus={(e) => e.currentTarget.select()}
                value={etiquetaPausa}
                onChange={(e) => setEtiquetaPausa(e.target.value)}
                placeholder="Ej. Mesa 3, señora del sombrero…"
                maxLength={60}
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-3 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-amber-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
              />
            </div>

            <div className="mt-4 flex gap-2.5">
              <button
                type="button"
                onClick={cerrarPausa}
                className="h-12 flex-1 rounded-lg border border-zinc-700 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                Cancelar
              </button>
              <button
                type="submit"
                className="h-12 flex-1 rounded-lg bg-gradient-to-r from-amber-500 to-orange-600 text-sm font-semibold text-white shadow-lg shadow-amber-500/30 transition-all active:scale-[0.98]"
              >
                Poner en espera
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── Modal: Cobro en efectivo (monto recibido + cambio) ──
          El botón verde abre esto en vez de cobrar directo. Al confirmar se
          llama a `cobrar("Efectivo", …)`, que es la ruta de venta de siempre
          (cola local → cajón → tirilla); aquí solo calculamos el devuelto. */}
      {efectivoAbierto && (
        <div
          /* Velo plano, sin `backdrop-blur`: ver nota en <ModalArticuloComun>. */
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="efectivo-titulo"
          onClick={cerrarEfectivo}
        >
          <form
            className="w-full max-w-sm rounded-2xl border border-emerald-500/30 bg-zinc-900 p-5 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              confirmarEfectivo();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") cerrarEfectivo();
            }}
          >
            <div className="flex items-baseline justify-between gap-3">
              <h3 id="efectivo-titulo" className="text-base font-semibold text-zinc-100">
                Cobro en efectivo
              </h3>
              <span className="text-xs text-zinc-500">
                {unidades} und · {carrito.length} ítem{carrito.length === 1 ? "" : "s"}
              </span>
            </div>

            {/* Total a cobrar */}
            <div className="mt-3 flex items-baseline justify-between rounded-xl border border-zinc-800 bg-zinc-950 px-4 py-3">
              <span className="text-sm text-zinc-400">Total</span>
              <span className="text-2xl font-bold tabular-nums text-zinc-50">{formatCOP(total)}</span>
            </div>

            {/* Monto recibido */}
            {/* Display visual (NO es un input): lo controlan solo los billetes
                rápidos y el teclado táctil, así que Android no saca su teclado. */}
            <p id="efectivo-recibido-label" className="mt-4 mb-1.5 block text-xs font-medium text-zinc-400">
              Monto recibido
            </p>
            <div
              aria-labelledby="efectivo-recibido-label"
              aria-live="polite"
              className={`w-full rounded-xl border border-emerald-500/40 bg-zinc-950 px-4 py-3 text-right text-3xl font-bold tabular-nums ${
                recibido ? "text-emerald-300" : "text-zinc-600"
              }`}
            >
              {formatCOP(montoRecibido)}
            </div>

            {/* Montos rápidos + importe exacto */}
            <div className="mt-2.5 grid grid-cols-5 gap-2">
              {MONTOS_RAPIDOS.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setRecibido(String(m))}
                  className="h-12 touch-manipulation rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-sm font-semibold text-emerald-200 transition-colors hover:bg-emerald-500/20 active:scale-95"
                >
                  ${m / 1000}k
                </button>
              ))}
              <button
                type="button"
                onClick={() => setRecibido(String(total))}
                title="El cliente paga el importe exacto"
                className="h-12 rounded-lg border border-zinc-700 text-xs font-semibold text-zinc-300 transition-colors hover:bg-zinc-800 active:scale-95"
              >
                Exacto
              </button>
            </div>

            {/* Teclado numérico táctil (compartido con "Artículo común") */}
            <div className="mt-2.5">
              <TecladoNumerico onTecla={teclearMonto} />
            </div>

            {/* Cambio en tiempo real */}
            <div
              className={`mt-3 flex items-baseline justify-between rounded-xl border px-4 py-3 ${
                puedeCobrarEfectivo
                  ? "border-emerald-500/40 bg-emerald-500/10"
                  : "border-amber-500/30 bg-amber-500/10"
              }`}
            >
              <span className={`text-sm font-medium ${puedeCobrarEfectivo ? "text-emerald-300" : "text-amber-300"}`}>
                {puedeCobrarEfectivo ? "Cambio / Devuelto" : "Faltan"}
              </span>
              <span
                className={`text-2xl font-bold tabular-nums ${
                  puedeCobrarEfectivo ? "text-emerald-300" : "text-amber-300"
                }`}
              >
                {formatCOP(puedeCobrarEfectivo ? cambio : Math.max(0, -cambio))}
              </span>
            </div>

            <div className="mt-4 flex gap-2.5">
              <button
                type="button"
                onClick={cerrarEfectivo}
                className="h-14 flex-1 rounded-xl border border-zinc-700 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
              >
                Cancelar
              </button>
              <button
                type="submit"
                disabled={!puedeCobrarEfectivo || cobrando}
                className="h-14 flex-[1.4] rounded-xl bg-gradient-to-r from-emerald-500 to-green-600 text-base font-semibold text-white shadow-lg shadow-emerald-500/30 transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {cobrando ? "Cobrando…" : "Cobrar"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ── Modal: Pago fraccionado / mixto ──
          Un importe por medio de caja hasta completar el total EXACTO. Mientras
          falte (o sobre) un peso, el botón de cobrar sigue bloqueado: la RPC
          `registrar_venta_mixta` exige la misma suma exacta, así que dejar pasar
          un redondeo aquí sería un rechazo del servidor con la venta ya encolada.
          El desglose que se confirma es LITERALMENTE el que se guarda en
          `ventas.pagos` y el que se imprime en la tirilla. */}
      {mixtoAbierto && (
        <div
          /* Velo plano, sin `backdrop-blur`: ver nota en <ModalArticuloComun>. */
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mixto-titulo"
          onClick={cerrarMixto}
        >
          <form
            className="max-h-[92vh] w-full max-w-md overflow-y-auto rounded-2xl border border-violet-500/30 bg-zinc-900 p-4 shadow-2xl md:max-w-4xl md:p-5"
            onClick={(e) => e.stopPropagation()}
            onSubmit={(e) => {
              e.preventDefault();
              confirmarMixto();
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") cerrarMixto();
            }}
          >
            {/* Dos columnas en horizontal (tablet 15" / PC): medios a la
                izquierda, teclado + cobrar a la derecha, sin scroll. En
                celular vertical cae a una sola columna con scroll. */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {/* ── Columna izquierda: total + medios + cuadre ── */}
              <div className="flex flex-col gap-2.5">
                <div className="flex items-center justify-between gap-3">
                  <h3 id="mixto-titulo" className="text-base font-semibold text-zinc-100">
                    Pago fraccionado
                  </h3>
                  <div className="flex items-center gap-2">
                    <span className="text-lg font-bold tabular-nums text-zinc-50">
                      Total: {formatCOP(total)}
                    </span>
                    <span className="rounded-full border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[11px] font-medium text-zinc-400">
                      {carrito.length} ítem{carrito.length === 1 ? "" : "s"}
                    </span>
                  </div>
                </div>

                {/* Un importe por medio de caja, en fila compacta */}
                {METODOS.map((m) => {
                  const valor = montosMixto[m.id];
                  const monto = Number(valor.replace(/\D/g, "")) || 0;
                  const activo = campoActivoMixto === m.id;
                  return (
                    <div
                      key={m.id}
                      className={`flex items-center gap-3 rounded-xl border p-2.5 transition-colors ${
                        activo
                          ? "border-violet-400 bg-violet-500/10 ring-1 ring-violet-400"
                          : monto > 0
                            ? "border-violet-500/40 bg-violet-500/5"
                            : "border-zinc-800 bg-zinc-950"
                      }`}
                    >
                      <div className="flex shrink-0 flex-col items-start gap-1">
                        <label
                          htmlFor={`mixto-${m.id}`}
                          className="text-xs font-semibold text-zinc-300"
                        >
                          {m.label}
                        </label>
                        <button
                          type="button"
                          onClick={() => asignarRestoMixto(m.id)}
                          title={`Asignar a ${m.label} todo lo que falta por repartir`}
                          className="touch-manipulation rounded-md border border-violet-500/30 px-2.5 py-1 text-[11px] font-semibold text-violet-300 transition-colors hover:bg-violet-500/10"
                        >
                          Resto
                        </button>
                      </div>
                      {/* Display tocable (NO es un input): al tocarlo, el
                          teclado táctil pasa a escribir en este medio. */}
                      <button
                        id={`mixto-${m.id}`}
                        type="button"
                        onClick={() => setCampoMixto(m.id)}
                        aria-pressed={activo}
                        aria-label={`Monto en ${m.label}: ${formatCOP(monto)}. Toca para editarlo`}
                        className={`min-w-0 flex-1 touch-manipulation self-stretch rounded-lg border bg-zinc-950 px-3 text-right text-2xl font-bold tabular-nums ${
                          activo ? "border-violet-500" : "border-zinc-800"
                        } ${valor ? "text-zinc-100" : "text-zinc-600"}`}
                      >
                        {formatCOP(monto)}
                      </button>
                    </div>
                  );
                })}

                {/* Cuadre en vivo: cuánto falta o cuánto sobra */}
                <div
                  className={`flex items-center justify-between rounded-xl border px-3 py-2 ${
                    restanteMixto === 0
                      ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  }`}
                >
                  {restanteMixto === 0 ? (
                    <span className="flex items-center gap-1.5 text-sm font-semibold">
                      <CheckCircle2 className="h-4 w-4" aria-hidden />
                      Desglose cuadrado
                    </span>
                  ) : (
                    <>
                      <span className="text-sm font-medium">
                        {restanteMixto > 0 ? "Falta:" : "Sobra:"}
                      </span>
                      <span className="text-lg font-bold tabular-nums">
                        {formatCOP(Math.abs(restanteMixto))}
                      </span>
                    </>
                  )}
                </div>
              </div>

              {/* ── Columna derecha: teclado + cambio + cobrar ── */}
              <div className="flex flex-col gap-2.5">
                {/* Teclado táctil: escribe en la casilla resaltada. */}
                <TecladoNumerico onTecla={teclearMixto} compacto />

                {/* Vuelto del tramo en efectivo: solo si hay billetes de por
                    medio. Vacío = el cliente paga esa porción justa. */}
                {efectivoMixto > 0 && (
                  <div className="flex items-stretch gap-2">
                    <button
                      id="mixto-recibido"
                      type="button"
                      onClick={() => setCampoMixto("recibido")}
                      aria-pressed={campoActivoMixto === "recibido"}
                      aria-label={`Billetes recibidos para los ${formatCOP(efectivoMixto)} en efectivo. Toca para teclear`}
                      className={`flex min-w-0 flex-1 touch-manipulation items-center justify-between gap-2 rounded-lg border bg-zinc-950 px-3 py-2 ${
                        campoActivoMixto === "recibido"
                          ? "border-emerald-500 ring-1 ring-emerald-500"
                          : "border-zinc-800"
                      }`}
                    >
                      <span className="text-xs font-medium text-emerald-300/90">
                        Billetes recibidos
                      </span>
                      <span
                        className={`truncate text-base font-bold tabular-nums ${
                          recibidoMixto ? "text-emerald-300" : "text-zinc-600"
                        }`}
                      >
                        {formatCOP(recibidoMixto ? Number(recibidoMixto) || 0 : efectivoMixto)}
                      </span>
                    </button>
                    <div
                      className={`flex shrink-0 flex-col items-end justify-center rounded-lg border px-3 ${
                        cambioMixto < 0
                          ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                          : "border-emerald-500/25 bg-emerald-500/5 text-emerald-300"
                      }`}
                    >
                      <span className="text-[11px] leading-tight">
                        {cambioMixto < 0 ? "Faltan billetes" : "Cambio"}
                      </span>
                      <span className="text-base font-bold tabular-nums leading-tight">
                        {formatCOP(Math.abs(cambioMixto))}
                      </span>
                    </div>
                  </div>
                )}

                <div className="mt-auto flex gap-2.5 pt-1">
                  <button
                    type="button"
                    onClick={cerrarMixto}
                    className="h-14 flex-1 touch-manipulation rounded-xl border border-zinc-700 text-sm font-medium text-zinc-300 transition-colors hover:bg-zinc-800"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={!puedeCobrarMixto || cobrando}
                    className="h-14 flex-[1.4] touch-manipulation rounded-xl bg-gradient-to-r from-violet-500 to-fuchsia-600 text-base font-semibold text-white shadow-lg shadow-violet-500/30 transition-all active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {cobrando
                      ? "Cobrando…"
                      : pagosMixto.length > 1
                        ? `Cobrar en ${pagosMixto.length} medios`
                        : "Cobrar"}
                  </button>
                </div>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* ── Modal: Selector de cliente (para fiar / asociar la venta) ── */}
      {selectorAbierto && (
        <div
          /* Velo plano, sin `backdrop-blur`: ver nota en <ModalArticuloComun>. */
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cliente-selector-titulo"
          onClick={() => setSelectorAbierto(false)}
        >
          <div
            className="flex max-h-[85vh] w-full max-w-md flex-col rounded-2xl border border-violet-500/25 bg-zinc-900 p-6 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="cliente-selector-titulo" className="text-base font-semibold text-zinc-100">
                  Selecciona un cliente
                </h3>
                <p className="mt-1 text-xs text-zinc-500">
                  Asocia la venta a un cliente para poder fiarla.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelectorAbierto(false)}
                aria-label="Cerrar"
                className="shrink-0 rounded-lg p-1.5 text-zinc-500 transition-colors hover:bg-zinc-800 hover:text-zinc-200"
              >
                <svg className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            </div>

            {faltaFiado ? (
              <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-4 text-sm text-amber-200">
                El módulo de clientes aún no está activo. Ejecuta{" "}
                <code className="rounded bg-black/40 px-1.5 py-0.5 font-mono text-xs">
                  supabase/2026-08-clientes-y-fiados.sql
                </code>{" "}
                en Supabase para poder fiar.
              </div>
            ) : (
              <>
                <input
                  ref={clienteInputRef}
                  // `inputMode="none"`: Android nunca saca su teclado aquí. Tocar
                  // el campo despliega el QWERTY propio bajo la lista; en PC se
                  // teclea directo (el campo se enfoca al abrir el selector).
                  inputMode="none"
                  autoComplete="off"
                  value={buscarCliente}
                  onChange={(e) => setBuscarCliente(e.target.value)}
                  onClick={() => setTecladoCliente(true)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") setSelectorAbierto(false);
                  }}
                  placeholder="Buscar por nombre o teléfono…"
                  className="mt-4 w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-3 text-base text-zinc-100 placeholder:text-zinc-500 focus:border-violet-500 focus:outline-none focus:ring-1 focus:ring-violet-500"
                />

                <div className="mt-3 min-h-32 flex-1 divide-y divide-zinc-800/70 overflow-y-auto rounded-lg border border-zinc-800 bg-zinc-950/60">
                  {clientes.length === 0 ? (
                    <p className="p-6 text-center text-sm text-zinc-500">
                      No hay clientes registrados. Créalos en la sección Clientes.
                    </p>
                  ) : clientesFiltrados.length === 0 ? (
                    <p className="p-6 text-center text-sm text-zinc-500">
                      Sin resultados para “{buscarCliente}”.
                    </p>
                  ) : (
                    clientesFiltrados.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setClienteSel(c);
                          setSelectorAbierto(false);
                        }}
                        className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left transition-colors hover:bg-violet-500/10"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-sm font-medium text-zinc-100">{c.nombre}</p>
                          {c.telefono && <p className="truncate text-xs text-zinc-500">{c.telefono}</p>}
                        </div>
                        {c.saldo_pendiente > 0 ? (
                          <span className="shrink-0 text-xs font-semibold text-amber-400 tabular-nums">
                            debe {formatCOP(c.saldo_pendiente)}
                          </span>
                        ) : (
                          <span className="shrink-0 text-xs text-emerald-400">al día</span>
                        )}
                      </button>
                    ))
                  )}
                </div>

                {tecladoCliente && (
                  <TouchQwertyKeyboard
                    value={buscarCliente}
                    onChange={setBuscarCliente}
                    onClose={() => setTecladoCliente(false)}
                    onEscape={() => setSelectorAbierto(false)}
                    className="mt-3 shrink-0"
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}

      {/* ── Modal: confirmación al pulsar "Atrás" (triángulo de Android) ── */}
      {salirAbierto && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="salir-titulo"
          onClick={() => setSalirAbierto(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-violet-500/30 bg-zinc-900 p-6 text-center"
            onClick={(e) => e.stopPropagation()}
          >
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-violet-500/15 text-violet-300">
              <LogOut className="h-6 w-6" aria-hidden />
            </span>
            <h3 id="salir-titulo" className="mt-3 text-lg font-semibold text-zinc-100">
              ¿Quieres salir o cerrar sesión?
            </h3>
            <p className="mt-1 text-xs text-zinc-500">
              {carrito.length > 0
                ? "La cuenta en curso se conserva y la encontrarás al volver a la caja."
                : "Saldrás del punto de venta."}
            </p>
            <div className="mt-5 grid grid-cols-1 gap-2.5">
              <button
                type="button"
                onClick={() => setSalirAbierto(false)}
                className="h-16 touch-manipulation rounded-xl bg-gradient-to-r from-violet-500 to-fuchsia-600 text-base font-semibold text-white active:scale-[0.98]"
              >
                No, quedarme
              </button>
              <button
                type="button"
                onClick={confirmarSalir}
                className="h-16 touch-manipulation rounded-xl border border-red-500/40 bg-red-500/10 text-base font-semibold text-red-300 hover:bg-red-500/20 active:scale-[0.98]"
              >
                Sí, salir
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Visor de cámara a pantalla completa. Se monta solo al pulsar el botón
          (ahí se descarga el decodificador) y se cierra tras la primera lectura. */}
      {camaraAbierta && (
        <CameraScanner
          titulo="Escanear producto"
          onDetectado={onCodigoCamara}
          onCerrar={() => setCamaraAbierta(false)}
        />
      )}

      {/* Factura del ticket buscado. Es el MISMO modal del panel de
          Transacciones, así que el empleado obtiene exactamente el flujo ya
          auditado: selector por ítem con los topes que calcula el servidor,
          motivo y "Solicitar devolución". Quien decide qué puede hacer es el
          rol (el modal lo resuelve por su cuenta con `useRolSesion`) y, en
          última instancia, las RPC. */}
      {ticket && (
        <VentaDetalleModal
          key={ticket.venta.id}
          venta={ticket.venta}
          folio={ticket.folio}
          // Entra directo al selector por ítem: desde el POS se viene a devolver.
          accionInicial="devolver"
          onClose={cerrarTicket}
          // Solo lo dispara el admin que aprueba en el acto: ahí SÍ se movió
          // caja, así que el acumulado del día deja de ser válido.
          onDevuelta={() => {
            if (esAdministrador) void fetchVentasHoyPorMetodo().then(setVentasHoy);
          }}
          // Una solicitud pendiente no toca nada: solo se confirma al cajero.
          onSolicitada={() =>
            setFeedback({
              tone: "ok",
              msg: "Solicitud de devolución enviada al administrador.",
            })
          }
        />
      )}
    </PageShell>
  );
}
