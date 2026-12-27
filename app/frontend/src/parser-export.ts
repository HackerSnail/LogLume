import { save } from "@tauri-apps/plugin-dialog";
import { call, type ParserRow } from "./ipc";
import { type ParserResult, selectedRows } from "./parser-results";

export type ParserFormat = "csv" | "tsv" | "jsonl";
export interface ParserSource { docId: number; revision: number; name: string }
export type WriteProgress = (done: number, committing: boolean) => void;
const ROW_LIMIT = 2048;
const BATCH_LIMIT = 512 * 1024;

export function* exportBatches(result: ParserResult): Generator<ParserRow[]> {
  let rows: ParserRow[] = [];
  let size = 0;
  for (const row of selectedRows(result)) {
    if (rows.length === ROW_LIMIT || size >= BATCH_LIMIT) {
      yield rows;
      rows = [];
      size = 0;
    }
    // New fields can first appear after earlier batches have arrived.
    // Fill only those missing trailing cells, without mutating the grid.
    const missing = result.columns.length - row.cells.length;
    rows.push(missing > 0 ? { line: row.line, cells: [...row.cells, ...Array<string>(missing).fill("")] } : row);
    for (const cell of row.cells) size += cell.length;
  }
  if (rows.length) yield rows;
}

/** Backpressure: never serialize the entire result, nor start another IPC
 * write before the shell acknowledges the exact cumulative row count. */
export async function exportParser(
  result: ParserResult, source: ParserSource, format: ParserFormat,
  signal: AbortSignal, progress: WriteProgress,
): Promise<number | null> {
  signal.throwIfAborted();
  const { docId, revision, name } = source;
  const count = result.markedCount || (result.order?.length ?? result.rows.length);
  const target = await save({ defaultPath: `${name}-解析结果.${format}`,
    filters: [{ name: format.toUpperCase(), extensions: [format] }] });
  if (!target) return null;
  signal.throwIfAborted();
  const id = await call<number>("parser_export_begin", { request: {
    docId, revision, columns: result.columns, format, count, target,
  } });
  let completed = false;
  try {
    let offset = 0;
    for (const rows of exportBatches(result)) {
      signal.throwIfAborted();
      const written = await call<number>("parser_export_rows", { id, offset, rows });
      offset += rows.length;
      if (written !== offset) throw new Error("解析结果批次不完整，已停止导出");
      progress(written, false);
    }
    signal.throwIfAborted();
    if (offset !== count) throw new Error("待导出行数发生变化，已停止导出");
    progress(offset, true);
    const written = await call<number>("parser_export_finish", { id });
    completed = true;
    return written;
  } finally {
    if (!completed) await call<void>("parser_export_abort", { id }).catch(() => {});
  }
}
