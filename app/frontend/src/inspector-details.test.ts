// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { InspectorDetails } from "./inspector-details";

afterEach(() => { document.body.replaceChildren(); });

const buffer = { lines: 5, length: 42, eol: "crlf", dirty: false };
const file = { id: 4, path: "E:/台架/记录.txt", encoding: "GBK", eol: "lf", invalid: 0,
  size: 12345, mtime: 1700000000000, totalLines: 4, indexed: 4, indexing: false };

function setup() {
  const tags = vi.fn(() => {
    const block = document.createElement("div");
    block.innerHTML = '<input class="insp-tag-input">';
    return block;
  });
  const copy = vi.fn();
  const details = new InspectorDetails(tags, copy);
  const { root } = details;
  document.body.append(root);
  const field = (name: string) => [...root.querySelectorAll(".insp-row")]
    .find(el => el.firstElementChild!.textContent === name)?.lastElementChild as HTMLElement | undefined;
  const input = () => root.querySelector<HTMLInputElement>("input")!;
  const button = () => root.querySelector<HTMLButtonElement>("button")!;
  return { details, field, input, button, tags, root, copy };
}

describe("document inspector", () => {
  it("shows live buffer counters independently of the original on-disk index", () => {
    const { details, field, button, copy, input } = setup();
    details.show({ ...file, buffer });
    expect(field("总行数")?.textContent).toBe("5");
    expect(field("已索引")).toBeUndefined();
    expect(field("行尾")?.textContent).toBe("CRLF");
    expect(field("磁盘大小")?.title).toBe("12345 B");
    const value = field("总行数");
    input().value = "do not copy this";
    details.edit(file.id + 1, { ...buffer, lines: 99 });
    expect(value?.textContent).toBe("5");
    details.edit(file.id, { lines: 7, length: 77, eol: "lf", dirty: true });
    expect(field("总行数")).toBe(value);
    expect(value?.textContent).toBe("7");
    expect(field("文本长度")?.textContent).toContain("77");
    expect(field("模式")?.textContent).toContain("未保存");
    expect(field("行尾")?.textContent).toBe("LF");
    button().click();
    const summary = copy.mock.calls[0][0];
    expect(summary).toContain("总行数 7");
    expect(summary).toContain("磁盘大小 12345 B");
    expect(summary).toContain(file.path);
    expect(summary).not.toContain("do not copy");
  });

  it("distinguishes a monitored small log from a large read-only file in the inspector and copy", () => {
    const { details, field, button, copy } = setup();
    details.show({ ...file, monitor: true });
    expect(field("模式")?.textContent).toBe("只读（日志监控）");
    button().click();
    expect(copy.mock.calls[0][0]).toContain("只读（日志监控）");
    details.show(file);
    expect(field("模式")?.textContent).toBe("只读（大文件）");
    details.show({ ...file, buffer });
    expect(field("模式")?.textContent).toBe("编辑（可修改）");
  });

  it("keeps a focused tag input through indexing, tail metadata and a partial read", () => {
    const { details, field, input, tags } = setup();
    details.show({ ...file, indexing: true, totalLines: 100 });
    expect(field("总行数")?.textContent).toBe("约 100");
    const original = input();
    original.value = "未完成";
    original.focus();
    original.setSelectionRange(1, 2);
    details.show({ ...file, indexing: true, totalLines: 100, indexed: 80, invalid: 10 });
    expect(field("已索引")?.textContent).toBe("80");
    expect(field("本页无法映射")?.classList.contains("warn")).toBe(true);
    details.show({ ...file, totalLines: 80, indexed: 80, incomplete: true });
    expect(field("总行数")?.textContent).toBe("索引中断");
    expect(field("总行数")?.classList.contains("warn")).toBe(true);
    details.show({ ...file, totalLines: 120, indexed: 120, size: 70002 });
    expect(field("总行数")?.textContent).toBe("120");
    expect(field("磁盘大小")?.title).toBe("70002 B");
    expect(field("本页无法映射")?.classList.contains("warn")).toBe(false);
    expect(tags).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(original);
    expect(input().value).toBe("未完成");
    expect([input().selectionStart, input().selectionEnd]).toEqual([1, 2]);
  });

  it("keeps pending tags scoped to open files and clears them on close or path changes", () => {
    const { details, input } = setup();
    const other = { ...file, id: 7, path: "other.txt" };
    details.show(file);
    input().value = "tag-a";
    details.show(other);
    expect(input().value).toBe("");
    input().value = "tag-b";
    details.show(file);
    expect(input().value).toBe("tag-a");
    details.forget(other.id);
    details.show(other);
    expect(input().value).toBe("");
    details.show({ ...file, path: "renamed.txt" });
    expect(input().value).toBe("");
  });

  it("clears stale rows on drafts, view mode changes and the last tab closing", () => {
    const { details, field, root, button, copy } = setup();
    details.show(file);
    details.show({ ...file, buffer });
    expect(field("已索引")).toBeUndefined();
    details.show({ ...file, path: null, buffer });
    expect(root.querySelector("input")).toBeNull();
    expect(field("磁盘大小")?.textContent).toBe("未保存");
    button().click();
    expect(copy.mock.calls[0][0]).not.toContain(file.path);
    details.show();
    expect(root.textContent).toBe("无打开文档");
    expect(root.querySelector("button")).toBeNull();
  });
});
