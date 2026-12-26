// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { confirmUnsaved, documentTitle, draftKey, isDraft, nextDraftName } from "./drafts";

afterEach(() => document.body.replaceChildren());

describe("untitled document keys", () => {
  it("distinguishes identically named drafts without leaking a URI in tooltips", () => {
    const one = draftKey("C:\\tmp\\提取?.tsv", "a");
    expect(one).toBe("untitled://a/提取_.tsv");
    expect(one).not.toBe(draftKey("提取_.tsv", "b"));
    expect(isDraft(one)).toBe(true);
    expect(documentTitle(one)).toBe("提取_.tsv（尚未保存）");
    expect(documentTitle("/logs/data.txt")).toBe("/logs/data.txt");
  });

  it("fills gaps and skips basenames already open on disk", () => {
    expect(nextDraftName([])).toBe("未命名-1.txt");
    expect(nextDraftName(["C:\\a\\未命名-1.txt", draftKey("未命名-3.txt", "a")])).toBe("未命名-2.txt");
  });
});

const button = (id: string) => document.querySelector<HTMLButtonElement>('[data-choice="' + id + '"]')!;

describe("save before closing", () => {
  it("shows one list, guards reentry, saves and returns focus", async () => {
    const prior = document.createElement("button");
    document.body.append(prior);
    prior.focus();
    const choice = confirmUnsaved(["<log>.txt", draftKey("恢复.txt", "private")]);
    expect(document.querySelectorAll("#unsaved-files li")).toHaveLength(2);
    expect(document.querySelector("strong")?.textContent).toBe("<log>.txt");
    expect(document.body.textContent).not.toContain("private");
    expect(document.activeElement).toBe(button("save"));
    expect(button("save").textContent).toBe("全部保存");
    expect(await confirmUnsaved(["third"])).toBe("cancel");
    button("save").click();
    expect(await choice).toBe("save");
    expect(document.activeElement).toBe(prior);
    expect(document.querySelector(".unsaved-prompt")).toBeNull();
  });

  it("cycles focus, cancels on Escape and requires a deliberate discard", async () => {
    const choice = confirmUnsaved(["a"]);
    button("save").dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
    expect(document.activeElement).toBe(button("discard"));
    button("discard").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(await choice).toBe("cancel");
    const discard = confirmUnsaved(["a"]);
    button("discard").click();
    expect(await discard).toBe("discard");
    expect(await confirmUnsaved([])).toBe("discard");
    expect(document.querySelector(".unsaved-prompt")).toBeNull();
  });
});
