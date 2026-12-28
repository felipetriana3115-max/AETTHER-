/**
 * Escritor PDF mínimo, sin dependencias (PDF 1.4).
 *
 * Solo lo que necesita el informe: texto con Helvetica / Helvetica-Bold (las
 * 14 fuentes estándar, no se incrustan), rectángulos, líneas y círculos. El
 * texto se codifica en WinAnsiEncoding, que cubre el español completo
 * (á é í ó ú ü ñ ¿ ¡ —). Lo que no cabe en WinAnsi (emojis, CJK…) sale como "?".
 *
 * Coordenadas: la API usa origen ARRIBA-izquierda (más natural para maquetar
 * en flujo); internamente se invierte el eje Y al sistema de PDF.
 */

// ── Métricas de Helvetica (AFM, unidades de 1/1000 em) para ASCII 32–126 ────

// prettier-ignore
const W_REG = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584,
];
// prettier-ignore
const W_BOLD = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584,
];

/** Unicode → byte WinAnsi para el rango 0x80–0x9F (el resto de Latin-1 es 1:1). */
const WINANSI_EXTRA: Record<number, number> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86,
  0x2021: 0x87, 0x02c6: 0x88, 0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c,
  0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93, 0x201d: 0x94, 0x2022: 0x95,
  0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** Anchos (1/1000 em) de símbolos fuera de ASCII que usa el informe. */
const W_ESPECIAL: Record<number, number> = {
  0x2014: 1000, 0x2013: 556, 0x2026: 1000, 0x2022: 350, 0x20ac: 556,
  0xbf: 611, 0xa1: 333, 0xb7: 278, 0xb0: 400, 0xba: 365, 0xaa: 370,
};

/** Espacios "raros" que produce Intl (NBSP, espacio fino) → espacio normal. */
function limpiar(s: string): string {
  return s.normalize("NFC").replace(/[\u00a0\u202f\u2007\u2009\u200a]/g, " ").replace(/\u2212/g, "-");
}

function byteWinAnsi(cp: number): number {
  if (cp >= 0x20 && cp <= 0x7e) return cp;
  if (cp >= 0xa0 && cp <= 0xff) return cp;
  return WINANSI_EXTRA[cp] ?? 0x3f; // "?"
}

function anchoChar(ch: string, bold: boolean): number {
  const cp = ch.codePointAt(0) ?? 0x3f;
  const tabla = bold ? W_BOLD : W_REG;
  if (cp >= 0x20 && cp <= 0x7e) return tabla[cp - 0x20];
  const esp = W_ESPECIAL[cp];
  if (esp !== undefined) return esp;
  // Letras con tilde: mismo ancho que la letra base (á → a, Ñ → N).
  const base = ch.normalize("NFD").codePointAt(0) ?? 0x3f;
  if (base >= 0x20 && base <= 0x7e) return tabla[base - 0x20];
  return 556;
}

/** Texto → "cadena binaria" (un char por byte) escapada para un literal PDF. */
function literalPdf(s: string): string {
  let out = "";
  for (const ch of limpiar(s)) {
    const b = byteWinAnsi(ch.codePointAt(0) ?? 0x3f);
    if (b === 0x28 || b === 0x29 || b === 0x5c) out += "\\" + String.fromCharCode(b);
    else out += String.fromCharCode(b);
  }
  return `(${out})`;
}

/** Número compacto y siempre finito para los operadores de contenido. */
function n(v: number): string {
  if (!Number.isFinite(v)) return "0";
  const r = Math.round(v * 100) / 100;
  return (r === 0 ? 0 : r).toString();
}

/** "#7c3aed" → "0.486 0.227 0.929". Un hex inválido cae a negro. */
function rgb(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "0 0 0";
  const v = parseInt(m[1], 16);
  const c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) => (x / 255).toFixed(3));
  return c.join(" ");
}

