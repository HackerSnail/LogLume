//! Document open/save state machine over the Harmony bridge. Pure logic so the
//! encoding, cancel and read-only rules can be unit tested without ArkWeb.

import {
  base64ToBytes, EDIT_LIMIT, parseChooseResult, readAllBytes, stageBytes,
  type HarmonyBridge,
} from "./bridge";
import {
  canSaveInPlace, decodeBytes, encodeText, hasBinaryText,
  saveEncoding, type EolStyle, type EncodingLabel,
} from "./encoding";
import { readSegment, type SegmentPage } from "./segments";

export type DocMode = "edit" | "segment";

export interface HarmonyDoc {
  name: string;
  size: number;
  encoding: EncodingLabel;
  bom: boolean;
  eol: EolStyle;
  mode: DocMode;
  text: string;
  dirty: boolean;
}

export interface OpenResult {
  doc?: HarmonyDoc;
  firstSegment?: SegmentPage;
  canceled: boolean;
}

export interface SaveResult {
  doc?: HarmonyDoc;
  canceled: boolean;
}

export function newDraft(name = "未命名.txt"): HarmonyDoc {
  return {
    name, size: 0, encoding: "UTF-8", bom: false, eol: "LF",
    mode: "edit", text: "", dirty: false,
  };
}

/** Open the document selected by the system picker. */
export async function openFile(bridge: HarmonyBridge): Promise<OpenResult> {
  const meta = parseChooseResult(await bridge.choose());
  if (!meta) return { canceled: true };

  try {
    let bom = false;
    if (meta.size > EDIT_LIMIT) {
      // Only UTF-8 logs are supported in read-only segmented mode.
      const firstSegment = await readSegment(bridge, meta.size, 0, true);
      const probe = await bridge.read(true, 0, Math.min(64 * 1024, meta.size));
      const raw = base64ToBytes(probe);
      bom = raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf;
      const sample = firstSegment.text;
      if (hasBinaryText(sample)) throw new Error("二进制文件");
      bridge.accept();
      return {
        canceled: false,
        firstSegment,
        doc: {
          name: meta.name, size: meta.size, encoding: "UTF-8", bom, eol: "LF",
          mode: "segment", text: firstSegment.text, dirty: false,
        },
      };
    } else {
      const bytes = await readAllBytes(bridge, meta.size, true);
      const decoded = decodeBytes(bytes);
      bridge.accept();
      return {
        canceled: false,
        doc: {
          name: meta.name, size: meta.size, encoding: decoded.encoding, bom: decoded.bom,
          eol: decoded.eol, mode: "edit", text: decoded.text, dirty: false,
        },
      };
    }
    throw new Error("无法打开候选文件");
  } catch (error) {
    bridge.reject();
    if (error instanceof Error && error.name === "BinaryFileError") throw error;
    if (meta.size > EDIT_LIMIT) {
      throw new Error("超过 4 MiB 的文件仅支持 UTF-8 只读分段浏览，或先转换为 UTF-8");
    }
    throw error;
  }
}

/** Save in place (UTF-8 sources only) or explicitly Save As UTF-8. */
export async function saveFile(
  bridge: HarmonyBridge,
  doc: HarmonyDoc,
  text: string,
  asCopy: boolean,
): Promise<SaveResult> {
  if (doc.mode === "segment") throw new Error("只读分段不能保存回原文件");
  if (!asCopy && !canSaveInPlace(doc.encoding)) {
    throw new Error("非 UTF-8 来源请另存为 UTF-8，禁止静默覆盖原文件");
  }
  const target = saveEncoding(doc.encoding, asCopy);
  const bytes = encodeText(text, target, doc.eol);
  if (bytes.length > EDIT_LIMIT) throw new Error("内容超过 4 MiB 编辑上限，请缩短后另存");
  stageBytes(bridge, bytes);
  const name = await bridge.save(asCopy, doc.name);
  if (!name) return { canceled: true };
  return {
    canceled: false,
    doc: {
      ...doc, name, size: bytes.length, encoding: target,
      bom: target === "UTF-8 BOM", dirty: false,
    },
  };
}

const DRAFT_KEY = "lumelog.harmony.draft";

export interface SavedDraft {
  name: string;
  text: string;
  encoding: EncodingLabel;
  eol: EolStyle;
  at: number;
}

export function writeDraft(draft: SavedDraft): void {
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
  } catch {
    // Storage quota or disabled domStorage: editing continues in memory.
  }
}

export function readDraft(): SavedDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object") return null;
    const d = value as SavedDraft;
    if (typeof d.text !== "string" || typeof d.name !== "string" ||
      typeof d.eol !== "string" || typeof d.encoding !== "string" || !Number.isFinite(d.at)) {
      return null;
    }
    return d;
  } catch {
    return null;
  }
}

export function clearDraft(): void {
  try { localStorage.removeItem(DRAFT_KEY); } catch { /* ignore */ }
}
