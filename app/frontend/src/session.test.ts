import { describe, expect, it } from "vitest";
import {
  ClosedFiles,
  normalizeSession,
  parseSession,
  serializeSession,
  SESSION_DOCS_MAX,
  StartupPlan,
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

  it("reserves space for the active file and opted-in logs and retains their tab order", () => {
    const paths = Array.from({ length: 60 }, (_, i) => `log${i}`);
    const loc = { monitor: "paused" as const, alertPreset: "sample-timeout", line: 1, column: 1 };
    const locations = [{ ...loc, path: "log58" }, { ...loc, path: "log59" }, { ...loc, path: "log48", monitor: undefined },
      { ...loc, path: "log50", alertPreset: "invalid" }];
    const saved = parseSession(serializeSession({ paths, active: "log55", locations }));
    expect(saved.paths).toEqual([...paths.slice(0, 47), "log55", "log58", "log59"]);
    expect(saved.locations).toEqual(locations.slice(0, 2));
    expect(saved.active).toBe("log55");
  });

  it("keeps the active file even when every slot is requested for an alert", () => {
    const paths = Array.from({ length: 56 }, (_, i) => `log${i}`);
    const locations = paths.map(path => ({ path, line: 3, column: 1, monitor: "follow" as const, alertPreset: "sample-bus" }));
    const saved = normalizeSession({ paths, locations, active: "log55" });
    expect(saved.paths).toEqual([...paths.slice(0, 49), "log55"]);
    expect(saved.locations?.map(place => place.path)).toEqual(saved.paths);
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

describe("startup order", () => {
  const paths = ["a", "b", "c", "d", "e"];
  function mount(plan: StartupPlan, missing: string[] = [], start: string[] = []) {
    const tabs = start.map(path => ({ path }));
    for (const { path } of plan.files) {
      if (missing.includes(path) || tabs.some(t => t.path === path)) continue;
      tabs.splice(plan.index(path, tabs) ?? tabs.length, 0, { path });
    }
    return tabs.map(tab => tab.path);
  }

  it("mounts the active file first without changing visible order and skips missing slots", () => {
    for (const active of paths) {
      const plan = new StartupPlan({ paths, active }, []);
      expect(plan.files[0]).toMatchObject({ path: active, restoring: true });
      expect(mount(plan)).toEqual(paths);
      expect(mount(plan, ["b", "d"])).toEqual(["a", "c", "e"]);
      expect(mount(plan, [], ["manual"])).toEqual([...paths, "manual"]);
    }
  });

  it("starts with the last file if the saved active tab was a draft", () => {
    const plan = new StartupPlan({ paths, active: null }, []);
    expect(plan.files[0].path).toBe("e");
    expect(plan.files.every(f => f.restoring)).toBe(true);
    expect(mount(plan)).toEqual(paths);
    expect(new StartupPlan({ paths: [], active: null }, []).files).toEqual([]);
  });

  it("keeps explicit launch order and existing slots, including arguments repeated at the end", () => {
    const args = ["x", "c", "z", "d", "x"];
    const plan = new StartupPlan({ paths, active: "d" }, args);
    expect(plan.files.filter(f => !f.restoring).map(f => f.path)).toEqual(args);
    expect(plan.files.filter(f => f.restoring).map(f => f.path)).toEqual(["a", "b", "e"]);
    expect(mount(plan)).toEqual([...paths, "x", "z"]);
    expect(mount(plan, ["a", "d", "x"])).toEqual(["b", "c", "e", "z"]);
  });

  it("reuses the recorded position and explicit encoding for an argument with different separators", () => {
    const path = "D:/测量/总线.log";
    const arg = "D:\\测量\\总线.log";
    const loc = { path, line: 90321, column: 18, encoding: "UTF-16 BE", syntax: "cpp" };
    const plan = new StartupPlan({ paths: ["a", path, "b"], active: path, locations: [loc] }, [arg]);
    expect(plan.files[0]).toEqual({ path: arg, restoring: false, location: { ...loc, path: arg } });
    expect(mount(plan)).toEqual(["a", arg, "b"]);
    expect(loc.path).toBe(path);
  });
});

describe("monitor alert references", () => {
  it("retains only recognized preset identifiers on valid monitored locations", () => {
    const id = "df6a6829-fc94-4978-8faa-3cfe7c0b5e8f";
    const locations = [
      { monitor: "follow", alertPreset: id }, { monitor: "paused", alertPreset: "sample-bus" },
      { monitor: "browse", alertPreset: "sample-timeout" }, { alertPreset: id },
      { monitor: "invalid", alertPreset: id }, { monitor: "follow", alertPreset: "raw pattern" },
      { monitor: "follow", alertPreset: { id, pattern: "raw pattern" } },
      { monitor: "follow", alertPreset: "sample-other" },
    ].map((extra, i) => ({ path: "f" + i, line: 8, column: 3, rule: "raw pattern", ...extra }));
    const data = parseSession(JSON.stringify({ paths: locations.map(l => l.path), active: "f2", locations }));
    expect(data.locations?.map(l => l.alertPreset)).toEqual([
      id, "sample-bus", "sample-timeout", undefined, undefined, undefined, undefined, undefined,
    ]);
    expect(serializeSession(data)).not.toContain("raw pattern");
    const plan = new StartupPlan(data, ["f0"]);
    expect(plan.files[0].location?.alertPreset).toBe(id);
    expect(plan.files[1].location?.alertPreset).toBe("sample-timeout");
    const closed = new ClosedFiles();
    closed.remember(data.locations![0], 2);
    expect(closed.pop()?.alertPreset).toBe(id);
  });
});
