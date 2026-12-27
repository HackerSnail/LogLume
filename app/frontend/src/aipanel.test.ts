// @vitest-environment jsdom
// AI section UI contract: disabled guidance, one continuous transcript across
// scenario modes, pre-send egress notice, streaming, stop, collapse. IPC is
// mocked — the wire itself is covered by ai/transport/tests.rs.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AiConfigView, AiMessage, AiStreamEvent } from "./ipc";

const h = vi.hoisted(() => ({
  listeners: [] as ((ev: Record<string, unknown>) => void)[],
  stream: vi.fn((_args?: unknown) => Promise.resolve()),
  cancel: vi.fn((_id?: number) => Promise.resolve(true)),
  saveText: vi.fn((_path?: string, _text?: string) => Promise.resolve()),
}));

vi.mock("./ipc", () => ({
  aiChatStream: (args: unknown, cb: (ev: Record<string, unknown>) => void) => {
    h.listeners.push(cb);
    return h.stream(args);
  },
  aiChatCancel: (id: number) => h.cancel(id),
  aiSaveText: (path: string, text: string) => h.saveText(path, text as never),
  ipcErrorZh: (code: string | null, msg: string | null) => `${code}:${msg}`,
  IpcError: class IpcError extends Error {
    zh = "";
  },
}));

import { AiPanel, type AiScenario } from "./aipanel";

function cfg(enabled: boolean): AiConfigView {
  return {
    enabled,
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "local-model",
    temperature: 0.2,
    hasKey: false,
    local: true,
  };
}

function setup(enabled = true) {
  const runScenario = vi.fn<(kind: AiScenario, note?: string) => void>();
  const panel = new AiPanel({
    getConfig: () => cfg(enabled),
    openSettings: () => {},
    runScenario,
  });
  document.body.append(panel.root);
  return { panel, runScenario };
}

function send(panel: AiPanel): HTMLButtonElement {
  return panel.root.querySelector(".ai-send") as HTMLButtonElement;
}

function type(panel: AiPanel, text: string): void {
  const input = panel.root.querySelector(".ai-input-box") as HTMLTextAreaElement;
  input.value = text;
  input.dispatchEvent(new Event("input"));
}

function emit(ev: AiStreamEvent): void {
  h.listeners[h.listeners.length - 1](ev as unknown as Record<string, unknown>);
}

