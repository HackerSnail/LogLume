import type { DbcInfo } from "./ipc";
import { frameDefinition, physicalBounds, readSignals } from "./dbc-model";
import { frameAt } from "./can-trace-data";
import type { TraceRange } from "./can-trace-export";

interface DeclaredRange {
  lower: string;
  upper: string;
  line: number;
  constant: boolean;
}

/** Read only when the check is opened. Putting this metadata on each decoded
 * frame would duplicate the same declaration across a large capture. */
export async function declaredSignal(info: DbcInfo, range: Pick<TraceRange, "group" | "field">) {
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
  return s;
}

export async function declaredRange(info: DbcInfo, range: TraceRange): Promise<DeclaredRange> {
  return physicalBounds(await declaredSignal(info, range));
}
