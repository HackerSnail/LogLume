// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InspectorGit } from "./inspector-git";

const dispose = vi.fn();
const mount = vi.fn(() => dispose);
const load = vi.fn(async () => ({ mountGitPanel: mount }));
const hooks = { toast: vi.fn(), error: vi.fn() };
function setup() {
  const panel = new InspectorGit(hooks, load);
  document.body.append(panel.root);
  return panel;
}
const tick = () => vi.advanceTimersByTimeAsync(140);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
  localStorage.clear();
});

describe("inspector git lifecycle", () => {
  it("loads only the final visible path, ignoring metadata updates and drafts", async () => {
    const panel = setup();
    panel.setFile("hidden");
    await tick();
    expect(load).not.toHaveBeenCalled();
    panel.setVisible(true);
    panel.setFile("a");
    panel.setFile("b");
    await tick();
    expect(mount).toHaveBeenCalledWith(panel.root.querySelector("#insp-git"), "b", hooks);
    for (let n = 0; n < 100; n++) panel.setFile("b");
    await tick();
    expect(mount).toHaveBeenCalledTimes(1);
    panel.setFile("b", true);
    await tick();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(mount).toHaveBeenCalledTimes(2);
    panel.setFile("c");
    panel.setFile(null);
    await tick();
    expect(panel.root.hidden).toBe(true);
    expect(mount).toHaveBeenCalledTimes(2);
  });

  it("remembers the section fold across documents and never loads it behind a hidden sidebar", async () => {
    const first = setup();
    first.setFile("a");
    first.setVisible(true);
    first.root.querySelector("button")!.click();
    const second = setup();
    second.setFile("b");
    second.setVisible(true);
    await tick();
    expect(load).not.toHaveBeenCalled();
    const toggle = second.root.querySelector("button")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    await tick();
    expect(load).toHaveBeenCalledOnce();
    second.setVisible(false);
    second.setFile("c", true);
    await tick();
    expect(dispose).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
  });

  it("ignores late imports after switching tabs and can retry an import failure", async () => {
    let resolve!: (m: { mountGitPanel: typeof mount }) => void;
    load.mockImplementationOnce(() => new Promise(r => { resolve = r; })).mockRejectedValueOnce(new Error("offline"));
    const panel = setup();
    panel.setVisible(true);
    panel.setFile("a");
    await tick();
    panel.setFile("b");
    resolve({ mountGitPanel: mount });
    await tick();
    expect(mount).not.toHaveBeenCalled();
    panel.root.querySelector<HTMLButtonElement>("#insp-git button")!.click();
    await tick();
    expect(mount).toHaveBeenCalledOnce();
  });
});