beforeEach(() => {
  // jsdom does not ship native modal methods.
  HTMLDialogElement.prototype.showModal ??= function () { this.open = true; };
  HTMLDialogElement.prototype.close ??= function () { this.open = false; };
  h.listeners.length = 0;
  h.stream.mockClear();
  h.cancel.mockClear();
  h.saveText.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("AI panel · disabled state", () => {
  it("shows guidance and disables every egress control", () => {
    const { panel } = setup(false);
    expect(panel.root.querySelector(".ai-badge")?.textContent).toBe("未启用");
    expect((panel.root.querySelector(".ai-empty") as HTMLElement).hidden).toBe(false);
    expect(panel.root.querySelector(".ai-status")?.textContent).toContain("默认关闭");
    expect((panel.root.querySelector(".ai-input-box") as HTMLTextAreaElement).disabled).toBe(true);
    expect((panel.root.querySelector(".ai-mode") as HTMLSelectElement).disabled).toBe(true);
    expect(send(panel).disabled).toBe(true);
  });

  it("renders a blocked reason in the transcript without any request", () => {
    const { panel } = setup(false);
    panel.reportBlocked("AI 未启用：请先在 AI 设置中开启并填写接口");
    expect(panel.root.querySelector(".ai-status")?.textContent).toContain("AI 未启用");
    expect(panel.root.querySelector(".ai-msg-error")).toBeNull();
    expect(h.stream).not.toHaveBeenCalled();
  });
});

describe("AI panel · single transcript", () => {
  it("sends a chat turn with the history and announces the egress", () => {
    const { panel } = setup();
    type(panel, "你好");
    expect(send(panel).disabled).toBe(false);
    send(panel).click();

    expect(h.stream).toHaveBeenCalledTimes(1);
    const req = h.stream.mock.calls[0][0] as { reqId: number; messages: AiMessage[] };
    expect(req.messages.map((m) => m.role)).toEqual(["system", "user"]);
    expect(req.messages[1].content).toBe("你好");
    expect(panel.root.querySelector(".ai-notice")?.textContent).toBe(
      "将发送：约 2 字符 → 127.0.0.1:11434",
    );
    expect(panel.isBusy).toBe(true);

    emit({ reqId: req.reqId, kind: "chunk", delta: "你好" } as AiStreamEvent);
    emit({ reqId: req.reqId, kind: "chunk", delta: "呀" } as AiStreamEvent);
    emit({ reqId: req.reqId, kind: "done" } as AiStreamEvent);

    expect(panel.root.querySelector(".ai-msg-assistant .ai-text")?.textContent).toBe("你好呀");
    expect(panel.isBusy).toBe(false);
  });

  it("keeps prior turns when switching to a scenario mode", async () => {
    const { panel } = setup();

    // Turn 1: plain chat.
    type(panel, "第一问");
    send(panel).click();
    const first = h.stream.mock.calls[0][0] as { reqId: number; messages: AiMessage[] };
    emit({ reqId: first.reqId, kind: "chunk", delta: "答一" } as AiStreamEvent);
    emit({ reqId: first.reqId, kind: "done" } as AiStreamEvent);

    // Turn 2: scenario, with its input shown as the user message.
    const reviewed = panel.prepareScenario(1, async () => ({
      label: "选中 2 行（约 30 字符）",
      messages: [
        { role: "system", content: "SCENARIO-SYSTEM" },
        { role: "user", content: "L10 …\nL11 …" },
      ],
    }), () => true);
    await vi.waitFor(() => expect(document.querySelector(".ai-review[open]")).toBeTruthy());
    expect(h.stream).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".ai-review pre")?.textContent).toContain("答一");
    document.querySelector<HTMLButtonElement>(".ai-review [data-action=send]")!.click();
    await reviewed;
    expect(h.stream).toHaveBeenCalledTimes(2);
    const second = h.stream.mock.calls[1][0] as { reqId: number; messages: AiMessage[] };
    expect(second.messages.map((m) => m.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(second.messages[0].content).toBe("SCENARIO-SYSTEM");
    expect(second.messages[3].content).toContain("L10");
    expect(panel.root.querySelector(".ai-notice")?.textContent).toContain("选中 2 行");
    // History is not cleared by the mode switch.
    expect(panel.root.querySelectorAll(".ai-msg-user")).toHaveLength(2);
  });

  it("mode selector triggers the scenario with an optional note", () => {
    const { panel, runScenario } = setup();
    const mode = panel.root.querySelector(".ai-mode") as HTMLSelectElement;
    mode.value = "explain";
    mode.dispatchEvent(new Event("change"));
    expect(send(panel).disabled).toBe(false);

    send(panel).click();
    expect(runScenario).toHaveBeenLastCalledWith("explain", undefined);

    type(panel, "重点看超时");
    send(panel).click();
    expect(runScenario).toHaveBeenLastCalledWith("explain", "重点看超时");
  });

  it("shows a blocked scenario reason inline", () => {
    const { panel } = setup();
    panel.reportBlocked("请先点击列表中的日志行（Shift+点击可扩选）");
    expect(panel.root.querySelector(".ai-msg-error")?.textContent).toContain("Shift+点击");
    expect(h.stream).not.toHaveBeenCalled();
  });

  it("stop calls ai_chat_cancel", async () => {
    const { panel } = setup();
    type(panel, "hi");
    send(panel).click();
    const stop = panel.root.querySelector(".ai-stop") as HTMLButtonElement;
    expect(stop.hidden).toBe(false);
    stop.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.cancel).toHaveBeenCalledWith(1);
  });

  it("right-click offers copy for a turn and save-as for a reply", () => {
    const { panel } = setup();
    type(panel, "问题");
    send(panel).click();
    const req = h.stream.mock.calls[0][0] as { reqId: number };
    emit({ reqId: req.reqId, kind: "chunk", delta: "回答" } as AiStreamEvent);
    emit({ reqId: req.reqId, kind: "done" } as AiStreamEvent);

    const open = (selector: string): string[] => {
      const bubble = panel.root.querySelector(selector) as HTMLElement;
      bubble.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
      );
      const menu = document.querySelector(".ctx-menu");
      const labels = [...(menu?.querySelectorAll(".ctx-menu-label") ?? [])].map(
        (e) => e.textContent ?? "",
      );
      menu?.remove();
      return labels;
    };

    expect(open(".ai-msg-user")).toEqual(["复制此条内容", "复制整段对话"]);
    expect(open(".ai-msg-assistant")).toEqual(["复制此条内容", "复制整段对话", "另存为 .md…"]);
  });

  it("collapses without losing the header", () => {
    const { panel } = setup();
    panel.setExpanded(false);
    expect(panel.isExpanded).toBe(false);
    expect(panel.root.classList.contains("ai-collapsed")).toBe(true);
    panel.setExpanded(true);
    expect(panel.root.classList.contains("ai-collapsed")).toBe(false);
  });

  it("switches copy and disables log-only modes for non-log documents", () => {
    const { panel } = setup(false);
    const title = panel.root.querySelector(".ai-empty-title") as HTMLElement;
    const body = panel.root.querySelector(".ai-empty-body") as HTMLElement;
    const mode = panel.root.querySelector(".ai-mode") as HTMLSelectElement;
    const input = panel.root.querySelector(".ai-input-box") as HTMLTextAreaElement;
    const opt = (value: string): HTMLOptionElement =>
      [...mode.options].find((o) => o.value === value) as HTMLOptionElement;

    expect(title.textContent).toBe("针对当前日志提问");
    expect(opt("explain").textContent).toBe("解释选中行");
    expect(opt("errors").disabled).toBe(false);
    expect(input.placeholder).toContain("询问这段日志");

    panel.setDocKind(false);
    expect(title.textContent).toBe("针对当前文件提问");
    expect(body.textContent).toContain("仅适用于日志");
    expect(opt("explain").textContent).toBe("解释选中内容");
    expect(opt("errors").disabled).toBe(true);
    expect(opt("query").disabled).toBe(true);
    expect(input.placeholder).toContain("询问当前内容");

    mode.value = "explain";
    mode.dispatchEvent(new Event("change"));
    expect(input.placeholder).toContain("解释选中的内容");

    panel.setDocKind(true);
    expect(title.textContent).toBe("针对当前日志提问");
    expect(opt("explain").textContent).toBe("解释选中行");
    expect(opt("errors").disabled).toBe(false);
  });
});

