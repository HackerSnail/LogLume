import { describe, expect, it } from "vitest";
import { monitorMode, monitorTitle, tailState } from "./monitor";
import { ClosedFiles, parseSession, serializeSession, StartupPlan, type FileLocation } from "./session";

describe("log monitor session state", () => {
  it.each(["follow", "paused", "browse"] as const)("restores %s after reopening and relaunch", monitor => {
    const place: FileLocation = { path: "台架 A.log", line: 42, column: 1, monitor, encoding: "GBK", syntax: "json" };
    const saved = parseSession(serializeSession({ paths: [place.path], active: place.path, locations: [place] }));
    const plan = new StartupPlan(saved, [place.path]);
    expect(plan.files).toEqual([{ path: place.path, restoring: false, location: place }]);
    const closed = new ClosedFiles();
    closed.remember(place, 0);
    expect(closed.pop()).toEqual({ ...place, index: 0 });
    expect(monitorMode(true, tailState(monitor))).toBe(monitor);
  });

  it("does not opt ordinary files into monitoring, even if a stored option is malformed", () => {
    const loc = { path: "session.txt", line: 8, column: 9 };
    for (const monitor of [undefined, null, 1, false, "true", "paused ", [], {}]) {
      const session = parseSession(JSON.stringify({ paths: [loc.path], locations: [{ ...loc, monitor }] }));
      expect(session.locations).toEqual([loc]);
    }
    expect(monitorMode(false, { on: true, paused: false })).toBeUndefined();
    expect(monitorMode(undefined, undefined)).toBeUndefined();
    expect(tailState()).toEqual({ on: false, paused: false });
  });

  it("keeps follow, pause and ordinary read-only browsing distinct", () => {
    expect(tailState("follow")).toEqual({ on: true, paused: false });
    expect(tailState("paused")).toEqual({ on: true, paused: true });
    expect(tailState("browse")).toEqual({ on: false, paused: false });
    expect(monitorMode(true)).toBe("browse");
    expect(monitorTitle(false)).toContain("监控当前");
    expect(monitorTitle(true)).toContain("结束");
  });
});