export interface OpcionesTexto {
  size?: number;
  bold?: boolean;
  color?: string;
  align?: "left" | "right" | "center";
}

export class PdfDoc {
  readonly ancho: number;
  readonly alto: number;
  private paginas: string[][] = [];
  private actual = 0;

  constructor(ancho: number, alto: number) {
    this.ancho = ancho;
    this.alto = alto;
    this.nuevaPagina();
  }

  get totalPaginas(): number {
    return this.paginas.length;
  }

  nuevaPagina(): void {
    this.paginas.push([]);
    this.actual = this.paginas.length - 1;
  }

  /** Cambia la página activa (p. ej. para pintar los pies "Página x de n"). */
  irAPagina(i: number): void {
    if (i >= 0 && i < this.paginas.length) this.actual = i;
  }

  private op(s: string): void {
    this.paginas[this.actual].push(s);
  }

  medir(texto: string, size: number, bold = false): number {
    let w = 0;
    for (const ch of limpiar(texto)) w += anchoChar(ch, bold);
    return (w * size) / 1000;
  }

  /** Recorta con "…" para que quepa en `max` puntos. */
  recortar(texto: string, max: number, size: number, bold = false): string {
    const limpio = limpiar(texto);
    if (this.medir(limpio, size, bold) <= max) return limpio;
    const chars = Array.from(limpio);
    while (chars.length > 0 && this.medir(chars.join("") + "…", size, bold) > max) chars.pop();
    return chars.length > 0 ? chars.join("").trimEnd() + "…" : "";
  }

  /** Parte un texto en líneas de como máximo `max` puntos (corta palabras largas). */
  envolver(texto: string, max: number, size: number, bold = false): string[] {
    const lineas: string[] = [];
    for (const parrafo of limpiar(texto).split(/\n/)) {
      let linea = "";
      for (const palabra of parrafo.split(/ +/).filter(Boolean)) {
        const cand = linea ? `${linea} ${palabra}` : palabra;
        if (this.medir(cand, size, bold) <= max) {
          linea = cand;
          continue;
        }
        if (linea) lineas.push(linea);
        if (this.medir(palabra, size, bold) <= max) {
          linea = palabra;
        } else {
          // Palabra más ancha que la línea: se corta a la fuerza.
          let trozo = "";
          for (const ch of palabra) {
            if (this.medir(trozo + ch, size, bold) > max && trozo) {
              lineas.push(trozo);
              trozo = "";
            }
            trozo += ch;
          }
          linea = trozo;
        }
      }
      lineas.push(linea);
    }
    return lineas;
  }

  /** `y` es la línea base medida desde ARRIBA. */
  texto(x: number, y: number, texto: string, o: OpcionesTexto = {}): void {
    const size = o.size ?? 10;
    const bold = o.bold ?? false;
    let tx = x;
    if (o.align === "right") tx = x - this.medir(texto, size, bold);
    else if (o.align === "center") tx = x - this.medir(texto, size, bold) / 2;
    this.op(
      `BT /${bold ? "F2" : "F1"} ${n(size)} Tf ${rgb(o.color ?? "#000000")} rg ` +
        `${n(tx)} ${n(this.alto - y)} Td ${literalPdf(texto)} Tj ET`,
    );
  }

  /** Rectángulo con esquina superior-izquierda en (x, y). */
  rect(x: number, y: number, w: number, h: number, o: { relleno?: string; borde?: string; grosor?: number }): void {
    if (w <= 0 || h <= 0) return;
    const partes = ["q"];
    if (o.relleno) partes.push(`${rgb(o.relleno)} rg`);
    if (o.borde) partes.push(`${rgb(o.borde)} RG ${n(o.grosor ?? 0.5)} w`);
    partes.push(`${n(x)} ${n(this.alto - y - h)} ${n(w)} ${n(h)} re`);
    partes.push(o.relleno && o.borde ? "B" : o.relleno ? "f" : "S");
    partes.push("Q");
    this.op(partes.join(" "));
  }

