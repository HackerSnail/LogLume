// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { open, save } from "@tauri-apps/plugin-dialog";
import { TimingDialog } from "./can-timing";
import { initialIds, readTiming, timing, type Group, type TimingInfo } from "./can-timing-model";

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));

const info: TimingInfo = { sessionId: 0, decoded: 500, selected: 402, skipped: 3, groups: 1,
  intervals: 401, issues: 301, missing: 0, tooShort: 0, tooLong: 300, reversals: 1 };
const group: Group = { key: { id: 291, channel: 0, extended: false, kind: "classic" }, group: 0,
  intervals: 401, frames: 402, meanUs: "13000.000", shortest: { us: "0", previousLine: 1, line: 2 },
  longest: { us: "18446744073709551615", previousLine: 2, line: 4 },
  issues: 301, missing: 0, zeros: 1, tooShort: 0, tooLong: 300, reversals: 1, dlcChanges: 1 };
const field = (name: string) => document.querySelector<HTMLInputElement>(`.ct-dialog [name="${name}"]`)!;
const button = (action: string) => document.querySelector<HTMLButtonElement>(`.ct-dialog [data-action="${action}"]`)!;
const text = (s: string) => document.querySelector(s)!.textContent!;
const idle = () => vi.waitFor(() => expect(document.querySelector(".ct-dialog")!.getAttribute("aria-busy")).toBe("false"));
const click = async (name: string) => { button(name).click(); await idle(); };

function show(blf = false) {
  const doc = { id: 19, name: "<log>.txt", kind: "candump", regex: "", selection: "10:45",
    filter: { channel: 0, idFrom: 291, idTo: 291, extended: false, dataHex: "AA", timeToMs: 1234 },
    current: vi.fn(() => true), input: vi.fn(() => ({ revision: 2, encoding: "utf8", text: "dirty" })),
    reveal: vi.fn() };
  const closed = vi.fn();
  const dialog = new TimingDialog({ doc: blf ? undefined : doc, closed });
  return { dialog, doc, closed };
}

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  vi.spyOn(timing, "start").mockResolvedValue(info);
  vi.spyOn(timing, "close").mockResolvedValue(undefined);
  vi.spyOn(timing, "page").mockImplementation(async (_, query, offset) => {
    if (query.view === "series") return { view: "series", rows: [group], total: 1 };
    return { view: "events", total: query.issue ? 300 : 301,
      rows: [{ key: group.key, previousLine: offset+2, line: offset+4, issue: "too_long", deltaUs: "13000" }] };
  });
  vi.spyOn(timing, "prepare").mockResolvedValue({ id: 8, written: 1 });
  vi.spyOn(timing, "finish").mockResolvedValue(undefined);
  vi.mocked(save).mockResolvedValue("report.csv");
  vi.mocked(open).mockResolvedValue("bus.blf");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  document.body.replaceChildren();
});

describe("CAN timing conditions", () => {
  it("round-trips decimal milliseconds and complete group bounds without precision loss", () => {
    expect(readTiming({lower:"0.001",upper:"18446744073709551.615",ids:"0x120..0x12F",range:"2:120"}))
      .toEqual({ minUs:"1", maxUs:"18446744073709551615", scope:{idFrom:288,idTo:303, first:2,last:120} });
    expect(readTiming({ids:"12",lower:"000.000"})).toEqual({scope:{idFrom:12,idTo:12},minUs:"0"});
    for (const f of [{}, {idFrom:0}, {idTo:291}, {idFrom:0,idTo:0}, {idFrom:256,idTo:1024}]) {
      expect(readTiming({ids:initialIds(f)}).scope).toEqual(f);
    }
  });
  it("rejects malformed limits, identifiers and line numbers", () => {
    const invalid: Record<string, string>[] = [{ lower:"1.0001" }, {upper:"18446744073709551.616"}, { lower:"2", upper:"1" },
      { ids:"0x20000000" }, {ids:"1..2..3"}, {ids:".."}, {channel:"256"}, {range:"0:10"}, {range:"7:6"}, {range:"1:2:3"}];
    for (const v of invalid) {
      expect(() => readTiming(v)).toThrow();
    }
  });
});