describe("local file preparation", () => {
  const context = {
    label: "第 3 行",
    messages: [{ role: "system" as const, content: "rules" }, { role: "user" as const, content: "local text" }],
  };
  const waitPreview = () => vi.waitFor(() => expect(document.querySelector(".ai-review")).toBeTruthy());
  const act = (action: string) => document.querySelector<HTMLButtonElement>(".ai-review [data-action=" + action + "]")!;

  it("can stop before the first progress update and ignores late data without sending or clearing input", async () => {
    const { panel } = setup();
    let release!: () => void;
    let signal!: AbortSignal;
    type(panel, "inspect");
    const running = panel.prepareScenario(7, async (s, status) => {
      signal = s;
      await new Promise<void>(resolve => { release = resolve; });
      status("stale");
      return context;
    }, () => true, "inspect");
    expect(panel.isBusy).toBe(true);
    expect(send(panel).disabled).toBe(true);
    panel.cancelPreparation("other", 2);
    expect(signal.aborted).toBe(false);
    panel.root.querySelector<HTMLButtonElement>(".ai-stop")!.click();
    expect(signal.aborted).toBe(true);
    expect(panel.isBusy).toBe(false);
    release();
    await running;
    expect(h.stream).not.toHaveBeenCalled();
    expect(panel.root.querySelector(".ai-status")?.textContent).toContain("未发送");
    expect(panel.root.querySelector<HTMLTextAreaElement>(".ai-input-box")!.value).toBe("inspect");
  });

  it("cancels an open preview on document change and rechecks validity on the final click", async () => {
    const { panel } = setup();
    let valid = true;
    for (const close of ["invalidate", "changed", "cancel"]) {
      const pending = panel.prepareScenario(3, async () => context, () => valid);
      await waitPreview();
      if (close === "invalidate") panel.cancelPreparation("重新加载", 3);
      else if (close === "cancel") act("cancel").click();
      else { valid = false; act("send").click(); }
      await pending;
      valid = true;
      expect(panel.isBusy).toBe(false);
      expect(document.querySelector(".ai-review")).toBeNull();
      expect(h.stream).not.toHaveBeenCalled();
    }
  });

  it("sends only the reviewed edition and lets the user exclude history or restore the original", async () => {
    const { panel } = setup();
    type(panel, "old message");
    send(panel).click();
    emit({ reqId: 1, kind: "chunk", delta: "old reply" });
    emit({ reqId: 1, kind: "done" });
    const pending = panel.prepareScenario(5, async () => context, () => true);
    await waitPreview();
    const area = document.querySelector<HTMLTextAreaElement>(".ai-review textarea")!;
    const change = (s: string) => { area.value = s; area.dispatchEvent(new Event("input")); };
    change("x".repeat(40_000));
    expect(act("send").disabled).toBe(true);
    change("  ");
    expect(act("send").disabled).toBe(true);
    act("reset").click();
    expect(area.value).toBe("local text");
    change("edited text");
    document.querySelector<HTMLInputElement>(".ai-review input")!.click();
    expect(document.querySelector(".ai-review pre")?.textContent).not.toContain("old reply");
    act("send").click();
    await pending;
    const payload = h.stream.mock.calls[1][0] as { messages: AiMessage[] };
    expect(payload.messages.map(m => m.content)).toEqual(["rules", "edited text"]);
    expect(document.querySelector(".ai-log")?.textContent).not.toContain("local text");
  });
});

