//! Read-only paged view for UTF-8 logs larger than the 4 MiB edit limit.
//! Each page boundary snaps to the lead byte of the UTF-8 character containing
//! the nominal offset, so adjacent pages share a boundary without drift, gaps,
//! overlaps or split characters.

import { base64ToBytes, CHUNK, type HarmonyBridge } from "./bridge";
import { decodeUtf8Segment } from "./encoding";

export const SEGMENT_BYTES = 256 * 1024;

export interface SegmentPage {
  index: number;
  start: number;
  end: number;
  total: number;
  text: string;
  first: boolean;
  last: boolean;
}

export function pageCount(total: number): number {
  return Math.max(1, Math.ceil(total / SEGMENT_BYTES));
}

/** Lead byte of the UTF-8 character containing `nominal` (0 <= nominal <= total). */
export async function boundaryAt(
  bridge: HarmonyBridge,
  total: number,
  nominal: number,
  candidate = false,
): Promise<number> {
  if (nominal <= 0) return 0;
  if (nominal >= total) return total;
  const back = Math.min(3, nominal);
  const bytes = base64ToBytes(await bridge.read(candidate, nominal - back, back + 1));
  let i = back;
  while (i > 0 && (bytes[i] & 0xc0) === 0x80) i--;
  return nominal - back + i;
}

export async function readSegment(
  bridge: HarmonyBridge,
  total: number,
  index: number,
  candidate = false,
): Promise<SegmentPage> {
  const clamped = Math.min(Math.max(index, 0), pageCount(total) - 1);
  const nominalStart = clamped * SEGMENT_BYTES;
  const nominalEnd = Math.min(total, (clamped + 1) * SEGMENT_BYTES);
  const start = await boundaryAt(bridge, total, nominalStart, candidate);
  const end = nominalEnd >= total ? total : await boundaryAt(bridge, total, nominalEnd, candidate);
  const out = new Uint8Array(Math.max(0, end - start));
  let offset = start;
  while (offset < end) {
    const count = Math.min(CHUNK, end - offset);
    const bytes = base64ToBytes(await bridge.read(candidate, offset, count));
    if (bytes.length !== count) throw new Error("分段读取不完整");
    out.set(bytes, offset - start);
    offset += count;
  }
  const hasBom = start === 0 && out.length >= 3 &&
    out[0] === 0xef && out[1] === 0xbb && out[2] === 0xbf;
  return {
    index: clamped, start, end, total,
    text: decodeUtf8Segment(hasBom ? out.subarray(3) : out),
    first: start === 0,
    last: end === total,
  };
}

export async function readLastSegment(
  bridge: HarmonyBridge,
  total: number,
): Promise<SegmentPage> {
  return readSegment(bridge, total, pageCount(total) - 1);
}
