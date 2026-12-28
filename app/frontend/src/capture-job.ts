import type { MatchIndex } from "./find-index";
import type { HitRanges } from "./find-output";
import { runTextJob } from "./text-job";
import { captureInputs, type CaptureRequest, type CaptureResult, type CaptureSource } from "./find-capture";
import CaptureWorker from "./find-capture.worker?worker&inline";

export function captureJob(source: CaptureSource, hits: MatchIndex, ranges: HitRanges,
  template: string, unique: boolean, preview: boolean, signal: AbortSignal,
  progress: (sent: number, total: number) => void): Promise<CaptureResult> {
  signal.throwIfAborted();
  const inputs = captureInputs(source.inputs, hits, ranges, preview);
  return runTextJob<CaptureRequest, CaptureResult>(() => new CaptureWorker(), inputs, {
    options: source.options, index: hits.snapshot(), ranges, template, unique, preview,
  }, signal, progress);
}
