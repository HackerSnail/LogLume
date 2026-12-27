/** Ctrl+G targets are 1-based. A percentage spans both endpoints, so
 * 0% and 100% work the same for a single line and for a huge log. */
export interface JumpTarget {
  line: number;
  column: number;
}

export function parseJump(value: string, current: number, total: number, allowColumn = true): JumpTarget | null {
  if (!Number.isSafeInteger(total) || total < 1) return null;
  const text = value.trim().replace("：", ":").replace("％", "%");
  let line: number;
  let column = 1;
  if (/^(?:end|末行|尾行)$/i.test(text)) line = total;
  else if (/^[+-]\d+$/.test(text)) line = current + Number(text);
  else if (/^\d+(?:\.\d+)?%$/.test(text)) {
    const percent = Number(text.slice(0, -1));
    if (percent > 100) return null;
    line = 1 + Math.round((total - 1) * (percent / 100));
  } else {
    const match = /^(\d+)(?::(\d+))?$/.exec(text);
    if (!match || (!allowColumn && match[2])) return null;
    line = Number(match[1]);
    column = Number(match[2] ?? 1);
  }
  return Number.isSafeInteger(line) && line >= 1 && line <= total &&
    Number.isSafeInteger(column) && column >= 1 ? { line, column } : null;
}

/** UTF-16 columns agree with the editor status bar. Stay off the middle of
 * a surrogate pair when the requested column falls inside a character. */
export function columnOffset(text: string, column: number): number {
  const offset = Math.min(text.length, Math.max(0, column - 1));
  return offset > 0 && /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) &&
    /[\uDC00-\uDFFF]/.test(text.charAt(offset)) ? offset - 1 : offset;
}
