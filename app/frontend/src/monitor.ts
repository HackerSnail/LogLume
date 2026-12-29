import type { MonitorMode } from "./session";

export interface TailState {
  on: boolean;
  paused: boolean;
}

export function tailState(mode?: MonitorMode): TailState {
  return { on: mode === "follow" || mode === "paused", paused: mode === "paused" };
}

/** Only explicitly monitored tabs opt in to the read-only view across
 * truncation and session restore. Remember a pause as a source position. */
export function monitorMode(enabled?: boolean, state?: TailState): MonitorMode | undefined {
  if (!enabled) return;
  return !state?.on ? "browse" : state.paused ? "paused" : "follow";
}

export function monitorTitle(active: boolean): string {
  return active ? "结束日志监控" : "监控当前日志尾部";
}
