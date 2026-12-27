// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SCRIPT_TEMPLATE, openScriptModal, type ScriptModalOpts } from "./script-ui";

const flush = () => new Promise((r) => setTimeout(r, 0));
const wait = async (): Promise<void> => {
  await flush();
  await flush();
};

beforeEach(() => {
  document.querySelectorAll(".script-modal").forEach((n) => n.remove());
  document.getElementById("app")?.removeAttribute("inert");
});

function baseOpts(over: Partial<ScriptModalOpts> = {}): ScriptModalOpts {
  return {
    selected: false,
    preview: vi.fn().mockResolvedValue(18),
    copy: vi.fn().mockResolvedValue(undefined),
    extract: vi.fn().mockResolvedValue(true),
    reveal: vi.fn(),
    hasDocument: () => true,
    defaultOutputBase: () => "doc",
    list: vi.fn().mockResolvedValue([
      { name: "a.js", sizeBytes: 10, modifiedMs: 0 },
      { name: "b.js", sizeBytes: 20, modifiedMs: 0 },
    ]),
    read: vi.fn().mockResolvedValue({ text: "function onLine(l) { return l; }\n", version: "v1", encoding: "UTF-8" }),
    write: vi.fn().mockResolvedValue("v2"),
    remove: vi.fn().mockResolvedValue(undefined),
    chooseTarget: vi.fn().mockResolvedValue("/tmp/out.txt"),
    run: vi.fn().mockResolvedValue(7),
    cancel: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
    ...over,
  };
}

const q = <T extends HTMLElement>(sel: string): T => document.querySelector(sel) as T;

async function closeModal(): Promise<void> {
  (q(".script-close") as HTMLButtonElement).click();
  await wait();
}

describe("script modal", () => {
  it("lists scripts and loads the clicked one", async () => {
    openScriptModal(baseOpts());
    await flush();
    expect(document.querySelectorAll(".script-row").length).toBe(2);
    (q('[data-name="b.js"]') as HTMLElement).click();
    await flush();
    expect(q<HTMLTextAreaElement>(".script-editor").value).toContain("onLine");
    await closeModal();
  });

  it("creates a script with the template and validates names", async () => {
    const opts = baseOpts();
    openScriptModal(opts);
    await flush();
    q(".script-new").click();
    await flush();
    const input = q<HTMLInputElement>(".script-new-name");
    input.value = "bad name.js";
    q(".script-accept").click();
    await wait();
    expect(opts.write).not.toHaveBeenCalled();
    expect(q(".script-prompt .script-error").textContent).toContain("仅允许");

    input.value = "fresh.js";
    q(".script-accept").click();
    await wait();
    expect(opts.write).toHaveBeenCalledWith("fresh.js", SCRIPT_TEMPLATE, null);
    await closeModal();
  });

  it("saves the edited text of the selected script", async () => {
    const opts = baseOpts();
    openScriptModal(opts);
    await wait();
    (q('[data-name="a.js"]') as HTMLElement).click();
    await wait();
    const area = q<HTMLTextAreaElement>(".script-editor");
    area.value = "function onLine(){ return null; }";
    area.dispatchEvent(new Event("input"));
    (q(".script-save") as HTMLButtonElement).click();
    await wait();
    expect(opts.write).toHaveBeenCalledWith("a.js", "function onLine(){ return null; }", "v1");
    await closeModal();
  });

  it("runs with the editor code and streams console lines", async () => {
    const opts = baseOpts({
      hasDocument: () => false,
      run: vi.fn().mockImplementation(async (a) => {
        a.onConsole({ level: "log", text: "hello" });
        a.onProgress({ scanned: 10, written: 2 });
        a.onDone({
          scanned: 10,
          written: 2,
          dropped: 8,
          cancelled: false,
          truncatedConsole: false,
          error: null,
        });
        return 3;
      }),
    });
    openScriptModal(opts);
    await wait();
    (q(".script-run") as HTMLButtonElement).click();
    await wait();
    expect(q(".script-status").textContent).toContain("先打开一个文档");
    expect(opts.run).not.toHaveBeenCalled();

    await closeModal();
    openScriptModal(baseOpts({ run: opts.run }));
    await wait();
    (q('[data-name="a.js"]') as HTMLElement).click();
    await wait();
    (q(".script-run") as HTMLButtonElement).click();
    await wait();
    const run = opts.run as ReturnType<typeof vi.fn>;
    expect(run).toHaveBeenCalled();
    expect(run.mock.calls[0][0].targetPath).toBe("/tmp/out.txt");
    expect(q(".script-console").textContent).toContain("hello");
    await closeModal();
  });
});

