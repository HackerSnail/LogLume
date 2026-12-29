// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { FollowActions, monitorMode, monitorTitle, resumeTail, tailState, trackAppend } from "./monitor";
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

describe("updates while paused", () => {
  const at = (totalLines: number, size: number) => ({ totalLines, size });

  it("counts newlines across batches and keeps the first partial row", () => {
    const state = tailState("paused");
    trackAppend(state, at(40, 600), at(40, 612));
    expect(state.changes).toEqual({ first: 40, added: 0, bytes: 12 });
    trackAppend(state, at(40, 612), at(42, 665));
    trackAppend(state, at(42, 665), at(54, 942));
    expect(state.changes).toEqual({ first: 40, added: 14, bytes: 342 });
    expect(monitorMode(true, state)).toBe("paused");
    expect(tailState(monitorMode(true, state)).changes).toBeUndefined();
    resumeTail(state);
    expect(state).toEqual(tailState("follow"));
    state.paused = true;
    trackAppend(state, at(54, 942), at(56, 962));
    expect(state.changes).toEqual({ first: 54, added: 2, bytes: 20 });
  });

  it("ignores duplicates and non-paused tabs, keeping one-based source lines", () => {
    for (const state of [undefined, tailState(), tailState("follow"), tailState("browse")]) {
      trackAppend(state, at(80, 90), at(81, 98));
      expect(state?.changes).toBeUndefined();
    }
    const state = tailState("paused");
    trackAppend(state, at(100, 100), at(100, 100));
    trackAppend(state, at(100, 100), at(80, 90));
    expect(state.changes).toBeUndefined();
    trackAppend(state, at(0, 0), at(1, 10));
    expect(state.changes?.first).toBe(1);
  });

  it("updates in place without moving focus, routes to the current tab and forgets hidden controls", () => {
    const jump = vi.fn(), resume = vi.fn();
    const actions = new FollowActions(jump, resume);
    const a = tailState("paused"), b = tailState("paused");
    document.body.append(actions.root);
    const [locate, end] = actions.root.querySelectorAll("button");
    expect(actions.root.hidden).toBe(true);
    actions.show(1, a);
    expect(locate.hidden).toBe(true);
    expect(end.textContent).toBe("回到底部 ↓");
    locate.click();
    expect(jump).not.toHaveBeenCalled();
    trackAppend(a, at(9, 29), at(9, 34));
    actions.show(1, a);
    expect(locate.textContent).toContain("末行已更新");
    expect(locate.title).toContain("第 9 行");
    expect(locate.title).toContain("5 字节");
    locate.focus();
    trackAppend(a, at(9, 34), at(11, 55));
    actions.show(1, a);
    expect(document.activeElement).toBe(locate);
    expect(locate.getAttribute("aria-label")).toContain("新增 2 行");
    locate.click();
    expect(jump).toHaveBeenCalledWith(1);
    actions.show(2, b);
    actions.hide(1);
    expect(locate.hidden).toBe(true);
    expect(actions.root.hidden).toBe(false);
    end.click();
    expect(resume).toHaveBeenCalledWith(2);
    actions.show(1, a);
    actions.hide(1);
    locate.click();
    end.click();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(jump).toHaveBeenCalledTimes(1);
    actions.show(2, tailState("follow"));
    expect(actions.root.hidden).toBe(true);
    actions.root.remove();
  });
});
