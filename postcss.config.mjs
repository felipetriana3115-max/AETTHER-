/**
 * Pipeline CSS con compatibilidad progresiva (Chrome 87–109 en Windows 7).
 *
 * 1. Tailwind v4 genera el CSS. En producción ya emite fallbacks de color
 *    (hex antes de `lab()`/`oklch()` dentro de `@supports`), `color-mix()` con
 *    respaldo y breakpoints en `min-width`.
 * 2. postcss-preset-env cubre lo que Tailwind y Lightning CSS NO resuelven:
 *    sobre todo `@layer`. Chrome < 99 descarta por completo las reglas dentro de
 *    una capa de cascada, es decir, TODO Tailwind → página sin estilos. El
 *    polyfill aplana las capas y reproduce su orden con especificidad, así el
 *    resultado visual es el mismo en todos los navegadores.
 *    `preserve: true` hace que el resto de transformaciones (colores, :is(),
 *    rangos de media query…) se añadan como respaldo ANTES de la regla moderna,
 *    que sigue intacta para Chrome 115+, Safari, Edge, Android e iOS.
 *    Los objetivos salen de `browserslist` en package.json.
 *
 * Después, Turbopack pasa el resultado por Lightning CSS con los mismos
 * objetivos de browserslist.
 */
const config = {
  plugins: {
    "@tailwindcss/postcss": {},
    "postcss-preset-env": {
      stage: 2,
      preserve: true,
      // Autoprefixer ya lo hace Lightning CSS (Turbopack) con los mismos targets.
      autoprefixer: false,
      features: {
        "cascade-layers": true,
        // Las variables CSS se resuelven en tiempo de ejecución; compilarlas no es
        // seguro y además Chrome 87 ya las soporta.
        "custom-properties": false,
      },
    },
  },
};

export default config;