function change(text: string): HTMLTextAreaElement {
  const editor = q<HTMLTextAreaElement>(".script-editor");
  editor.value = text;
  editor.dispatchEvent(new Event("input"));
  return editor;
}

function shortcut(key: string, shiftKey = false): void {
  q(".script-editor").dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, shiftKey, bubbles: true }));
}

describe("script library guardrails", () => {
  it("saves an unnamed script and retries a collision without clearing the buffer", async () => {
    const write = vi.fn().mockRejectedValueOnce(new Error("同名脚本已存在")).mockResolvedValue("created");
    const opts = baseOpts({ write });
    openScriptModal(opts);
    const area = change("const onLine = l => l");
    shortcut("s");
    await flush();
    const input = q<HTMLInputElement>(".script-new-name");
    input.value = "a";
    q(".script-accept").click();
    await wait();
    expect(write).toHaveBeenCalledWith("a.js", area.value, null);
    expect(q(".script-prompt .script-error").textContent).toContain("同名");
    expect(q(".script-current").textContent).toContain("未保存");
    input.value = "test_2.JS";
    q(".script-accept").click();
    await wait();
    expect(write).toHaveBeenLastCalledWith("test_2.js", "const onLine = l => l", null);
    expect(q(".script-current").textContent).toBe("test_2.js");
    change("updated");
    shortcut("s");
    await wait();
    expect(write).toHaveBeenLastCalledWith("test_2.js", "updated", "created");
    await closeModal();
  });

  it("keeps edits on a version conflict or cancelled reload, and creates a separate copy", async () => {
    const opts = baseOpts({ write: vi.fn().mockRejectedValueOnce(new Error("外部更改")).mockResolvedValue("v3") });
    openScriptModal(opts);
    await flush();
    q('[data-name="b.js"]').click();
    await wait();
    const editor = change("edits");
    shortcut("s");
    await wait();
    expect(q(".script-status").textContent).toContain("外部更改");
    q(".script-reload").click();
    await flush();
    q(".script-back").click();
    await wait();
    expect(editor.value).toBe("edits");
    shortcut("s", true);
    await flush();
    q(".script-accept").click();
    await wait();
    expect(opts.write).toHaveBeenLastCalledWith("b-copy.js", "edits", null);
    q(".script-delete").click();
    await flush();
    q(".script-accept").click();
    await wait();
    expect(opts.remove).toHaveBeenCalledWith("b-copy.js", "v3");
    await closeModal();
  });

  it("keeps the modal open after a failed save on exit, cancel or duplicate exit", async () => {
    const opts = baseOpts({ write: vi.fn().mockRejectedValue(new Error("拒绝访问")) });
    const modal = openScriptModal(opts);
    await flush();
    q('[data-name="a.js"]').click();
    await wait();
    const area = change("changed");
    const closing = modal.requestClose();
    expect(await modal.requestClose()).toBe(false);
    q(".script-accept").click();
    expect(await closing).toBe(false);
    expect(opts.onClose).not.toHaveBeenCalled();
    expect(area.value).toBe("changed");
    q('[data-name="b.js"]').click();
    await flush();
    q(".script-back").click();
    await wait();
    expect(opts.read).toHaveBeenCalledTimes(1);
    const discard = modal.requestClose();
    q(".script-discard").click();
    expect(await discard).toBe(true);
    expect(opts.onClose).toHaveBeenCalledOnce();
  });

  it("filters by filename, disables editing during reads and tracks undo to the saved value", async () => {
    let reply!: (value: Awaited<ReturnType<ScriptModalOpts["read"]>>) => void;
    const read = vi.fn().mockImplementation(() => new Promise(r => { reply = r; }));
    openScriptModal(baseOpts({ read }));
    await flush();
    const filter = q<HTMLInputElement>(".script-filter");
    filter.value = "B.";
    filter.dispatchEvent(new Event("input"));
    expect(document.querySelectorAll(".script-row")).toHaveLength(1);
    filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await flush();
    expect(q<HTMLTextAreaElement>(".script-editor").readOnly).toBe(true);
    q(".script-row").click();
    expect(read).toHaveBeenCalledTimes(1);
    reply({ text: "before", version: "old", encoding: "GBK" });
    await flush();
    change("after");
    expect(q(".script-current").textContent).toContain("未保存");
    change("before");
    expect(q(".script-current").textContent).toBe("b.js");
    await closeModal();
  });

  it("rejects huge UTF-8 code before the output dialog", async () => {
    const opts = baseOpts();
    openScriptModal(opts);
    change("你".repeat(350000));
    shortcut("Enter");
    await flush();
    expect(q(".script-status").textContent).toContain("1 MiB");
    expect(opts.chooseTarget).not.toHaveBeenCalled();
    change(SCRIPT_TEMPLATE);
    await closeModal();
  });

  it("cancels before receiving the request id and ignores old messages", async () => {
    let resolve!: (id: number) => void;
    let callbacks!: Parameters<ScriptModalOpts["run"]>[0];
    const opts = baseOpts({ run: (args) => { callbacks = args; return new Promise(r => { resolve = r; }); } });
    const modal = openScriptModal(opts);
    shortcut("Enter");
    await flush();
    const first = callbacks;
    q(".script-cancel").click();
    expect(await modal.requestClose()).toBe(false);
    resolve(17);
    await wait();
    expect(opts.cancel).toHaveBeenCalledWith(17);
    const done = { scanned: 1, written: 0, dropped: 1, error: null, cancelled: true, truncatedConsole: false };
    first.onDone(done);
    shortcut("Enter");
    await flush();
    first.onConsole({ level: "info", text: "stale" });
    first.onDone(done);
    expect(q(".script-console").textContent).not.toContain("stale");
    expect(q<HTMLButtonElement>(".script-cancel").hidden).toBe(false);
    callbacks.onDone(done);
    resolve(18);
    expect(await modal.requestClose()).toBe(true);
  });
});

