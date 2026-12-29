import type { DbcInfo } from "./ipc";
import { frameDefinition, readSignals } from "./dbc-model";
import { compareDecimal, decimal } from "./decimal";
import { frameAt } from "./can-trace-data";
import type { TraceRange } from "./can-trace-export";
import { readLimits } from "./can-limits";

interface DeclaredRange {
  lower: string;
  upper: string;
  line: number;
  constant: boolean;
}

/** Read only when the check is opened. Putting this metadata on each decoded
 * frame would duplicate the same declaration across a large capture. */
export async function declaredRange(info: DbcInfo, range: TraceRange): Promise<DeclaredRange> {
  const { group, field } = range;
  const pos = field.signal;
  const target = frameDefinition(info, frameAt(group, 0), pos);
  const mismatch = "DBC 定义与当前信号不匹配，请重新解析";
  if (!target || pos === undefined) throw new Error(mismatch);
  const page = await readSignals(info.dbcId, { message: target.message, offset: pos, text: "", category: "all" });
  const s = page.rows[0];
  if (s?.position !== pos || s.message !== target.message || s.unit !== field.unit || s.name !== field.signalName) {
    throw new Error(mismatch);
  }
  // Keep the original text, including trailing zeroes and exponent notation.
  // Refuse bounds which would silently change when converted to a physical reading.
  const lower = s.minimum.trim(), upper = s.maximum.trim();
  const a = decimal(lower), b = decimal(upper);
  const at = `DBC 第 ${s.line} 行`;
  if (!a || !b) throw new Error(at + "的限值不是有效十进制数");
  const order = compareDecimal(a, b);
  if (order > 0) throw new Error(at + "的下限高于上限");
  const limits = readLimits(lower, upper);
  const min = decimal(String(limits.lower)), max = decimal(String(limits.upper));
  if (!min || !max || compareDecimal(a, min) || compareDecimal(b, max)) {
    throw new Error(at + "的限值超出物理读数精度");
  }
  return { lower, upper, line: s.line, constant: order === 0 };
}
