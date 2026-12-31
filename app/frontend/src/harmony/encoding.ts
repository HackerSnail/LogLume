//! Pure byte/text helpers for the Harmony editor. Encoding detection and
//! write-back rules mirror the first-phase design; no native or Tauri dependency.

export type EncodingLabel = "UTF-8" | "UTF-8 BOM" | "UTF-16 LE" | "UTF-16 BE" | "GBK";
export type EolStyle = "CRLF" | "LF" | "CR";

export interface DecodedText {
  text: string;
  encoding: EncodingLabel;
  /** Original file carried a byte-order mark (kept on UTF-8 save-back). */
  bom: boolean;
  eol: EolStyle;
  invalid: number;
}

export class BinaryFileError extends Error {
  constructor() {
    super("这是二进制文件，不能作为文本编辑或写回");
    this.name = "BinaryFileError";
  }
}

function utf8Decoder(fatal: boolean): TextDecoder {
  return new TextDecoder("utf-8", { fatal, ignoreBOM: true });
}

function gbkDecoder(): TextDecoder {
  return new TextDecoder("gbk");
}

function countInvalid(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 0xfffd) n++;
  return n;
}

/** Reject NUL and dense control bytes before attempting text decoding. */
export function hasBinaryBytes(bytes: Uint8Array, utf16: boolean): boolean {
  if (utf16 || bytes.length === 0) return false;
  let control = 0;
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) control++;
  }
  return control / bytes.length > 0.02;
}

/** Reject NUL and dense control characters in decoded text (incl. UTF-16). */
export function hasBinaryText(text: string): boolean {
  if (text.length === 0) return false;
  let control = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0) return true;
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) ||
      code === 0x7f) control++;
  }
  return control / text.length > 0.02;
}

export function detectEol(text: string): EolStyle {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 0x0d) {
      if (text.charCodeAt(i + 1) === 0x0a) { crlf++; i++; }
      else cr++;
    } else if (ch === 0x0a) lf++;
  }
  if (crlf === 0 && lf === 0 && cr === 0) return "LF";
  if (crlf >= lf && crlf >= cr) return "CRLF";
  return lf >= cr ? "LF" : "CR";
}

export function normalizeEol(text: string, eol: EolStyle): string {
  const sep = eol === "CRLF" ? "\r\n" : eol === "CR" ? "\r" : "\n";
  return text.replace(/\r\n|\r|\n/g, sep);
}

function swap16(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length - (bytes.length % 2));
  for (let i = 0; i < out.length; i += 2) {
    out[i] = bytes[i + 1];
    out[i + 1] = bytes[i];
  }
  return out;
}

/** Decode a complete in-memory file; throws BinaryFileError for binary input. */
export function decodeBytes(bytes: Uint8Array): DecodedText {
  const bomUtf8 = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const bom16le = bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe;
  const bom16be = bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff;
  let encoding: EncodingLabel;
  let text: string;
  let bom = false;
  let invalid = 0;

  if (bomUtf8) {
    encoding = "UTF-8 BOM";
    bom = true;
    try {
      text = utf8Decoder(true).decode(bytes.subarray(3));
    } catch {
      throw new Error("UTF-8 BOM 文件包含非法字节");
    }
  } else if (bom16le || bom16be) {
    encoding = bom16le ? "UTF-16 LE" : "UTF-16 BE";
    bom = true;
    const body = bytes.subarray(2);
    invalid = body.length % 2;
    text = new TextDecoder("utf-16le").decode(bom16le ? body : swap16(body));
  } else {
    if (hasBinaryBytes(bytes, false)) throw new BinaryFileError();
    try {
      encoding = "UTF-8";
      text = utf8Decoder(true).decode(bytes);
    } catch {
      encoding = "GBK";
      text = gbkDecoder().decode(bytes);
      invalid = countInvalid(text);
    }
  }

  if (hasBinaryText(text)) throw new BinaryFileError();
  return { text, encoding, bom, eol: detectEol(text), invalid };
}

/** Strictly decode a UTF-8 byte range; malformed bytes are rejected, not replaced. */
export function decodeUtf8Segment(bytes: Uint8Array): string {
  if (hasBinaryBytes(bytes, false)) throw new BinaryFileError();
  let text: string;
  try {
    text = utf8Decoder(true).decode(bytes);
  } catch {
    throw new Error("仅支持 UTF-8 编码的只读分段日志");
  }
  if (hasBinaryText(text)) throw new BinaryFileError();
  return text;
}

/** Largest exclusive end ≤ limit that does not cut a UTF-8 sequence in half. */
export function utf8Boundary(bytes: Uint8Array, limit: number): number {
  const n = Math.min(limit, bytes.length);
  if (n === 0) return 0;
  let start = n - 1;
  while (start > 0 && (bytes[start] & 0xc0) === 0x80 && n - start < 4) start--;
  const lead = bytes[start];
  const needed = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : lead < 0xf8 ? 4 : 1;
  if (start + needed > n) return start;
  if (n < bytes.length && (bytes[n] & 0xc0) === 0x80) return start;
  return n;
}

/** Encode text for write-back. GBK/UTF-16 sources must be saved as UTF-8 first. */
export function encodeText(text: string, encoding: EncodingLabel, eol: EolStyle): Uint8Array {
  const body = normalizeEol(text, eol);
  if (encoding === "UTF-8" || encoding === "UTF-8 BOM") {
    const utf8 = new TextEncoder().encode(body);
    if (encoding === "UTF-8 BOM") {
      const out = new Uint8Array(utf8.length + 3);
      out.set([0xef, 0xbb, 0xbf]);
      out.set(utf8, 3);
      return out;
    }
    return utf8;
  }
  if (encoding === "UTF-16 LE" || encoding === "UTF-16 BE") {
    const units = new Uint8Array(body.length * 2);
    for (let i = 0; i < body.length; i++) {
      const code = body.charCodeAt(i);
      units[i * 2] = code & 0xff;
      units[i * 2 + 1] = code >>> 8;
    }
    const out = new Uint8Array(units.length + 2);
    out.set(encoding === "UTF-16 LE" ? [0xff, 0xfe] : [0xfe, 0xff]);
    out.set(encoding === "UTF-16 LE" ? units : swap16(units), 2);
    return out;
  }
  throw new Error("非 UTF-8 编码请另存为 UTF-8");
}

/** Save encoding for a given source: only UTF-8 sources may be overwritten. */
export function saveEncoding(source: EncodingLabel, asCopy: boolean): EncodingLabel {
  if (asCopy || source === "GBK" || source === "UTF-16 LE" || source === "UTF-16 BE") return "UTF-8";
  return source;
}

export function canSaveInPlace(source: EncodingLabel | null): boolean {
  return source === null || source === "UTF-8" || source === "UTF-8 BOM";
}
