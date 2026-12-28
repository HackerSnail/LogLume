import { afterEach, describe, expect, it, vi } from "vitest";
import type { StringStream } from "@codemirror/language";
import { autoModeId, autoModeIdForPath, pluginParser, refreshSyntax, registerPluginLanguages, selectedSyntax } from "./syntax-catalog";
import { reportText } from "./syntax-report";

const plugin = {
  id: "ecu", name: "设备日志", extensions: ["eculog", "js"], keywords: ["CAN", "CAN-FD", "CAN-FD-BUS", "告警", "温度", "OK"],
  rules: [{ regex: "0x[0-9A-F]+", tag: "number" }], lineComment: "//",
};

afterEach(() => { registerPluginLanguages([]); });

describe("syntax plugin reload", () => {
  it("recognizes Unicode words, full compound keywords and comments with exact boundaries", () => {
    registerPluginLanguages([plugin]);
    const parser = pluginParser("plugin:ecu")!;
    const string = "🔧 告警 0xFF CAN-FD-BUS 温度值 CAN-FD2 CAN-FD OK // 告警";
    const stream = {
      string, pos: 0,
      eatSpace() { if (this.string[this.pos] !== " ") return false; this.pos++; return true; },
      skipToEnd() { this.pos = string.length; },
    };
    const tokens = [];
    while (stream.pos < string.length) {
      const start = stream.pos;
      const tag = parser.token(stream as unknown as StringStream, null);
      expect(stream.pos).toBeGreaterThan(start);
      if (tag) tokens.push([string.slice(start, stream.pos), tag]);
    }
    expect(tokens).toEqual([
      ["告警", "keyword"], ["0xFF", "number"], ["CAN-FD-BUS", "keyword"], ["CAN", "keyword"],
      ["CAN-FD", "keyword"], ["OK", "keyword"], ["// 告警", "comment"],
    ]);
  });

  it("honors manual preferences and avoids rebuilding unchanged builtins", () => {
    registerPluginLanguages([plugin]);
    const editor = { currentMode: () => "javascript" as const, setMode: vi.fn() };
    expect(refreshSyntax(editor, "a.js")).toBe(false);
    expect(editor.setMode).not.toHaveBeenCalled();
    expect(selectedSyntax("a.eculog")).toBe("plugin:ecu");
    expect(selectedSyntax("a.eculog", "plain")).toBeNull();
    expect(selectedSyntax("a.eculog", "python")).toBe("python");
    expect(selectedSyntax("a.js", "plugin:missing")).toBeNull();
    expect(selectedSyntax("a.js", "plugin:ecu")).toBe("plugin:ecu");
    expect(autoModeId("constructor")).toBeNull();
    expect(autoModeIdForPath("constructor")).toBeNull();
    expect(autoModeIdForPath("file.__proto__")).toBeNull();
  });

  it("lists extension priority and issues without copying manifest bodies", () => {
    registerPluginLanguages([plugin]);
    const report = reportText({ directory: "test-dir", plugins: [plugin], problems: ["bad.json 文件无效"], refreshed: 3 });
    expect(report).toContain("test-dir");
    expect(report).toContain(".eculog、.js（需手动选择）");
    expect(report).toContain("更新 3 个文档");
    expect(report).toContain("bad.json 文件无效");
    expect(report).not.toContain("CAN-FD");
  });
});
