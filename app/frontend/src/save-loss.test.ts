import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import { lossSummary, planPlaceholders } from "./save-loss";

function info(count: number, characters: string) {
  return { count, characters, utf8Confirmation: "v" };
}

describe("lossy save preview and placeholder planning", () => {
  it("names invisible characters safely and selects the entire first scalar", () => {
    const text = "a\n中🚘\u202e";
    const loss = info(2, "🚘\u202e");
    const report = lossSummary(Text.of(text.split("\n")), text, loss);
    expect(text.slice(report.from, report.to)).toBe("🚘");
    expect(report.description).toContain("第 2 行第 2 列");
    expect(report.description).toContain("U+1F698");
    expect(report.description).toContain("U+202E");
    expect(report.description).not.toContain("\u202e");
    expect(() => lossSummary(Text.of(["x"]), "x", loss)).toThrow("不一致");
  });

  it("handles metacharacters, surrogate pairs and ordinary question marks", () => {
    const text = "a]💧🔧^\\-\n???💧";
    const set = planPlaceholders(text, info(7, "💧🔧]^-\\"));
    const doc = Text.of(text.split("\n"));
    const next = set.apply(doc);
    expect(next.toString()).toBe("a??????\n????");
    expect(set.invert(doc).apply(next).eq(doc)).toBe(true);
    expect(() => planPlaceholders(text, info(999, "💧"))).toThrow("不一致");
  });

  it("coalesces a dense stream without crossing selections or bookmarks", () => {
    const text = "💧AB\n".repeat(25_000);
    const doc = Text.of(text.split("\n"));
    const cuts = [3, 8, 12000, 45000, text.length - 1];
    const changes = planPlaceholders(text, info(25_000, "💧"), cuts);
    const saved = changes.apply(doc);
    expect(saved.toString()).toBe("?AB\n".repeat(25_000));
    let runs = 0;
    changes.iterChanges(() => { runs++; }, true);
    expect(runs).toBeLessThan(20);
    const inverse = changes.invert(doc);
    for (const pos of cuts) {
      const dest = changes.mapPos(pos, 1);
      expect(dest).toBe(text.slice(0, pos).replaceAll("💧", "?").length);
      expect(inverse.mapPos(dest, 1)).toBe(pos);
    }
  });

  it("handles large distinct sets without building a gigantic regular expression", () => {
    const letters = Array.from({ length: 1024 }, (_, i) => String.fromCodePoint(0x20000 + i)).join("");
    const text = letters + "保持" + letters;
    const changes = planPlaceholders(text, info(2048, letters));
    expect(changes.apply(Text.of([text])).toString()).toBe("?".repeat(1024) + "保持" + "?".repeat(1024));
  });
});