describe("destination and history isolation", () => {
  it("checks the chosen endpoint, omits previous and late history on changing it and keeps the transcript", () => {
    let config = cfg(true);
    const panel = new AiPanel({ getConfig: () => config, openSettings: vi.fn(), runScenario: vi.fn() });
    const chat = (s: string) => { type(panel, s); send(panel).click(); };
    chat("first");
    emit({ reqId: 1, kind: "chunk", delta: "previous" });
    emit({ reqId: 1, kind: "done" });
    chat("second");
    config = { ...config, baseUrl: "https://other.example/v1", model: "next", hasKey: true, local: false };
    panel.refresh();
    emit({ reqId: 2, kind: "chunk", delta: "late" });
    emit({ reqId: 2, kind: "done" });
    chat("new text");
    expect(h.stream.mock.calls[2][0]).toEqual(expect.objectContaining({
      destination: { baseUrl: "https://other.example/v1", model: "next" },
      messages: [expect.objectContaining({role:"system"}), { role: "user", content: "new text" }],
    }));
    expect(panel.root.textContent).toContain("previous");
    expect(panel.root.textContent).toContain("late");
  });

  it("never resends failed or cancelled file turns as chat history", () => {
    const { panel } = setup();
    type(panel, "rejected");
    send(panel).click();
    emit({ reqId: 1, kind: "error", code: "ai_network", error: "failed" });
    type(panel, "cancelled");
    send(panel).click();
    panel.root.querySelector<HTMLButtonElement>(".ai-stop")!.click();
    emit({ reqId: 2, kind: "done" });
    type(panel, "next");
    send(panel).click();
    const payload = h.stream.mock.calls[2][0] as { messages: AiMessage[] };
    expect(payload.messages).toHaveLength(2);
    expect(payload.messages[1].content).toBe("next");
  });
});

describe("partial assistant answers", () => {
  it("retries an early stop after registration and discards all subsequent text", () => {
    const { panel } = setup();
    type(panel, "first");
    send(panel).click();
    h.cancel.mockResolvedValueOnce(false);
    const stop = panel.root.querySelector<HTMLButtonElement>(".ai-stop")!;
    stop.click();
    emit({ reqId: 1, kind: "ready" });
    emit({ reqId: 1, kind: "chunk", delta: "late text" });
    expect(h.cancel).toHaveBeenCalledTimes(2);
    expect(stop.disabled).toBe(true);
    emit({ reqId: 1, kind: "done" });
    expect(panel.root.textContent).not.toContain("late text");
    expect(panel.root.textContent).toContain("已停止");
    expect(stop.disabled).toBe(false);
    expect(panel.isBusy).toBe(false);
  });

  it("flushes the final frame and offers clean partial text without committing a failed pair", () => {
    const { panel } = setup();
    type(panel, "first");
    send(panel).click();
    for (let i = 0; i < 200; i++) emit({ reqId: 1, kind: "chunk", delta: "字" });
    emit({ reqId: 1, kind: "reasoning", delta: "thought" });
    emit({ reqId: 1, kind: "error", code: "ai_http", error: "broken" });
    const text = panel.root.querySelector(".ai-msg-assistant .ai-text")!;
    expect(text.textContent).toEqual("字".repeat(200));
    expect(text.childNodes.length).toBe(1);
    expect(panel.root.querySelector(".ai-reason")?.textContent).toBe("thought");
    expect(panel.root.querySelectorAll(".ai-msg-tools button")).toHaveLength(2);
    type(panel, "next");
    send(panel).click();
    expect((h.stream.mock.calls[1][0] as { messages: AiMessage[] }).messages).toHaveLength(2);
  });

  it("does not carry a reasoning-only answer or an empty response into the next request", () => {
    const { panel } = setup();
    type(panel, "first");
    send(panel).click();
    emit({ reqId: 1, kind: "reasoning", delta: "reason" });
    emit({ reqId: 1, kind: "done" });
    type(panel, "second");
    send(panel).click();
    expect((h.stream.mock.calls[1][0] as { messages: AiMessage[] }).messages).toHaveLength(2);
  });
});