  linea(x1: number, y1: number, x2: number, y2: number, color = "#e4e4e7", grosor = 0.5): void {
    this.op(
      `q ${rgb(color)} RG ${n(grosor)} w ${n(x1)} ${n(this.alto - y1)} m ${n(x2)} ${n(this.alto - y2)} l S Q`,
    );
  }

  /** Círculo relleno (4 curvas de Bézier). */
  circulo(cx: number, cy: number, r: number, relleno: string): void {
    const k = 0.5523 * r;
    const y = this.alto - cy;
    this.op(
      [
        "q",
        `${rgb(relleno)} rg`,
        `${n(cx + r)} ${n(y)} m`,
        `${n(cx + r)} ${n(y + k)} ${n(cx + k)} ${n(y + r)} ${n(cx)} ${n(y + r)} c`,
        `${n(cx - k)} ${n(y + r)} ${n(cx - r)} ${n(y + k)} ${n(cx - r)} ${n(y)} c`,
        `${n(cx - r)} ${n(y - k)} ${n(cx - k)} ${n(y - r)} ${n(cx)} ${n(y - r)} c`,
        `${n(cx + k)} ${n(y - r)} ${n(cx + r)} ${n(y - k)} ${n(cx + r)} ${n(y)} c`,
        "f Q",
      ].join(" "),
    );
  }

  /** Serializa el documento. Devuelve un ArrayBuffer listo para un Blob. */
  generar(meta: { titulo: string; fecha: Date }): ArrayBuffer {
    const objetos: string[] = [];
    // push devuelve la nueva longitud = número de objeto (1-based).
    const reservar = () => objetos.push("");

    const catalogo = reservar();
    const paginasObj = reservar();
    const f1 = reservar();
    const f2 = reservar();
    const info = reservar();

    objetos[f1 - 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
    objetos[f2 - 1] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>";

    const d = meta.fecha;
    const p2 = (x: number) => String(x).padStart(2, "0");
    const fechaPdf = Number.isFinite(d.getTime())
      ? `D:${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`
      : "D:20000101000000Z";
    objetos[info - 1] =
      `<< /Title ${literalPdf(meta.titulo)} /Producer (Aether ERP) /Creator (Aether ERP) /CreationDate (${fechaPdf}) >>`;

    const kids: number[] = [];
    for (const ops of this.paginas) {
      const contenido = ops.join("\n");
      const cont = reservar();
      objetos[cont - 1] = `<< /Length ${contenido.length} >>\nstream\n${contenido}\nendstream`;
      const pag = reservar();
      objetos[pag - 1] =
        `<< /Type /Page /Parent ${paginasObj} 0 R /MediaBox [0 0 ${n(this.ancho)} ${n(this.alto)}] ` +
        `/Resources << /Font << /F1 ${f1} 0 R /F2 ${f2} 0 R >> >> /Contents ${cont} 0 R >>`;
      kids.push(pag);
    }

    objetos[catalogo - 1] = `<< /Type /Catalog /Pages ${paginasObj} 0 R >>`;
    objetos[paginasObj - 1] =
      `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${kids.length} >>`;

    // Todo es una "cadena binaria" (chars < 256): longitud = bytes.
    let out = "%PDF-1.4\n%\xe2\xe3\xcf\xd3\n";
    const offsets: number[] = [];
    objetos.forEach((cuerpo, i) => {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${cuerpo}\nendobj\n`;
    });
    const xref = out.length;
    out += `xref\n0 ${objetos.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) out += `${String(off).padStart(10, "0")} 00000 n \n`;
    out += `trailer\n<< /Size ${objetos.length + 1} /Root ${catalogo} 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

    const buf = new ArrayBuffer(out.length);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < out.length; i++) bytes[i] = out.charCodeAt(i) & 0xff;
    return buf;
  }
}
