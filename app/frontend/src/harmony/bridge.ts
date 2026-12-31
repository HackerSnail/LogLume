//! Typed ArkWeb bridge to `app/harmony/.../Files.ets`. No Tauri IPC is used.
//! The native side owns the document URI, size/mtime checks and staged writes;
//! the Web side only passes bounded base64 chunks.

export const CHUNK = 64 * 1024;
export const EDIT_LIMIT = 4 * 1024 * 1024;
/** Files.ets rejects a single base64 append longer than this. */
export const APPEND_B64_LIMIT = 90_000;
/** 64 KiB base64 = 87,384 chars + padding, safely under APPEND_B64_LIMIT. */
export const STAGE_CHUNK = 48 * 1024;

export interface FileMeta {
  name: string;
  size: number;
}

export interface HarmonyBridge {
  choose(): Promise<string>;
  read(candidate: boolean, offset: number, count: number): Promise<string>;
  accept(): void;
  reset(): void;
  reject(): void;
  begin(size: number): void;
  append(offset: number, data: string): number;
  save(asCopy: boolean, name: string): Promise<string>;
}

declare global {
  interface Window {
    logLumeFiles?: HarmonyBridge;
  }
}

export function getBridge(): HarmonyBridge {
  const bridge = window.logLumeFiles;
  if (
    !bridge || typeof bridge.choose !== "function" || typeof bridge.read !== "function" ||
    typeof bridge.accept !== "function" || typeof bridge.reset !== "function" ||
    typeof bridge.reject !== "function" || typeof bridge.begin !== "function" ||
    typeof bridge.append !== "function" ||
    typeof bridge.save !== "function"
  ) {
    throw new Error("鸿蒙文件桥接不可用，请在 DevEco 工程中打开页面");
  }
  return bridge;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function base64ToBytes(data: string): Uint8Array {
  const binary = atob(data);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Parse the JSON returned by `choose()`; an empty string means user cancel. */
export function parseChooseResult(raw: string): FileMeta | null {
  if (!raw) return null;
  const value: unknown = JSON.parse(raw);
  if (
    !value || typeof value !== "object" ||
    typeof (value as FileMeta).name !== "string" ||
    !Number.isSafeInteger((value as FileMeta).size) ||
    (value as FileMeta).size < 0
  ) {
    throw new Error("选择器返回的文档信息无效");
  }
  return { name: (value as FileMeta).name, size: (value as FileMeta).size };
}

/** Read all bytes of the active (or candidate) document in bounded chunks. */
export async function readAllBytes(
  bridge: HarmonyBridge,
  size: number,
  candidate = false,
): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const count = Math.min(CHUNK, size - offset);
    const bytes = base64ToBytes(await bridge.read(candidate, offset, count));
    if (bytes.length !== count) throw new Error("读取不完整，请重新打开文件");
    out.set(bytes, offset);
    offset += count;
  }
  return out;
}

/** Stage all bytes before the native side touches any user file. */
export function stageBytes(bridge: HarmonyBridge, bytes: Uint8Array): void {
  bridge.begin(bytes.length);
  let offset = 0;
  while (offset < bytes.length) {
    const slice = bytes.subarray(offset, Math.min(offset + STAGE_CHUNK, bytes.length));
    const data = bytesToBase64(slice);
    if (data.length > APPEND_B64_LIMIT) throw new Error("分块编码超出桥接上限");
    const filled = bridge.append(offset, data);
    if (filled !== offset + slice.length) throw new Error("暂存内容校验失败，已中止保存");
    offset += slice.length;
  }
}