describe("script preview lifecycle", () => {
  it("trials never open a save picker and ignore results for a changed source", async () => {
    const opts = baseOpts({ owner: 33, selected: true });
    const modal = openScriptModal(opts);
    await wait();
    shortcut("Enter", true);
    await flush();
    expect(opts.chooseTarget).not.toHaveBeenCalled();
    const preview = vi.mocked(opts.preview);
    expect(preview).toHaveBeenCalledWith(SCRIPT_TEMPLATE, true, 20, expect.any(Function));
    const value = {
      rows: [{ line: 86, input: "x", output: "y" }], console: [], failedLine: null,
      stats: { scanned: 1, written: 1, dropped: 0, error: null, cancelled: false, truncatedConsole: false },
    };
    modal.invalidateSource(33);
    preview.mock.calls[0][3](value);
    expect(q(".script-status").textContent).toContain("文档已变化");
    expect(document.querySelector(".script-comparison")).toBeNull();
    shortcut("Enter", true);
    await wait();
    preview.mock.calls[1][3](value);
    modal.invalidateSource(34);
    expect(q(".script-locate").textContent).toBe("86");
    change("update");
    expect(document.querySelector(".script-comparison")).toBeNull();
    change(SCRIPT_TEMPLATE);
    await closeModal();
  });
});
