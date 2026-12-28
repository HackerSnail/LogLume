// @vitest-environment jsdom
import { Text } from "@codemirror/state";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openCommandList, type CommandResults } from "./palette-view";
import { symbolSearch } from "./symbol-search";
import { extractSymbols, symbolReader } from "./symbols";

function names(mode: string, ...lines: string[]) {
  return extractSymbols(lines.map((text, i) => ({ text, n: i + 1 })), mode).map(s => s.name);
}

afterEach(() => {
  document.querySelector("dialog")?.dispatchEvent(new Event("cancel"));
  vi.restoreAllMocks();
});

describe("declaration rules", () => {
  it("finds embedded C/C++ types, function macros and qualified methods without collecting control flow", () => {
    expect(names("c", "typedef struct Packet {", "enum class LinkMode : int {", "#define SCALE(x) ((x) * 0.1)",
      "static const uint8_t *read_frame(const Frame *f) {", "bool bus::Port::send(int id) const {",
      "void reset()", "if (send()) {", "return parse(id)", "int callback(int a);", "port.send(id);",
      "auto result = run(x)", "switch (n) {", "float *x = 0;")).toEqual([
      "Packet", "LinkMode", "SCALE", "read_frame", "bus::Port::send", "reset",
    ]);
    expect(names("java", "public final class CanBus {", "private List<Message> load(String path) {",
      "return decode(x);")).toEqual(["CanBus", "load"]);
    expect(names("csharp", "internal sealed class Decoder {", "public static bool Parse(byte id) {")).toEqual(["Decoder", "Parse"]);
  });

  it("recognizes Unicode declarations and additional languages", () => {
    expect(names("python", "class 设备:", "  async def 读数(self): pass")).toEqual(["设备", "读数"]);
    expect(names("javascript", "functionCall(x)", "export function* samples() {}")).toEqual(["samples"]);
    expect(names("tsx", "export default function Panel() {", "export const 电流 = x => x * 0.1",
      "export interface Frame {")).toEqual(["Panel", "电流", "Frame"]);
    expect(names("go", "type Sensor struct {", "func (s *Sensor) Read() int {")).toEqual(["Sensor", "Read"]);
    expect(names("verilog", "module uart_rx (")).toEqual(["uart_rx"]);
    expect(names("shell", "function collect {", "read_logs() {")).toEqual(["collect", "read_logs"]);
    expect(names("powershell", "function Read-CanBus {")).toEqual(["Read-CanBus"]);
    expect(names("lua", "local function pack() end", "function ecu:read()")).toEqual(["pack", "ecu:read"]);
    expect(names("php", "protected static function parse($f) {")).toEqual(["parse"]);
    expect(names("kotlin", "suspend fun runTest() {")).toEqual(["runTest"]);
    expect(names("cmake", "function(ADD_MODULE arg)")).toEqual(["ADD_MODULE"]);
    expect(names("sql", "create or replace view bus.errors as", "CREATE TABLE IF NOT EXISTS sensors(id int)"))
      .toEqual(["bus.errors", "sensors"]);
  });

  it("ignores fenced headings and preserves structured configuration sections", () => {
    expect(names("markdown", "# 标题", "````python", "# comment", "```", "## not yet", "````",
      "~~~", "# skip", "~~~", "    # code", "## 安装")).toEqual(["标题", "安装"]);
    expect(names("toml", "[[can.signals]] # test", "[端口]")).toEqual(["can.signals", "端口"]);
    expect(names("ini", "[CAN1] ; test", "id = 1")).toEqual(["CAN1"]);
    expect(symbolReader("constructor")).toBeUndefined();
    let accessed = false;
    function* none() { accessed = true; yield { n: 1, text: "" }; }
    expect(extractSymbols(none(), "plain")).toEqual([]);
    expect(accessed).toBe(false);
  });
});

describe("asynchronous symbol picker", () => {
  it("searches immutable lines once, offers duplicate names by source line, and keeps the correct jump", async () => {
    const jump = vi.fn();
    const doc = Text.of(["class Bus:", "", "  def run(self):", "    pass", "", "async def run(): pass"]);
    const lines = vi.spyOn(doc, "iterLines");
    const search = symbolSearch(doc, "python", jump)!;
    const signal = new AbortController().signal;
    const all = await search("", signal, vi.fn());
    expect(all.length).toBe(3);
    expect(all.get(0)?.title).toBe("Bus");
    expect((await search("函数", signal, vi.fn())).length).toBe(2);
    expect((await search("RN", signal, vi.fn())).length).toBe(2);
    const selected = await search("#6", signal, vi.fn());
    expect(selected.length).toBe(1);
    selected.get(0)!.run();
    expect(jump).toHaveBeenCalledWith({ line: 6, name: "run", kind: "function" });
    expect(lines).toHaveBeenCalledTimes(1);
    expect(symbolSearch(doc, null, jump)).toBeUndefined();
    expect(symbolSearch(doc, "plugin:local", jump)).toBeUndefined();
  });

  it("can stop between batches and restart with a fresh reader", async () => {
    const doc = Text.of(Array.from({ length: 520 }, (_, n) => "def func" + n + "():"));
    const search = symbolSearch(doc, "python", vi.fn())!;
    const ctl = new AbortController();
    const now = vi.spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(100);
    await expect(search("", ctl.signal, () => ctl.abort())).rejects.toMatchObject({ name: "AbortError" });
    now.mockRestore();
    expect((await search("#518", new AbortController().signal, vi.fn())).get(0)?.title).toBe("func517");
  });

  it("discards stale search completions and releases a pending search on Escape", async () => {
    const answers: ((rows: CommandResults) => void)[] = [];
    const signals: AbortSignal[] = [];
    openCommandList("符号", [], "symbols", {
      search: (_q, signal) => new Promise(resolve => { signals.push(signal); answers.push(resolve); }),
    });
    const field = document.querySelector("input")!;
    const type = (value: string) => { field.value = value; field.dispatchEvent(new Event("input")); };
    const result = (title: string) => ({ length: 1, get: () => ({ title, id: title, run: vi.fn() }) });
    type("later");
    expect(signals[0].aborted).toBe(true);
    answers[1](result("later"));
    answers[0](result("earlier"));
    await Promise.resolve();
    expect(document.querySelector(".palette-title")?.textContent).toBe("later");
    expect(field.hasAttribute("aria-busy")).toBe(false);
    type("final");
    expect(document.querySelector(".palette-row")).toBeNull();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(signals[2].aborted).toBe(true);
    answers[2](result("ignored"));
    await Promise.resolve();
    expect(document.querySelector("dialog")).toBeNull();
  });
});
