import { hexByte } from "./dbc-trial-model";

export interface ByteChange {
  index: number;
  before?: number;
  after?: number;
  bits: number[];
}

/** Missing bytes have no bit values, even when the other byte happens to be 00. */
export function byteChanges(base: number[], data: number[]): ByteChange[] {
  const changes: ByteChange[] = [];
  for (let index = 0; index < Math.max(base.length, data.length); index++) {
    const before = base[index], after = data[index];
    if (before === after) continue;
    const bits: number[] = [];
    if (before !== undefined && after !== undefined) {
      for (let b = 7; b >= 0; b--) if ((before ^ after) & (1 << b)) bits.push(b);
    }
    changes.push({ index, before, after, bits });
  }
  return changes;
}

export function changeSummary(changes: ByteChange[]): string {
  if (!changes.length) return "无变化";
  let added = 0, removed = 0, bits = 0;
  for (const c of changes) {
    if (c.before === undefined) added++;
    if (c.after === undefined) removed++;
    bits += c.bits.length;
  }
  return [bits && `改 ${changes.length - added - removed} 字节 / ${bits} 位`,
    added && `新增 ${added} 字节`, removed && `缺少 ${removed} 字节`].filter(Boolean).join(" · ");
}

export function changesTsv(changes: ByteChange[]): string {
  const header = "字节序号\t变化\t基准 HEX\t当前 HEX\t异或 HEX\t变化位 (7–0)\tDBC 位号";
  const hex = (v?: number) => v === undefined ? "" : "0x" + hexByte(v);
  return [header, ...changes.map(({ index, before, after, bits }) => [
    index, before === undefined ? "新增" : after === undefined ? "缺少" : "修改",
    hex(before), hex(after), before === undefined || after === undefined ? "" : hex(before ^ after),
    bits.join(" "), bits.map(b => index * 8 + b).join(" "),
  ].join("\t"))].join("\r\n");
}
