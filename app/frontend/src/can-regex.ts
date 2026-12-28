/** Shared by the dock, the timing form and the sample preview. */
export const CAN_PATTERN = "^(?<ts_us>[0-9]+) (?<channel>can[0-9]+) (?<extended>STD|EXT) (?<kind>[a-zA-Z]+) (?<id>[0-9A-Fa-f]+)#(?<data>.*)$";
export const CAN_REGEX_HINT = "必填十六进制 id、data。时间可选 ts（秒）、ts_ms、ts_us 或 ts_ns 之一";
export const CAN_REGEX_TITLE = [
  CAN_REGEX_HINT,
  "channel 通道（0–255、can0、vcan0），extended 格式（STD / EXT），kind 类型（classic / fd / remote / error）",
  "fd、brs、esi 可用 0 / 1。远程请求可用 dlc（0–8）。",
  "例如 10000 can0 STD classic 123#AA55",
  CAN_PATTERN,
].join("\n");

export const SNIPPET_LIMIT = 64 * 1024;
export const SNIPPET_TOO_LARGE = "选中内容过长，请缩小选区或使用报文面板解析";

/** Drop one selected line ending, keeping significant padding in fixed-column logs. */
export function snippetLine(text: string): string {
  if (text.length > SNIPPET_LIMIT) throw new Error(SNIPPET_TOO_LARGE);
  const line = text.replace(/(?:\r\n?|\n)$/, "");
  if (!line.trim() || /[\r\n]/.test(line)) throw new Error("请只选中一行报文");
  return line;
}
