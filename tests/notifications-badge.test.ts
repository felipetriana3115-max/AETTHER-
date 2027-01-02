import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { actualizarBadgeApp } from "../app/lib/notifications/badge";

type Nav = { setAppBadge?: (n: number) => Promise<void>; clearAppBadge?: () => Promise<void> };

function navegador(falla = false) {
  const llamadas: Array<number | "limpiar"> = [];
  const anotar = async (v: number | "limpiar") => {
    llamadas.push(v);
    if (falla) throw new Error("NotAllowedError");
  };
  return { llamadas, nav: { setAppBadge: (n: number) => anotar(n), clearAppBadge: () => anotar("limpiar") } satisfies Nav };
}

test("badge en la app: pinta, limpia con 0 y nunca lanza", async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "navigator", original);
  });
  const usar = (nav: Nav) => Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });

  const ok = navegador();
  usar(ok.nav);
  await actualizarBadgeApp(4);
  await actualizarBadgeApp(0);
  assert.deepEqual(ok.llamadas, [4, "limpiar"]);

  usar(navegador(true).nav);
  await actualizarBadgeApp(1);
  usar({});
  await actualizarBadgeApp(1);
  await actualizarBadgeApp(0);
});

/** Ejecuta el sw.js real y le entrega una push. */
async function recibirPush(datos: unknown, nav: Nav) {
  const oyentes: Record<string, (e: unknown) => void> = {};
  const mostradas: string[] = [];
  const self = {
    addEventListener: (tipo: string, f: (e: unknown) => void) => (oyentes[tipo] = f),
    registration: { showNotification: async (titulo: string) => void mostradas.push(titulo) },
    navigator: nav,
    location: { origin: "https://aether.test" },
  };
  vm.runInNewContext(readFileSync(new URL("../public/sw.js", import.meta.url), "utf8"), { self, URL });
  let espera: unknown;
  oyentes.push({ data: { json: () => datos }, waitUntil: (p: unknown) => (espera = p) });
  await espera;
  return mostradas;
}

test("Service Worker: aplica badgeCount y siempre muestra la notificación", async () => {
  const { llamadas, nav } = navegador();
  assert.deepEqual(await recibirPush({ title: "A", badgeCount: 3 }, nav), ["A"]);
  await recibirPush({ title: "A", badgeCount: 0 }, nav);
  for (const malo of [undefined, "7", -1, 1.5]) await recibirPush({ title: "A", badgeCount: malo }, nav);
  assert.deepEqual(llamadas, [3, "limpiar"]);

  assert.deepEqual(await recibirPush({ title: "B", badgeCount: 3 }, {}), ["B"]);
  assert.deepEqual(await recibirPush({ title: "C", badgeCount: 3 }, navegador(true).nav), ["C"]);
});
