import type { ScaleSettings, WeightUnit } from "./devices";

/**
 * Lectura de la báscula por Web Serial aplicando la configuración guardada:
 * baudios al abrir el puerto, factor al peso crudo y filtro de estabilidad.
 *
 * Cubre las básculas que transmiten en continuo tramas de texto terminadas en
 * CR/LF o delimitadas por STX/ETX. Las que solo responden a un comando no se
 * soportan todavía.
 */

/** Trama de texto interpretada. `stable` es null si no trae marca de estabilidad. */
export type ScaleFrame = { value: number; stable: boolean | null };

export type ScaleReading = { weight: number; unit: WeightUnit; raw: string };

type SerialPortLike = {
  readable: ReadableStream<Uint8Array> | null;
  open: (opts: { baudRate: number }) => Promise<void>;
  close: () => Promise<void>;
};
type SerialLike = {
  requestPort: () => Promise<SerialPortLike>;
  getPorts: () => Promise<SerialPortLike[]>;
};

/** Delimitadores de trama: CR, LF, STX y ETX. */
const FRAME_END = /[\r\n\u0002\u0003]+/;
const READ_TIMEOUT_MS = 5000;

/** Puerto elegido en esta sesión; desempata si hay varios autorizados. */
let chosenPort: SerialPortLike | null = null;

function serialApi(): SerialLike | null {
  if (typeof navigator === "undefined") return null;
  return (navigator as Navigator & { serial?: SerialLike }).serial ?? null;
}

/** Interpreta una trama ("ST,GS,+  1.234kg", "S D  0.50 kg", "1,234"). */
export function parseScaleFrame(line: string): ScaleFrame | null {
  const number = String.raw`([-+]?)\s*(\d+(?:[.,]\d+)?)`;
  // Primero el número pegado a su unidad: la trama puede traer antes un ID.
  const match =
    line.match(new RegExp(String.raw`${number}\s*(?:kg|g|lb)\b`, "i")) ??
    line.match(new RegExp(String.raw`${number}\s*$`));
  if (!match) return null;
  const value = Number(match[2].replace(",", ".")) * (match[1] === "-" ? -1 : 1);

  let stable: boolean | null = null;
  if (/^\s*(US\b|S\s+D\b)/i.test(line)) stable = false;
  else if (/^\s*(ST\b|S\s+S\b)/i.test(line)) stable = true;
  return { value, stable };
}

/** Peso en la unidad configurada, o null si la trama no es aceptable. */
export function applyScaleSettings(
  frame: ScaleFrame,
  settings: Pick<ScaleSettings, "factor" | "stableOnly">,
): number | null {
  if (settings.stableOnly && frame.stable !== true) return null;
  const weight = Number((frame.value * settings.factor).toFixed(3));
  return Number.isFinite(weight) ? weight : null;
}

/** Abre el selector del navegador y recuerda el puerto de la báscula. */
export async function pairScale(): Promise<void> {
  const serial = serialApi();
  if (!serial) throw new Error("Web Serial no está disponible en este navegador.");
  chosenPort = await serial.requestPort();
}

async function findPort(): Promise<SerialPortLike> {
  const serial = serialApi();
  if (!serial) throw new Error("Web Serial no está disponible en este navegador.");
  const ports = await serial.getPorts();
  if (chosenPort && ports.includes(chosenPort)) return chosenPort;
  if (ports.length === 1) return ports[0];
  throw new Error(
    ports.length === 0
      ? "No hay ningún puerto autorizado. Empareja primero la báscula."
      : "Hay varios puertos autorizados. Vuelve a emparejar la báscula para elegir el suyo.",
  );
}

/** Espera la primera lectura aceptable según la configuración y cierra el puerto. */
export async function readScaleOnce(settings: ScaleSettings): Promise<ScaleReading> {
  const port = await findPort();
  await port.open({ baudRate: settings.baudRate });
  try {
    const reader = port.readable?.getReader();
    if (!reader) throw new Error("El puerto de la báscula no permite lectura.");

    const timer = setTimeout(() => void reader.cancel().catch(() => {}), READ_TIMEOUT_MS);
    const decoder = new TextDecoder();
    let buffer = "";
    // Se entra a mitad de transmisión: la primera trama puede venir cortada.
    let synced = false;
    let last: ScaleFrame | null = null;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(FRAME_END);
        buffer = lines.pop() ?? "";
        if (!synced && lines.length > 0) {
          lines.shift();
          synced = true;
        }
        for (const raw of lines) {
          const frame = parseScaleFrame(raw);
          if (!frame) continue;
          last = frame;
          const weight = applyScaleSettings(frame, settings);
          if (weight !== null) return { weight, unit: settings.unit, raw: raw.trim() };
        }
      }
    } finally {
      clearTimeout(timer);
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (!last) {
      throw new Error("No llegó ningún peso legible. Revisa los baudios y el modo de transmisión continua.");
    }
    throw new Error(
      last.stable === null
        ? "La báscula no envía marca de estabilidad. Desactiva “Solo lecturas estables” para usarla."
        : "El peso no se estabilizó a tiempo. Deja quieto el producto y reintenta.",
    );
  } finally {
    await port.close().catch(() => {});
  }
}
