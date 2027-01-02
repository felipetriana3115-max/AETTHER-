// Permite que `node --test` cargue los módulos TypeScript del proyecto, que se
// importan sin extensión (resolución "bundler"). Node ya quita los tipos solo.
import { registerHooks } from "node:module";

registerHooks({
  resolve(especificador, contexto, siguiente) {
    try {
      return siguiente(especificador, contexto);
    } catch (error) {
      if (/^\.{1,2}\//.test(especificador) && !/\.\w+$/.test(especificador)) {
        return siguiente(`${especificador}.ts`, contexto);
      }
      throw error;
    }
  },
});
