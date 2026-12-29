// Shared by the small startup path and the lazy alert panel. Session data
// may contain a preset identifier, never its pattern, preview or name.
export const ALERT_PRESET_KEY = "lumelog.alert-presets.v1";

export function userAlertId(id: unknown): id is string {
  return typeof id === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id);
}

export function alertId(id: unknown): id is string {
  return userAlertId(id) || id === "sample-timeout" || id === "sample-bus" || id === "sample-restart";
}
