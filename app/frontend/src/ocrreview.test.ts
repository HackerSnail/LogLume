// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { showOcrReview } from "./ocrreview";
import type { OcrOutcome } from "./ipc";

function sample(n = 3): OcrOutcome {
  const rows = Array.from({ length: n }, (_, i) => [String(i), "值 " + i]);
  return {
    engine: "windows", language: "en-US", image_width: 120, image_height: 50, preview: "",
    words: [{ x: 20, y: 10, w: 40, h: 8, text: "0", conf: null }],
    table: { rows, word_indices: [[[0], []]], column_count: 2, tsv: "", text: "" },
  };
}
const get = <T extends HTMLElement = HTMLElement>(q: string): T => document.querySelector<T>(q)!;
const input = (cell: string) => get<HTMLInputElement>(`.ocr-value[aria-label="${cell}"]`);
const edit = (cell: string, text: string) => {
  const el = input(cell);
  el.focus();
  el.value = text;
  el.dispatchEvent(new Event("input"));
};
const settle = () => new Promise<void>((r) => setTimeout(r, 0));
function setup(outcome = sample()) {
  const recognize = vi.fn(async (_engine: string, _lang: string, _tick: unknown, _signal: AbortSignal) => outcome);
  const extract = vi.fn(async (_text: string, _extension: string) => true);
  const copy = vi.fn(async (_text: string) => {});
  const confirmDiscard = vi.fn(async () => true);
  const onClose = vi.fn();
  const handle = showOcrReview({
    name: "<image>.png", recognize, extract, copy, confirmDiscard, onClose,
  });
  return { recognize, extract, copy, onClose, confirmDiscard, handle };
}

afterEach(() => document.body.replaceChildren());

describe("image column review", () => {
  it("links image regions to cells, permits corrections and extracts only selected data", async () => {
    const { extract, copy, onClose } = setup();
    await settle();
    expect(get(".ocr-file").textContent).toBe("<image>.png");
    get(".ocr-image rect").dispatchEvent(new MouseEvent("click"));
    expect(document.activeElement).toBe(input("A1"));
    edit("A1", "7");
    get(".ocr-detail button").click();
    expect(input("A1").value).toBe("0");
    get(".ocr-all-cols").click();
    expect(get<HTMLButtonElement>(".ocr-extract").disabled).toBe(true);
    get('.ocr-col[aria-label="选择 B 列"]').click();
    get('.ocr-grid tbody input[type="checkbox"]').click();
    edit("B3", "测试,2");
    get(".ocr-copy").click();
    await settle();
    expect(copy).toHaveBeenCalledWith("值 1\n测试,2");
    get<HTMLSelectElement>(".ocr-format").value = "csv";
    get(".ocr-extract").click();
    await settle();
    expect(extract).toHaveBeenCalledWith('值 1\n"测试,2"', "csv");
    expect(onClose).toHaveBeenCalledOnce();
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("prevents a cancelled or failed retry from erasing corrections", async () => {
    const { recognize, handle, confirmDiscard } = setup();
    await settle();
    edit("B1", "manual");
    confirmDiscard.mockResolvedValueOnce(false);
    expect(await handle.requestClose()).toBe(false);
    let resolve!: (o: OcrOutcome) => void;
    recognize.mockImplementationOnce(() => new Promise((r) => { resolve = r; }));
    get(".ocr-retry").click();
    await settle();
    get(".ocr-progress button").click();
    expect(recognize.mock.calls[1][3].aborted).toBe(true);
    resolve(sample(6));
    await settle();
    expect(input("B1").value).toBe("manual");
    recognize.mockRejectedValueOnce(new Error("组件未安装"));
    get(".ocr-retry").click();
    await settle();
    expect(get(".ocr-notice").textContent).toContain("组件未安装");
    expect(input("B1").value).toBe("manual");
    expect(await handle.requestClose()).toBe(true);
  });

  it("keeps edits across pages and recovers after failed draft creation", async () => {
    const { extract } = setup(sample(90));
    await settle();
    edit("B2", "early");
    get('[data-page="1"]').click();
    edit("B89", "late");
    get('[data-page="-1"]').click();
    expect(input("B2").value).toBe("early");
    extract.mockResolvedValueOnce(false);
    get(".ocr-extract").click();
    await settle();
    expect(extract.mock.calls[0][0]).toContain("88\tlate");
    expect(get(".ocr-notice").textContent).toContain("保留校对内容");
    expect(get<HTMLButtonElement>(".ocr-extract").disabled).toBe(false);
  });

  it("disables extraction on an empty recognition and can retry without reopening", async () => {
    const { recognize } = setup(sample(0));
    await settle();
    expect(get<HTMLButtonElement>(".ocr-extract").disabled).toBe(true);
    expect(get(".ocr-notice").textContent).toContain("未识别到文字");
    recognize.mockResolvedValueOnce(sample());
    get(".ocr-retry").click();
    await settle();
    expect(get<HTMLButtonElement>(".ocr-extract").disabled).toBe(false);
  });
});