describe("timing dialog", () => {
  it("passes the editor snapshot and selected lines without content or time predicates", async () => {
    const {doc} = show();
    expect(doc.input).not.toHaveBeenCalled();
    expect(document.querySelector(".ct-source log")).toBeNull();
    field("lower").value = "9";
    field("upper").value = "8";
    button("start").click();
    expect(text(".ct-error")).toContain("上限");
    expect(timing.start).not.toHaveBeenCalled();
    field("upper").value = "11.01";
    button("selection").click();
    await click("start");
    expect(timing.start).toHaveBeenCalledWith({kind:"document", docId:19, sourceKind:"candump", regex:undefined, input:doc.input()},
      {minUs:"9000",maxUs:"11010",scope:{idFrom:291,idTo:291,channel:0,extended:false,first:10,last:45}},
      expect.any(Function),expect.any(AbortSignal));
    expect(text(".ct-grid")).toContain("18446744073709551615");
    expect(text(".ct-grid")).toContain("13000");
    await click("export");
    expect(timing.finish).toHaveBeenCalledWith(0,8,true);
    await click("settings");
    await click("back");
    expect(timing.start).toHaveBeenCalledOnce();
    button("close").click();
    expect(timing.close).toHaveBeenCalledWith(0);
  });

  it("paginates filtered rows, clears a group, returns from source, and closes on edit", async () => {
    const {dialog, doc, closed} = show();
    await click("start");
    document.querySelector<HTMLButtonElement>(".ct-grid .ct-anomaly button")!.click();
    await idle();
    expect(button("all").hidden).toBe(false);
    expect(vi.mocked(timing.page).mock.calls[1][1]).toEqual({view:"events", group:0});
    await click("all");
    expect(button("all").hidden).toBe(true);
    await click("series");
    expect(button("all").hidden).toBe(true);
    await click("events");
    field("page").value = "4";
    const key = (key: string) => field("page").dispatchEvent(new KeyboardEvent("keydown",{ key, bubbles:true }));
    key("Enter");
    await idle();
    key("PageUp");
    await idle();
    expect(field("page").value).toBe("3");
    document.querySelector<HTMLButtonElement>(".ct-grid td button")!.click();
    expect(doc.reveal).toHaveBeenCalledWith(202);
    expect(document.querySelector("dialog")!.open).toBe(false);
    dialog.resume();
    expect(field("page").value).toBe("3");
    document.querySelector<HTMLButtonElement>(".ct-grid td button")!.click();
    dialog.invalidate(19);
    expect(timing.close).toHaveBeenCalledWith(0);
    expect(closed).toHaveBeenCalledOnce();
    expect(document.querySelector(".ct-return")).toBeNull();
  });

  it("opens a standalone BLF and never offers a text jump for frame numbers", async () => {
    show(true);
    expect(button("start").disabled).toBe(true);
    button("blf").click();
    await vi.waitFor(() => expect(button("start").disabled).toBe(false));
    await click("start");
    expect(vi.mocked(timing.start).mock.calls[0][0]).toEqual({kind:"blf",path:"bus.blf"});
    expect(document.querySelector(".ct-pair button")).toBeNull();
    await click("events");
    expect(document.querySelector(".ct-grid td button")).toBeNull();
    expect(text(".ct-grid")).toContain("当前帧");
  });

  it("discards a late export and a late scan even when the backend succeeded", async () => {
    show();
    await click("start");
    let done!: () => void;
    vi.mocked(timing.prepare).mockImplementationOnce(() => new Promise(resolve => {
      done = () => resolve({ id: 10, written:1 });
    }));
    button("export").click();
    await vi.waitFor(() => expect(timing.prepare).toHaveBeenCalledOnce());
    button("stop").click();
    done();
    await idle();
    expect(timing.finish).toHaveBeenCalledWith(0,10,false);
    expect(text(".ct-feedback")).toContain("已停止");
    await click("settings");
    vi.mocked(timing.start).mockImplementationOnce(() => new Promise(resolve => {
      done = () => resolve({ ...info, sessionId:9 });
    }));
    button("start").click();
    button("stop").click();
    done();
    await idle();
    expect(timing.close).toHaveBeenCalledWith(9);
    expect(button("back").hidden).toBe(true);
  });
});
