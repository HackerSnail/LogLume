// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { ParserPanel, RowStore } from "./parserpanel";
import { indexParserRows } from "./parser-job";
import { ParserIndex } from "./parser-results";

vi.mock("./parser-job", () => ({ indexParserRows: vi.fn() }));

const index = vi.mocked(indexParserRows);
function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const copy = vi.fn(async (_s: string) => {});
  const draft = vi.fn(async (_s: string) => true);
  const toast = vi.fn();
  const onRowActivate = vi.fn();
  const panel = new ParserPanel(host, { actions: { copy, draft, toast }, onRowActivate, onError: toast });
  const store = new RowStore();
  panel.setColumns([{ key: "k", label: "温度" }]);
  panel.attachStore(store);
  store.push([{ line: 2, cells: ["31"] }, { line: 6, cells: ["1"] }, { line: 9, cells: ["6"] }]);
  const btn = (id: string) => host.querySelector<HTMLButtonElement>('[data-action="' + id + '"]')!;
  const grid = host.querySelector<HTMLElement>(".can-scroll")!;
  const row = (i: number) => host.querySelectorAll<HTMLElement>(".can-row")[i];
  const header = () => host.querySelector<HTMLButtonElement>('button[data-column="0"]')!;
  index.mockImplementation(async (rows, query) => {
    const result = new ParserIndex(query, rows.length);
    result.push(rows);
    return result.finish();
  });
  return { panel, store, host, grid, copy, draft, toast, onRowActivate, btn, row, header };
}
const paint = async () => {
  await Promise.resolve();
  await new Promise(resolve => requestAnimationFrame(resolve));
};

afterEach(() => { document.body.replaceChildren(); vi.resetAllMocks(); });

describe("plugin results", () => {
  it("keeps the selected source rows through sort, keyboard copy and activation", async () => {
    const { panel, grid, copy, row, header, onRowActivate, btn, draft } = mount();
    await paint();
    row(0).querySelector("input")!.click();
    await paint();
    row(1).querySelector("input")!.dispatchEvent(new MouseEvent("click", { shiftKey: true, bubbles: true }));
    await paint();
    header().click();
    await paint();
    expect(row(0).textContent).toBe("61");
    expect(header().dataset.sort).toBe("ascending");
    row(1).click();
    expect(onRowActivate).toHaveBeenCalledWith(9);
    grid.dispatchEvent(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true }));
    await paint();
    expect(copy).toHaveBeenCalledWith("行号\t温度\r\n6\t1\r\n2\t31");
    btn("draft").click();
    await paint();
    expect(draft).toHaveBeenCalledWith("行号\t温度\r\n6\t1\r\n2\t31");
    panel.destroy();
  });

  it("locks partial batches, resets selection on filter, and drops stale worker answers", async () => {
    const { panel, store, grid, btn, row, host, header } = mount();
    panel.setRunning(true);
    await paint();
    expect(btn("copy").disabled).toBe(true);
    expect(header().disabled).toBe(true);
    panel.setRunning(false);
    await paint();
    row(1).querySelector("input")!.click();
    host.querySelector<HTMLInputElement>('.parser-controls input')!.value = "31";
    btn("apply").click();
    await paint();
    expect(grid.querySelectorAll(".can-row")).toHaveLength(1);
    expect(grid.querySelector("input:checked")).toBeNull();
    let release!: (order: Uint32Array) => void;
    index.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    header().click();
    await paint();
    expect(btn("cancel").hidden).toBe(false);
    const signal = index.mock.calls[index.mock.calls.length - 1][2];
    store.clear();
    panel.resetRows();
    release(new Uint32Array([1,0,2]));
    await paint();
    expect(signal.aborted).toBe(true);
    expect(btn("copy").disabled).toBe(true);
    expect(grid.querySelectorAll(".can-row")).toHaveLength(0);
    panel.destroy();
  });
});
