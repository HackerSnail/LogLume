import { save } from "@tauri-apps/plugin-dialog";
import { call, type ParserColumn, type ParserRow } from "./ipc";
import { type ParserResult, selectedRows } from "./parser-results";

export type ParserFormat = "csv" | "tsv" | "jsonl";
export interface ParserSource { docId: number; revision: number; name: string }
export type TableSource = { kind: "document"; docId: number; revision: number } | { kind: "blf"; path: string };
export type WriteProgress = (done: number, committing: boolean) => void;
const ROW_LIMIT = 2048;
const BATCH_LIMIT = 512 * 1024;

interface TableExport {
  source: TableSource;
  columns: readonly ParserColumn[];
  format: ParserFormat;
  count: number;
  trace?: boolean;
  defaultPath: string;
  batches: Iterable<ParserRow[]>;
}

export function* rowBatches(records: Iterable<ParserRow>, width: number): Generator<ParserRow[]> {
  let rows: ParserRow[] = [];
  let size = 0;
  for (const row of records) {
    if (rows.length === ROW_LIMIT || size >= BATCH_LIMIT) {
      yield rows;
      rows = [];
      size = 0;
    }
    // New fields can first appear after earlier batches have arrived.
    // Fill only those missing trailing cells, without mutating the grid.
    const missing = width - row.cells.length;
    rows.push(missing > 0 ? { line: row.line, cells: [...row.cells, ...Array<string>(missing).fill("")] } : row);
    for (const cell of row.cells) size += cell.length;
  }
  if (rows.length) yield rows;
}

export function exportBatches(result: ParserResult): Generator<ParserRow[]> {
  return rowBatches(selectedRows(result), result.columns.length);
}

export function exportParser(
  result: ParserResult, source: ParserSource, format: ParserFormat,
  signal: AbortSignal, progress: WriteProgress,
): Promise<number | null> {
  const { docId, revision, name } = source;
  return exportTable({
    source: { kind: "document", docId, revision }, format,
    defaultPath: `${name}-解析结果.${format}`, columns: result.columns,
    count: result.markedCount || (result.order?.length ?? result.rows.length),
    batches: exportBatches(result),
  }, signal, progress);
}

/** Backpressure: never serialize the entire result, nor start another IPC
 * write before the shell acknowledges the exact cumulative row count. */
export async function exportTable(
  table: TableExport, signal: AbortSignal, progress: WriteProgress,
): Promise<number | null> {
  signal.throwIfAborted();
  const { defaultPath, batches, ...request } = table;
  const { format, count } = request;
  const target = await save({ defaultPath, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
  if (!target) return null;
  signal.throwIfAborted();
  const id = await call<number>("parser_export_begin", { request: { ...request, target } });
  let completed = false;
  try {
    let offset = 0;
    signal.throwIfAborted();
    for (const rows of batches) {
      signal.throwIfAborted();
      const written = await call<number>("parser_export_rows", { id, offset, rows });
      offset += rows.length;
      if (written !== offset) throw new Error("解析结果批次不完整，已停止导出");
      signal.throwIfAborted();
      progress(written, false);
      signal.throwIfAborted();
    }
    if (offset !== count) throw new Error("待导出行数发生变化，已停止导出");
    progress(offset, true);
    signal.throwIfAborted();
    const written = await call<number>("parser_export_finish", { id });
    completed = true;
    return written;
  } finally {
    if (!completed) await call<void>("parser_export_abort", { id }).catch(() => {});
  }
}
