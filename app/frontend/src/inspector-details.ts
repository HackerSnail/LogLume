import { formatSavedAt, humanSize } from "./recovery";

export interface BufferInfo {
  lines: number;
  length: number;
  eol: string;
  dirty: boolean;
}

interface FileInfo {
  id: number;
  path: string | null;
  size: number;
  mtime: number;
  encoding: string;
  invalid: number;
  eol: string;
  totalLines: number;
  indexed: number;
  indexing: boolean;
  incomplete?: boolean;
  monitor?: boolean;
  buffer?: BufferInfo;
}

function section(title: string) {
  const heading = document.createElement("div");
  heading.className = "insp-section";
  heading.textContent = title;
  return heading;
}

/** The inspector owns a small set of live counters, independent of Git and
 * the tag input. Never read document text or rebuild the form on each edit. */
export class InspectorDetails {
  readonly root = document.createElement("div");
  private file?: FileInfo;
  private fields = new Map<string, HTMLElement>();
  private drafts = new Map<number, { path: string; text: string }>();

  constructor(private tags: (path: string) => HTMLElement, private copy: (summary: string) => void) {}

  private set(key: string, text: string, warn = false, title = "") {
    let value = this.fields.get(key);
    if (!value) {
      const row = document.createElement("div");
      row.className = "insp-row";
      const label = document.createElement("span");
      label.className = "insp-key";
      label.textContent = key;
      value = document.createElement("span");
      value.className = "insp-val";
      row.append(label, value);
      this.root.append(row);
      this.fields.set(key, value);
    }
    if (value.textContent !== text) value.textContent = text;
    if (value.title !== title) value.title = title;
    value.classList.toggle("warn", warn);
  }

  private summary() {
    return Array.from(this.fields, ([key, value]) => {
      if (key === "磁盘大小" && this.file?.path) return `${key} ${this.file.size} B`;
      return `${key} ${value.textContent}`;
    }).join("\n");
  }

  private rebuild(file: FileInfo | undefined) {
    const input = this.root.querySelector<HTMLInputElement>(".insp-tag-input");
    if (this.file?.path && input?.value) {
      this.drafts.set(this.file.id, { path: this.file.path, text: input.value });
    }
    this.root.replaceChildren();
    this.fields.clear();
    if (!file) {
      const empty = document.createElement("div");
      empty.className = "insp-empty";
      empty.textContent = "无打开文档";
      this.root.append(empty);
      return;
    }
    const header = section("文档属性");
    header.classList.add("insp-properties");
    const copy = document.createElement("button");
    copy.type = "button";
    copy.textContent = "复制属性";
    copy.title = file.path ? "复制文档属性（含路径）" : "复制文档属性";
    copy.setAttribute("aria-label", copy.title);
    copy.onclick = () => this.copy(this.summary());
    header.append(copy);
    this.root.append(header);
  }

  show(file?: FileInfo) {
    const changed = !file || !this.file || this.file.id !== file.id || this.file.path !== file.path ||
      !!this.file.buffer !== !!file.buffer;
    if (changed) this.rebuild(file);
    this.file = file;
    if (!file) return;
    if (file.buffer) this.set("模式", this.editMode(file.buffer));
    else this.set("模式", file.monitor ? "只读（日志监控）" : "只读（大文件）");
    this.set("磁盘大小", file.path ? humanSize(file.size) : "未保存", false, file.path ? file.size + " B" : "");
    this.set("修改时间", file.path ? formatSavedAt(file.mtime) : "—");
    this.set("编码", file.encoding);
    if (file.buffer) this.counters(file.buffer);
    else {
      this.set("行尾", file.eol.toUpperCase());
      this.set("总行数", file.incomplete ? "索引中断" : (file.indexing ? "约 " : "") + file.totalLines, !!file.incomplete);
      this.set("已索引", String(file.indexed));
    }
    this.set(file.buffer ? "无法映射字符" : "本页无法映射", String(file.invalid), file.invalid > 0);
    this.set("路径", file.path ?? "尚未保存到磁盘", false, file.path ?? "");
    if (!changed || !file.path) return;
    const block = this.tags(file.path);
    const input = block.querySelector<HTMLInputElement>(".insp-tag-input");
    const draft = this.drafts.get(file.id);
    if (input && draft?.path === file.path) input.value = draft.text;
    this.drafts.delete(file.id);
    this.root.append(section("标签"), block);
  }

  private editMode(buffer: BufferInfo) {
    return buffer.dirty ? "编辑（有未保存修改）" : "编辑（可修改）";
  }

  edit(id: number, buffer: BufferInfo) {
    if (this.file?.id !== id || !this.file.buffer) return;
    this.set("模式", this.editMode(buffer));
    this.counters(buffer);
  }

  private counters(buffer: BufferInfo) {
    this.set("行尾", buffer.eol.toUpperCase());
    this.set("总行数", String(buffer.lines));
    this.set("文本长度", buffer.length + " 个 UTF-16 码元", false, "按 UTF-16 码元计数，换行计 1");
  }

  forget(id: number) {
    this.drafts.delete(id);
  }
}
