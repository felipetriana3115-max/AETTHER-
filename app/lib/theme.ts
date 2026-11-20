/**
 * Tema de la interfaz (claro / oscuro).
 *
 * Es 100% presentación: la preferencia vive en localStorage del navegador, no
 * en Supabase, así que no toca multitenancy ni RLS. El tema por defecto es el
 * oscuro, que es con el que está escrita la app.
 *
 * El cambio se materializa como la clase `light` (o `dark`) en
 * <html>; `app/globals.css` reasigna ahí los tokens de color de Tailwind.
 */

export const THEME_KEY = "theme";

export type Theme = "light" | "dark";

export const DEFAULT_THEME: Theme = "dark";

/** Lee la preferencia guardada; `DEFAULT_THEME` si no hay o el storage falla. */
export function readStoredTheme(): Theme {
  if (typeof window === "undefined") return DEFAULT_THEME;
  try {
    return localStorage.getItem(THEME_KEY) === "light" ? "light" : DEFAULT_THEME;
  } catch {
    // Modo privado o storage bloqueado → se cae al tema por defecto.
    return DEFAULT_THEME;
  }
}

/** Pinta el tema en <html> y lo persiste. */
export function applyTheme(theme: Theme) {
  const root = document.documentElement;
  root.classList.toggle("light", theme === "light");
  root.classList.toggle("dark", theme === "dark");
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Sin persistencia el tema igual se aplica durante la sesión.
  }
}

/**
 * Script que corre *durante el parseo del HTML*, antes del primer pintado, para
 * que no se vea el destello oscuro al recargar con el tema claro activo.
 * Debe leer la misma clave que `readStoredTheme`.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var t=localStorage.getItem("${THEME_KEY}")==="light"?"light":"dark";document.documentElement.classList.add(t)}catch(e){document.documentElement.classList.add("dark")}})()`;

// ── Store externo para React ─────────────────────────────────────────────────
// El tema vive fuera de React (localStorage + la clase de <html>), así que se
// expone con `useSyncExternalStore`: el snapshot del servidor es el tema por
// defecto y el del cliente el guardado, sin efectos ni error de hidratación.

const THEME_EVENT = "theme:change";

export function subscribeTheme(onChange: () => void) {
  // `storage` sincroniza el tema entre pestañas abiertas del mismo navegador.
  window.addEventListener("storage", onChange);
  window.addEventListener(THEME_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(THEME_EVENT, onChange);
  };
}

export const getThemeSnapshot = readStoredTheme;
export const getThemeServerSnapshot = (): Theme => DEFAULT_THEME;

/** Cambia el tema: lo pinta, lo persiste y avisa a los suscriptores. */
export function setTheme(theme: Theme) {
  applyTheme(theme);
  window.dispatchEvent(new Event(THEME_EVENT));
}
