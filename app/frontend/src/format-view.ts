import { isolateHistory } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { runTextJob } from "./text-job";
import { selectionInputs } from "./replace-job";
import type { JsonCommand } from "./json-format";
import type { FormatIssue, FormatPlan } from "./format-plan";
import FormatWorker from "./format.worker?worker&inline";
import "./format-view.css";

interface Host {
  view: EditorView;
  current(): boolean;
  anchors(): number[];
  notify(message: string): void;
  closed(): void;
}

const template = `
  <div role="status"></div>
  <button data-action="prev" hidden aria-label="上一个错误" title="上一个错误">↑</button>
  <button data-action="next" hidden aria-label="下一个错误" title="下一个错误">↓</button>
  <button data-action="copy" hidden>复制问题位置</button>
  <button data-action="close">停止</button>`;

export class FormatBar {
  readonly root = document.createElement("section");
  private readonly abort = new AbortController();
  private readonly note: HTMLElement;
  private readonly doc;
  private readonly selection;
  private reveal?: ReturnType<typeof setTimeout>;

  constructor(readonly id: number, private host: Host) {
    this.root.className = "format-bar";
    this.root.hidden = true;
    this.root.innerHTML = template;
    this.note = this.root.querySelector("[role=status]")!;
    this.doc = host.view.state.doc;
    this.selection = host.view.state.selection;
    this.button("close").onclick = () => {
      this.close();
      this.host.view.focus();
    };
    this.root.onkeydown = e => {
      if (e.key === "Escape" && !e.isComposing) {
        e.preventDefault();
        this.close();
        this.host.view.focus();
      }
    };
  }

  private button(name: string): HTMLButtonElement { return this.root.querySelector(`[data-action=${name}]`)!; }

  close(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    clearTimeout(this.reveal);
    this.root.remove();
    this.host.closed();
  }

  private current(): boolean {
    return !this.abort.signal.aborted && this.host.current() && this.host.view.state.doc === this.doc;
  }

  async run(kind: JsonCommand | "sql"): Promise<void> {
    const { view, notify } = this.host;
    const input = selectionInputs(view.state);
    if (!input.length && this.selection.ranges.length > 1) {
      this.close();
      notify("当前有多个光标，请先选择需要处理的文字");
      return;
    }
    const scope = input.length ? `${input.length} 个选区` : "全文";
    if (!input.length) input.push({ doc: this.doc, from: 0, to: this.doc.length });
    const check = kind.endsWith("-check");
    const label = kind === "sql" ? "SQL" : kind.startsWith("jsonl") ? "JSON Lines" : "JSON";
    const action = check ? "校验" : kind === "sql" ? "排版" : kind === "json" ? "格式化" : "压缩";
    this.reveal = setTimeout(() => { this.root.hidden = false; }, 150);
    try {
      const options = { kind, anchors: check ? [] : this.host.anchors() };
      const plan = await runTextJob<typeof options, FormatPlan>(() => new FormatWorker(), input, options, this.abort.signal,
        (sent, total) => {
          const status = sent < total ? `正在准备 ${Math.floor(sent / total * 100)}%` : `正在${action} ${label}`;
          this.note.textContent = `${scope} · ${status}`;
        });
      if (!this.current() || !view.state.selection.eq(this.selection)) {
        if (!this.abort.signal.aborted) notify("文档或选区已变化，未处理");
        this.close();
        return;
      }
      if (plan.invalid) {
        this.problems(plan, label);
        return;
      }
      this.close();
      if (!plan.records) { notify("没有可处理的非空记录"); return; }
      const count = plan.records.toLocaleString();
      if (check) { notify(`${label} 校验通过 · 共 ${count} 条`); return; }
      if (!plan.changes.length) { notify(`${label} 无需更改`); return; }
      if (view.state.readOnly || !view.state.facet(EditorView.editable)) { notify("文档只读，未修改"); return; }
      view.dispatch({ changes: plan.changes, annotations: isolateHistory.of("full"), userEvent: "format" });
      view.focus();
      notify(`已${action} ${count} 条 ${label}，可一步撤销`);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) notify(e instanceof Error ? e.message : String(e));
      this.close();
    }
  }

  private problems({ issues, invalid, records }: FormatPlan, label: string): void {
    clearTimeout(this.reveal);
    const view = this.host.view;
    const describe = ({ at, message }: FormatIssue) => {
      const line = this.doc.lineAt(at);
      return `第 ${line.number} 行第 ${at - line.from + 1} 列 · ${message}`;
    };
    const limit = invalid > issues.length ? `，列出前 ${issues.length} 条` : "";
    const reason = label === "SQL" ? "无法处理" : "无效";
    const summary = `${label} · ${records.toLocaleString()} 条中有 ${invalid.toLocaleString()} 条${reason}${limit}`;
    let index = 0;
    const jump = (step: number) => {
      if (!this.current()) { this.close(); return; }
      index = (index + issues.length + step) % issues.length;
      const issue = issues[index];
      const which = issues.length > 1 ? `${index + 1}/${issues.length} · ` : "";
      this.note.textContent = `${summary}，原文未改动\n${which}${describe(issue)}`;
      view.dispatch({ selection: { anchor: issue.at }, userEvent: "navigate.diagnostic",
        effects: EditorView.scrollIntoView(issue.at, { y: "center" }) });
      view.focus();
    };
    this.button("close").textContent = "关闭";
    this.button("copy").hidden = false;
    this.button("copy").onclick = async () => {
      if (!this.current()) return;
      try {
        await navigator.clipboard.writeText([summary, ...issues.map(describe)].join("\n"));
        this.host.notify("已复制问题位置");
      } catch { this.host.notify("剪贴板不可用"); }
    };
    for (const name of ["prev", "next"]) {
      this.button(name).hidden = issues.length < 2;
      this.button(name).onclick = () => jump(name === "prev" ? -1 : 1);
    }
    this.root.hidden = false;
    this.root.classList.add("invalid");
    jump(0);
  }
}
