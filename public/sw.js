/*
 * Aether ERP — Service Worker (PWA, modo sin conexión).
 *
 * Objetivo LIGERO: que el "app shell" (HTML de navegación + assets estáticos de
 * Next) cargue sin red, para que el POS abra offline. Los DATOS no se cachean
 * aquí: el catálogo y la cola de ventas viven en IndexedDB (Dexie), y las
 * llamadas a Supabase son de otro origen, así que este SW ni las intercepta.
 *
 * Estrategias:
 *  - Navegaciones (documentos HTML): network-first con fallback a caché, y como
 *    último recurso la última página del POS cacheada. Evita quedarse con HTML
 *    viejo cuando SÍ hay red.
 *  - Assets estáticos (/_next/static, íconos, etc.): stale-while-revalidate:
 *    respuesta instantánea desde caché y refresco en segundo plano.
 */

// IMPORTANTE: sube este número en CADA despliegue que cambie el comportamiento del
// cliente. El navegador solo reinstala el SW si el BYTE de este archivo cambia; al
// hacerlo, `activate` purga las cachés viejas (app-shell + estáticos) y con
// `skipWaiting`+`clients.claim` el SW nuevo toma control, forzando que los clientes
// dejen de correr el bundle anterior (que era lo que mostraba el falso "sincronizado").
const VERSION = "aether-pos-v5";
const APP_SHELL = `${VERSION}-shell`;
const STATIC = `${VERSION}-static`;
const OFFLINE_URL = "/dashboard/pos";

// Precacheamos lo mínimo para poder pintar algo sin red.
const PRECACHE = [OFFLINE_URL, "/manifest.webmanifest", "/icon-192.png", "/icon-512.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_SHELL);
      // `reload` evita cachear una versión ya obsoleta del navegador.
      await Promise.allSettled(
        PRECACHE.map((url) => cache.add(new Request(url, { cache: "reload" }))),
      );
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Limpia versiones anteriores del SW.
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

/** Número en el ícono. Sin `badgeCount` válido se deja el que había. */
async function pintarBadge(n) {
  if (!Number.isInteger(n) || n < 0) return;
  try {
    if (n > 0) await self.navigator.setAppBadge?.(n);
    else await self.navigator.clearAppBadge?.();
  } catch {
    // Sin soporte o sin permiso: la notificación sale igual.
  }
}

/*
 * Notificaciones push. El servidor manda { title, body, url, tag, badgeCount }.
 * SIEMPRE se muestra algo: los navegadores retiran el permiso a los sitios que
 * reciben una push y no la enseñan.
 */
self.addEventListener("push", (event) => {
  let datos = {};
  try {
    datos = event.data ? event.data.json() : {};
  } catch {
    // Mensaje ilegible: se muestra el aviso genérico.
  }
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(datos.title || "Aether", {
        body: datos.body || "Tienes una novedad en tu negocio.",
        icon: "/icon-192.png",
        tag: datos.tag, // una alerta nueva del mismo tipo reemplaza a la anterior
        renotify: Boolean(datos.tag),
        lang: "es-CO",
        data: { url: datos.url },
      }),
      pintarBadge(datos.badgeCount),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  // Solo rutas propias: una URL externa cae al inicio.
  let destino = new URL("/", self.location.origin);
  try {
    const url = new URL(event.notification.data?.url || "/", self.location.origin);
    if (url.origin === self.location.origin) destino = url;
  } catch {
    // URL inválida: se queda el inicio.
  }
  event.waitUntil(
    (async () => {
      const ventanas = await self.clients.matchAll({ type: "window" });
      // No se navega sobre la caja: podría haber un cobro a medias.
      const libre = ventanas.find((v) => !new URL(v.url).pathname.startsWith("/dashboard/pos"));
      if (libre) {
        try {
          await libre.focus();
          await libre.navigate(destino.href);
          return;
        } catch {
          // Ventana que este SW no controla: se abre una nueva.
        }
      }
      await self.clients.openWindow(destino.href);
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  // Solo GET del MISMO origen. Peticiones a Supabase (otro origen) y POST/PUT
  // pasan directo a la red: el modo offline de datos lo maneja IndexedDB.
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Navegaciones: network-first con red de seguridad.
  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          const cache = await caches.open(APP_SHELL);
          cache.put(request, fresh.clone());
          return fresh;
        } catch {
          const cache = await caches.open(APP_SHELL);
          const cached = (await cache.match(request)) || (await cache.match(OFFLINE_URL));
          return (
            cached ||
            new Response("Sin conexión y sin copia en caché.", {
              status: 503,
              headers: { "Content-Type": "text/plain; charset=utf-8" },
            })
          );
        }
      })(),
    );
    return;
  }

  // Assets estáticos: stale-while-revalidate.
  if (url.pathname.startsWith("/_next/static") || /\.(?:js|css|png|jpg|jpeg|svg|webp|ico|woff2?)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const cache = await caches.open(STATIC);
        const cached = await cache.match(request);
        const network = fetch(request)
          .then((res) => {
            if (res && res.status === 200) cache.put(request, res.clone());
            return res;
          })
          .catch(() => null);
        return cached || (await network) || new Response("", { status: 504 });
      })(),
    );
  }
});
