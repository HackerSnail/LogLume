import { describe, expect, it, vi } from "vitest";
import { Text } from "@codemirror/state";
import { docLinesAt } from "./ipc";
import { examples, PATTERN_STORE, RuleBook, readTrial, trialLines, type TrialSource } from "./pattern-rules";

vi.mock("./ipc", () => ({ docLinesAt: vi.fn() }));
function store(version: string | null = null) {
  return {
    getItem: vi.fn(() => version),
    setItem: vi.fn((_: string, value: string) => { version = value; }),
  };
}
function source(rows: string[], disk = false): TrialSource {
  return { name: "input.log", id: 10, cursor: 3, current: () => true,
    doc: disk ? undefined : Text.of(rows), available: () => ({ lines: rows.length, indexing: disk }) };
}

describe("regex rule storage", () => {
  it("persists only the three allowed properties, including after replacement", () => {
    const storage = store();
    const book = new RuleBook(storage);
    book.save(examples[0]);
    expect(storage.setItem).toHaveBeenCalledWith(PATTERN_STORE, expect.any(String));
    expect(book.rules).toEqual([{ name: examples[0].name, pattern: examples[0].pattern, ignoreCase: false }]);
    expect(storage.getItem()).not.toContain(examples[0].sample.split("\n")[0]);
    book.save({ ...examples[0], ignoreCase: true });
    expect(new RuleBook(storage).rules).toEqual([{ ...book.rules[0], ignoreCase: true }]);
    book.remove(examples[0].name);
    expect(new RuleBook(storage).rules).toEqual([]);
  });

  it("does not overwrite invalid or concurrently edited lists", () => {
    for (const raw of ["{}", "broken", '[{"name":"x"}]', JSON.stringify([examples[1],examples[1]])]) {
      const storage = store(raw);
      expect(() => new RuleBook(storage)).toThrow();
      expect(storage.setItem).not.toHaveBeenCalled();
    }
    const storage = store();
    const a = new RuleBook(storage);
    const b = new RuleBook(storage);
    a.save(examples[0]);
    expect(() => b.save(examples[1])).toThrow(/变化/);
    expect(new RuleBook(storage).rules).toEqual(a.rules);
    storage.setItem.mockImplementation(() => { throw new Error("quota"); });
    expect(() => a.remove(examples[0].name)).toThrow("quota");
    expect(a.rules).toHaveLength(1);
  });

  it("bounds rule names, pattern bytes and the number of rules", () => {
    const book = new RuleBook(store());
    for (const name of ["", " aa", "a\tb", "x".repeat(49)]) {
      expect(() => book.save({ ...examples[0], name })).toThrow();
    }
    for (const pattern of ["", "a\nb", "🚗".repeat(2049)]) {
      expect(() => book.save({ ...examples[0], pattern })).toThrow();
    }
    for (let i = 0; i < 32; i++) book.save({ ...examples[0], name: String(i) });
    expect(() => book.save(examples[0])).toThrow(/32/);
    book.save({ ...examples[1], name: "0" });
    expect(book.rules[0].pattern).toBe(examples[1].pattern);
  });
});

describe("local pattern trial input", () => {
  it("bounds manual input by UTF-8 bytes and normalizes physical records", () => {
    expect(trialLines("a\r\n b \r\r\n")).toEqual(["a", " b ", ""]);
    expect(trialLines("")).toEqual([]);
    expect(trialLines("a\n".repeat(12))).toHaveLength(12);
    expect(() => trialLines("a\n".repeat(13))).toThrow(/12/);
    expect(() => trialLines("🚗".repeat(16385))).toThrow(/64/);
  });

  it("uses immutable editor lines and omits final caret-only and over-budget rows", async () => {
    const s = source(["header"," 01","🚗",""]);
    expect(await readTrial(s, 2)).toEqual([" 01","🚗"]);
    await expect(readTrial(s, 4)).rejects.toThrow(/没有/);
    const big = source(["first","x".repeat(67000),"last"]);
    expect(await readTrial(big, 1)).toEqual(["first"]);
    await expect(readTrial(big, 2)).rejects.toThrow(/64/);
    expect(await readTrial(source(Array(24).fill("x")), 8)).toHaveLength(12);
    expect(docLinesAt).not.toHaveBeenCalled();
  });

  it("rejects pending, clipped and undecodable samples instead of matching prefixes", async () => {
    const disk = source(["",""], true);
    await expect(readTrial(disk, 3)).rejects.toThrow(/索引/);
    vi.mocked(docLinesAt).mockResolvedValueOnce({ lines: [{ index: 1, text: "a", sourceBytes: 400000 }], invalidCount: 0 });
    await expect(readTrial(disk, 2)).rejects.toThrow(/64/);
    vi.mocked(docLinesAt).mockResolvedValueOnce({ lines: [{ index: 1, text: "a"}], invalidCount: 1 });
    await expect(readTrial(disk, 2)).rejects.toThrow(/编码/);
    vi.mocked(docLinesAt).mockResolvedValueOnce({ lines: [{ index: 1, text: "b"}], invalidCount: 0 });
    expect(await readTrial(disk, 2)).toEqual(["b"]);
    expect(docLinesAt).toHaveBeenCalledWith(10,[1]);
  });
});
