/** Báscula: interpretación de tramas, factor, estabilidad y lectura serial. */

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ScaleSettings } from "../app/lib/devices";
import { applyScaleSettings, parseScaleFrame, readScaleOnce } from "../app/lib/scale";

const base: ScaleSettings = {
  enabled: true,
  connection: "serial",
  unit: "kg",
  baudRate: 19200,
  factor: 1,
  stableOnly: true,
};

test("interpreta tramas con y sin marca de estabilidad", () => {
  assert.deepEqual(parseScaleFrame("ST,GS,+  1.234kg"), { value: 1.234, stable: true });
  assert.deepEqual(parseScaleFrame("US,GS,+  1.200kg"), { value: 1.2, stable: false });
  assert.deepEqual(parseScaleFrame("S S     0.500 kg"), { value: 0.5, stable: true });
  assert.deepEqual(parseScaleFrame("S D     0.480 kg"), { value: 0.48, stable: false });
  assert.deepEqual(parseScaleFrame("ST,01,1.234kg"), { value: 1.234, stable: true });
  assert.deepEqual(parseScaleFrame("-0,250"), { value: -0.25, stable: null });
  assert.equal(parseScaleFrame("ERROR"), null);
});

test("aplica factor y filtro de estabilidad", () => {
  assert.equal(applyScaleSettings({ value: 1250, stable: true }, { factor: 0.001, stableOnly: true }), 1.25);
  assert.equal(applyScaleSettings({ value: 1, stable: false }, base), null);
  assert.equal(applyScaleSettings({ value: 1, stable: null }, base), null);
  assert.equal(applyScaleSettings({ value: 1, stable: null }, { factor: 1, stableOnly: false }), 1);
});

test("lee con los baudios guardados, descarta la trama cortada y cierra el puerto", async () => {
  const log: unknown[] = [];
  const port = {
    readable: new ReadableStream<Uint8Array>({
      start(c) {
        const e = new TextEncoder();
        c.enqueue(e.encode("34kg\r\nUS,GS,+1.1"));
        c.enqueue(e.encode("00kg\r\nST,GS,+1.234kg\r\n"));
      },
    }),
    open: async (o: unknown) => void log.push(o),
    close: async () => void log.push("close"),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { serial: { getPorts: async () => [port] } },
  });
  const r = await readScaleOnce(base);
  assert.deepEqual(r, { weight: 1.234, unit: "kg", raw: "ST,GS,+1.234kg" });
  assert.deepEqual(log, [{ baudRate: 19200 }, "close"]);
});
