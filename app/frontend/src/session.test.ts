import { describe, expect, it } from "vitest";
import {
  ClosedFiles,
  normalizeSession,
  parseSession,
  serializeSession,
  SESSION_DOCS_MAX,
} from "./session";

describe("normalizeSession", () => {
  it("dedupes in order, drops empties, caps at 50", () => {
    const paths = ["a.log", "b.log", "a.log", "", "c.log"];
    const s = normalizeSession({ paths, active: "b.log" });
    expect(s.paths).toEqual(["a.log", "b.log", "c.log"]);
    expect(s.active).toBe("b.log");

    const many = Array.from({ length: SESSION_DOCS_MAX + 10 }, (_, i) => `f${i}.log`);
    expect(normalizeSession({ paths: many, active: null }).paths).toHaveLength(SESSION_DOCS_MAX);
  });

  it("keeps unsaved buffers out of disk sessions even in older storage", () => {
    const draft = "untitled://id/a.txt";
    const raw = { paths: [draft, "/logs/file.log"], active: draft };
    expect(parseSession(serializeSession(raw))).toEqual({ paths: ["/logs/file.log"], active: null });
  });

  it("nulls an active path that is not open", () => {
    const s = normalizeSession({ paths: ["a.log"], active: "ghost.log" });
    expect(s.active).toBeNull();
  });
});

describe("parseSession", () => {
  it("returns an empty session for null/corrupt input", () => {
    expect(parseSession(null)).toEqual({ paths: [], active: null });
    expect(parseSession("{oops")).toEqual({ paths: [], active: null });
    expect(parseSession("42")).toEqual({ paths: [], active: null });
    expect(parseSession(JSON.stringify({ paths: "nope", active: 1 }))).toEqual({
      paths: [],
      active: null,
    });
  });

  it("round-trips through serialize", () => {
    const s = { paths: ["a.log", "b.log"], active: "b.log" };
    expect(parseSession(serializeSession(s))).toEqual(s);
  });
});

describe("saved source locations", () => {
  it("keeps coordinates and manual options for open files without retaining content", () => {
    const loc = { path: "one", line: 1234, column: 56, syntax: "cpp", encoding: "UTF-16 BE" };
    const saved = {
      paths: ["one", "two", "untitled://id/tmp"], active: "one",
      locations: [
        { ...loc, text: "never persist", selection: "1234" },
        { ...loc, line: 1 },
        { ...loc, path: "two", encoding: "unsupported", syntax: "auto" },
        { ...loc, path: "untitled://id/tmp" }, { ...loc, path: "gone" },
      ],
    };
    const json = serializeSession(saved);
    expect(json).not.toContain("never persist");
    expect(json).not.toContain("untitled");
    expect(parseSession(json)).toEqual({
      paths: ["one", "two"], active: "one",
      locations: [loc, { path: "two", line: 1234, column: 56 }],
    });
  });

  it("skips bad locations without losing valid paths or the active file at the cap", () => {
    const paths = Array.from({ length: 80 }, (_, i) => String(i));
    const s = parseSession(JSON.stringify({
      paths, active: "62",
      locations: [null, {}, "file", { path: "1", line: -1, column: 2 }, { path: "2", line: 1, column: 1.4 }],
    }));
    expect(s.locations).toBeUndefined();
    expect(s.paths).toHaveLength(SESSION_DOCS_MAX);
    expect(s.paths.slice(-1)).toEqual(["62"]);
    expect(s.active).toEqual("62");
  });

  it("keeps the last 20 closed disk files, deduplicates and forgets manual reopens", () => {
    const closed = new ClosedFiles();
    const place = { path: "D:/data/车辆.csv", line: 41, column: 17 };
    closed.remember({ ...place, path: "untitled://abc/log" }, 0);
    expect(closed.last).toBeUndefined();
    for (let i = 0; i < 21; i++) closed.remember({ ...place, path: String(i) }, i);
    closed.remember(place, 4);
    closed.remember({ ...place, column: 25 }, 7);
    expect(closed.pop()).toEqual({ ...place, column: 25, index: 7 });
    expect(closed.pop()?.path).toBe("20");
    for (let i = 19; i >= 2; i--) expect(closed.pop()?.path).toBe(String(i));
    expect(closed.pop()).toBeUndefined();
    closed.remember(place, 5);
    closed.forget("D:\\data\\车辆.csv");
    expect(closed.last).toBeUndefined();
    closed.remember(place, 3);
    closed.clear();
    expect(closed.pop()).toBeUndefined();
  });
});
