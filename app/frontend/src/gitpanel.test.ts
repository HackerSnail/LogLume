// @vitest-environment jsdom
// Git inspector parity checks (NoteLume's head / changes / graph / diff /
// commit-detail blocks). IPC is mocked at the module boundary; the real git2
// paths are covered by `gitinfo.rs`'s `status_log_diff_and_commit_all` test.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GitAbortPlan,
  GitBranchInfo,
  GitCommit,
  GitConflictPlan,
  GitDiffPreview,
  GitDiscardPlan,
  GitFileChange,
  GitInfo,
  GitRemoteStatus,
} from "./ipc";

const probe = vi.fn<(path: string, history?: boolean) => Promise<GitInfo>>();
const status = vi.fn<(root: string) => Promise<GitFileChange[]>>();
const log = vi.fn<(root: string, limit: number) => Promise<GitCommit[]>>();
const commitChanges = vi.fn<(root: string, msg: string, scope: string, revision: string, name?: string, email?: string) => Promise<string>>();
const commitFiles = vi.fn<(root: string, id: string) => Promise<{ path: string; kind: string }[]>>();
const diffFile = vi.fn<(root: string, file: string, against: string) => Promise<GitDiffPreview>>();
const init = vi.fn<(path: string) => Promise<void>>();
const ask = vi.fn<(msg: string, opts?: unknown) => Promise<boolean>>();
let mergeInfo: { subject: string; incoming: string[] } | undefined;
let draftKey = "main";
const remoteStatus = vi.fn<(root: string) => Promise<GitRemoteStatus>>();
const branches = vi.fn<(root: string) => Promise<GitBranchInfo[]>>();
const checkoutBranch = vi.fn<(root: string, name: string, force?: boolean) => Promise<string>>();
const checkoutCommit = vi.fn<(root: string, id: string, force?: boolean) => Promise<string>>();
const revertCommit = vi.fn<(root: string, id: string) => Promise<string>>();
const stagePath = vi.fn<(root: string, path: string) => Promise<void>>();
const unstagePath = vi.fn<(root: string, path: string) => Promise<void>>();
const discardPlan = vi.fn<(root: string, path: string, workingOnly: boolean) => Promise<GitDiscardPlan>>();
const discardPath = vi.fn<(root: string, path: string, confirmed: boolean, workingOnly: boolean, revision: string) => Promise<void>>();
const worktreeFile = vi.fn<(root: string, path: string) => Promise<{ absolute: string; marker_line: number | null }>>();
const conflictPlan = vi.fn<(root: string, path: string, side: string, dirty: number[]) => Promise<GitConflictPlan>>();
const resolveConflict = vi.fn<(root: string, path: string, side: string, confirmed: boolean, revision: string, dirty: number[]) => Promise<void>>();
const fetchRemote = vi.fn<(root: string) => Promise<string>>();
const pullRemote = vi.fn<(root: string) => Promise<{ status: string; message: string }>>();
const pushRemote = vi.fn<(root: string, setUpstream?: boolean) => Promise<string>>();
const mergeCommit = vi.fn<(root: string, msg: string, revision: string) => Promise<string>>();
const abortPlan = vi.fn<(root: string, dirty: number[]) => Promise<GitAbortPlan>>();
const mergeAbort = vi.fn<(root: string, confirmed: boolean, revision: string, dirty: number[]) => Promise<void>>();
const branchCreate = vi.fn<
  (root: string, name: string, startPoint?: string, checkout?: boolean) => Promise<string>
>();
const remotes = vi.fn<(root: string) => Promise<{ name: string; url: string }[]>>();
const remoteAdd = vi.fn<(root: string, name: string, url: string) => Promise<void>>();
const remoteSetUrl = vi.fn<(root: string, name: string, url: string) => Promise<void>>();
const remoteRemove = vi.fn<(root: string, name: string) => Promise<{ name: string; url: string }[]>>();

class FakeIpcError extends Error {
  zh: string;
  payload: { code?: string };
  constructor(zh: string, code?: string) {
    super(zh);
    this.zh = zh;
    this.payload = { code };
  }
}

vi.mock("./ipc", () => ({
  gitProbe: (p: string, history?: boolean) => probe(p, history),
  gitStatus: async (r: string) => {
    const rows = await status(r);
    return {
      total: rows.length, rows, revision: "index", all_revision: "snapshot",
      merge: mergeInfo, draft_key: draftKey,
      staged: rows.filter(c => c.staged).length,
      untracked: rows.filter(c => c.kind === "untracked").length,
      conflicts: rows.filter(c => c.kind === "conflicted").length,
    };
  },
  gitLog: (r: string, l: number) => log(r, l),
  gitCommitChanges: (...args: Parameters<typeof commitChanges>) => commitChanges(...args),
  gitCommitFiles: (r: string, i: string) => commitFiles(r, i),
  gitDiffFile: (r: string, f: string, a: string) => diffFile(r, f, a),
  gitInit: (p: string) => init(p),
  gitRemoteStatus: (r: string) => remoteStatus(r),
  gitBranches: (r: string) => branches(r),
  gitCheckoutBranch: (r: string, n: string, f?: boolean) => checkoutBranch(r, n, f),
  gitCheckoutCommit: (r: string, i: string, f?: boolean) => checkoutCommit(r, i, f),
  gitRevertCommit: (r: string, i: string) => revertCommit(r, i),
  gitStagePath: (r: string, p: string) => stagePath(r, p),
  gitUnstagePath: (r: string, p: string) => unstagePath(r, p),
  gitDiscardPlan: (...args: Parameters<typeof discardPlan>) => discardPlan(...args),
  gitDiscardPath: (...args: Parameters<typeof discardPath>) => discardPath(...args),
  gitWorktreeFile: (...args: Parameters<typeof worktreeFile>) => worktreeFile(...args),
  gitConflictPlan: (...args: Parameters<typeof conflictPlan>) => conflictPlan(...args),
  gitResolveConflict: (...args: Parameters<typeof resolveConflict>) => resolveConflict(...args),
  gitFetch: (r: string) => fetchRemote(r),
  gitPull: (r: string) => pullRemote(r),
  gitPush: (r: string, u?: boolean) => pushRemote(r, u),
  gitMergeCommit: (...args: Parameters<typeof mergeCommit>) => mergeCommit(...args),
  gitMergeAbortPlan: (...args: Parameters<typeof abortPlan>) => abortPlan(...args),
  gitMergeAbort: (...args: Parameters<typeof mergeAbort>) => mergeAbort(...args),
  gitBranchCreate: (r: string, n: string, s?: string, c?: boolean) => branchCreate(r, n, s, c),
  gitRemotes: (r: string) => remotes(r),
  gitRemoteAdd: (r: string, n: string, u: string) => remoteAdd(r, n, u),
  gitRemoteSetUrl: (r: string, n: string, u: string) => remoteSetUrl(r, n, u),
  gitRemoteRemove: (r: string, n: string) => remoteRemove(r, n),
  IpcError: FakeIpcError,
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: (m: string, o?: unknown) => ask(m, o) }));

const { mountGitPanel, branchNameError, remoteNameError, remoteUrlError } =
  await import("./gitpanel");

const emptyInfo: GitInfo = {
  repo: false,
};

function repoInfo(overrides: Partial<GitInfo> = {}): GitInfo {
  return {
    repo: true,
    root: "/repo/",
    branch: "main",
    identity: { name: "Tester", email: "tester@example.com" },
    ...overrides,
  };
}

function change(path: string, kind: string, staged = false): GitFileChange {
  return { path, kind, staged };
}

function commit(id: string, summary: string, parents: string[] = []): GitCommit {
  return {
    id,
    id_short: id.slice(0, 7),
    summary,
    author_name: "Tester",
    author_email: "tester@example.com",
    time: Math.floor(Date.now() / 1000) - 3600,
    parents,
  };
}

function mount(path = "/repo/a.log", hooks: Partial<import("./gitpanel").GitPanelHooks> = {}): { box: HTMLElement; toast: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  const box = document.createElement("div");
  box.id = "insp-git";
  document.body.append(box);
  const toast = vi.fn();
  const error = vi.fn();
  mountGitPanel(box, path, { toast, error, ...hooks });
  return { box, toast, error };
}

/** Two macrotasks: probe resolves, then status+log (Promise.all) resolves. */
async function settle(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

// Node 26 defines a `localStorage` global that is `undefined` unless
// `--localstorage-file` is passed, and vitest's jsdom origin makes jsdom's
// Storage throw. Give this suite a minimal in-memory Storage instead.
const storage = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    get length() {
      return storage.size;
    },
    clear: () => storage.clear(),
    getItem: (key: string) => storage.get(key) ?? null,
    key: (index: number) => Array.from(storage.keys())[index] ?? null,
    removeItem: (key: string) => {
      storage.delete(key);
    },
    setItem: (key: string, value: string) => {
      storage.set(key, String(value));
    },
  } satisfies Storage,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.body.textContent = "";
  ask.mockResolvedValue(true);
  mergeInfo = undefined;
  draftKey = "main";
  remoteStatus.mockResolvedValue({
    has_remote: true,
    remote: "origin",
    branch: "main",
    detached: false,
    has_upstream: true,
    upstream: "origin/main",
    ahead: 0,
    behind: 0,
  });
  branches.mockResolvedValue([]);
  checkoutBranch.mockResolvedValue("main");
  stagePath.mockResolvedValue(undefined);
  unstagePath.mockResolvedValue(undefined);
  discardPlan.mockResolvedValue({ staged: false, worktree: true, bytes: 12, effect: "head", revision: "live" });
  discardPath.mockResolvedValue(undefined);
  conflictPlan.mockResolvedValue({ revision: "checked", index_revision: "index", bytes: 12, target_id: "a1234567890", target_bytes: 0 });
  resolveConflict.mockResolvedValue(undefined);
  fetchRemote.mockResolvedValue("已从 origin 获取最新引用");
  pullRemote.mockResolvedValue({ status: "up_to_date", message: "已是最新（origin/main）" });
  pushRemote.mockResolvedValue("已推送 main → origin/main");
  mergeCommit.mockResolvedValue("abc1234");
  abortPlan.mockResolvedValue({ revision: "review", index_revision: "index", restore: ["old"], remove: ["new"], index_only: ["later"], preserved: 4 });
  mergeAbort.mockResolvedValue(undefined);
  branchCreate.mockResolvedValue("已创建并切换到分支 feat/x（起点 abc1234）");
  remotes.mockResolvedValue([{ name: "origin", url: "https://example.com/a.git" }]);
  remoteAdd.mockResolvedValue(undefined);
  remoteSetUrl.mockResolvedValue(undefined);
  remoteRemove.mockResolvedValue([]);
});

describe("Git panel parity", () => {
  it("reads current-path history on demand and opens the exact commit patch", async () => {
    const info = repoInfo({ relative_path: "a.log", file_status: "未暂存修改" });
    const last = { hash: "891abc0", id: "891abc0123456", subject: "specific change", time: 123 };
    probe.mockResolvedValueOnce(info).mockResolvedValueOnce({ ...info, last_commit: last });
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    diffFile.mockResolvedValue({ patch: "file patch", notice: null });
    const { box } = mount();
    await settle();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith("/repo/a.log", undefined);
    expect(box.querySelector(".git-current")?.textContent).toContain("未暂存修改");
    const button = box.querySelector<HTMLButtonElement>(".git-current button")!;
    button.click();
    await settle();
    expect(probe).toHaveBeenLastCalledWith("/repo/a.log", true);
    expect(button.textContent).toContain("specific change");
    button.click();
    await settle();
    expect(diffFile).toHaveBeenCalledWith("/repo/", "a.log", last.id);
  });

  it("does not start additional reads when the inspector closes during the probe", async () => {
    let resolve!: (info: GitInfo) => void;
    probe.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
    const host = document.createElement("div");
    document.body.append(host);
    const dispose = mountGitPanel(host, "/hidden/file.log", { toast: vi.fn(), error: vi.fn() });
    dispose();
    resolve(repoInfo());
    await settle();
    expect(status).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(remoteStatus).not.toHaveBeenCalled();
  });

  it("renders the non-repo head, hint and initialises through the same button", async () => {
    probe.mockResolvedValue(emptyInfo);
    const { box, toast } = mount("/plain/a.log");
    await settle();

    expect(box.className).toBe("git-panel");
    expect(box.querySelector(".git-branch")?.textContent).toBe("未检测到 Git 仓库");
    expect(box.querySelector(".git-empty")?.textContent).toContain("不是 Git 仓库");

    const initBtn = box.querySelector<HTMLButtonElement>(".git-btn");
    expect(initBtn?.textContent).toBe("初始化仓库");
    initBtn?.click();
    await settle();

    expect(ask).toHaveBeenCalledOnce();
    expect(init).toHaveBeenCalledWith("/plain/a.log");
    expect(toast).toHaveBeenCalledWith("已初始化仓库");
  });

  it("shows change count, folding lists, HEAD pill and coloured diff", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("a.log", "modified"), change("b.log", "untracked", true), change("c.log", "conflicted")]);
    log.mockResolvedValue([commit("abcdef0123456", "first"), commit("0123456789abc", "second", ["abcdef0123456"])]);
    diffFile.mockResolvedValue({ patch: "--- a/a.log\n+++ b/a.log\n@@ -1 +1 @@\n-old\n+new", notice: null });

    const { box } = mount();
    await settle();

    expect(box.querySelector(".git-branch-name")?.textContent).toBe("main");
    expect(box.querySelector(".git-count")?.textContent).toBe("3 项改动");
    expect(box.querySelectorAll(".git-fold-bar")).toHaveLength(2);
    expect(box.querySelectorAll(".git-fold-badge")).toHaveLength(2);
    expect(box.querySelectorAll(".git-badge-modified")).toHaveLength(1);
    expect(box.querySelectorAll(".git-badge-untracked")).toHaveLength(1);
    expect(box.querySelectorAll(".git-conflict")).toHaveLength(1);
    expect(box.querySelector(".git-branch-pill")?.textContent).toBe("main");
    expect(box.querySelectorAll(".git-graph .git-item")).toHaveLength(2);
    expect(box.querySelectorAll(".git-graph svg line").length).toBeGreaterThan(0);

    // Folding hides the rows and persists like NoteLume's localStorage fold.
    const bar = box.querySelector<HTMLButtonElement>(".git-fold-bar");
    bar?.click();
    expect((box.querySelectorAll(".git-list")[0] as HTMLElement).hidden).toBe(true);
    expect(localStorage.getItem("lumelog.git-fold.changes")).toBe("1");
    bar?.click();

    // Change row opens the shared diff box with the kind-labelled header.
    (box.querySelectorAll(".git-list")[0].querySelector(".git-item") as HTMLElement).click();
    await settle();
    const diff = box.querySelector(".git-diff") as HTMLElement;
    expect(diff.hidden).toBe(false);
    expect(diff.querySelector(".git-diff-title")?.textContent).toBe("修改：a.log");
    expect(diff.querySelectorAll(".git-diff-add")).toHaveLength(1);
    expect(diff.querySelectorAll(".git-diff-del")).toHaveLength(1);
    expect(diff.querySelectorAll(".git-diff-hunk")).toHaveLength(1);

    // Commit click reuses the box for the detail + file list.
    commitFiles.mockResolvedValue([{ path: "a.log", kind: "M" }]);
    (box.querySelectorAll(".git-graph .git-item")[0] as HTMLElement).click();
    await settle();
    expect(diff.querySelector(".git-diff-title")?.textContent).toBe("提交 abcdef0");
    const keys = [...diff.querySelectorAll(".git-detail-k")].map((n) => n.textContent);
    expect(keys).toEqual(["提交", "摘要", "作者", "时间", "变更文件"]);
    expect(diff.querySelectorAll(".git-commit-file")).toHaveLength(1);
  });

  it("previews the selected commit and returns to its file page using cached details", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    const id = "abcdef0123456789012345678901234567890123";
    log.mockResolvedValue([commit(id, "historical")]);
    commitFiles.mockResolvedValue(Array.from({ length: 61 }, (_, i) => ({ path: "file" + i, kind: "D" })));
    diffFile.mockResolvedValue({ patch: "diff --git file60\n@@ -1 +1 @@\n---text\n+++text\n", notice: "已截断" });
    const { box } = mount();
    await settle();
    box.querySelector<HTMLElement>(".git-commit")!.click();
    await settle();
    expect(box.querySelectorAll(".git-commit-file")).toHaveLength(60);
    box.querySelector<HTMLButtonElement>(".git-commit-files .git-btn:last-child")!.click();
    const file = box.querySelector<HTMLButtonElement>(".git-commit-file")!;
    file.click();
    await settle();
    expect(diffFile).toHaveBeenCalledWith("/repo/", "file60", id);
    expect(box.querySelector(".git-diff-del")!.textContent).toBe("---text");
    expect(box.querySelector(".git-diff-add")!.textContent).toBe("+++text");
    expect(box.querySelector(".git-preview-notice")!.textContent).toBe("已截断");
    box.querySelector<HTMLButtonElement>(".git-preview-tools button")!.click();
    expect(document.activeElement).toBe(file);
    expect(box.querySelectorAll(".git-commit-file")).toHaveLength(1);
    expect(commitFiles).toHaveBeenCalledTimes(1);
  });

  it("cannot reopen a dismissed preview or overwrite a more recent selection", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("a", "modified"), change("b", "untracked")]);
    log.mockResolvedValue([]);
    let first!: (d: GitDiffPreview) => void, second!: (d: GitDiffPreview) => void;
    diffFile.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
    const { box, error } = mount();
    await settle();
    const [a, b] = box.querySelectorAll<HTMLElement>(".git-item");
    a.click();
    b.click();
    first({ patch: "stale", notice: null });
    await settle();
    expect(box.querySelector(".git-diff-title")!.textContent).toContain("b");
    expect(box.textContent).not.toContain("stale");
    box.querySelector<HTMLButtonElement>(".git-diff-close")!.click();
    second({ patch: "outdated", notice: null });
    await settle();
    expect(box.querySelector<HTMLElement>(".git-diff")!.hidden).toBe(true);
    expect(box.textContent).not.toContain("outdated");
    expect(error).not.toHaveBeenCalled();
  });

  it("offers retry and explains omitted files without claiming no changes", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("big.log", "untracked")]);
    log.mockResolvedValue([]);
    diffFile.mockRejectedValueOnce(new Error("读取错误")).mockResolvedValueOnce({ patch: "", notice: "超过 4 MiB" });
    const { box } = mount();
    await settle();
    box.querySelector<HTMLElement>(".git-item")!.click();
    await settle();
    expect(box.textContent).toContain("读取错误");
    box.querySelector<HTMLButtonElement>(".git-preview-tools button")!.click();
    await settle();
    expect(box.textContent).toContain("超过 4 MiB");
    expect(box.textContent).not.toContain("无差异");
    expect(box.querySelector(".git-preview-tools button")).toBeNull();
  });

  it("right-click a change row: one shared menu, danger discard still confirms", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("a.log", "modified")]);
    log.mockResolvedValue([]);

    const { box } = mount();
    await settle();

    const row = box.querySelector(".git-list .git-item") as HTMLElement;
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
    );
    const menu = document.querySelector(".ctx-menu") as HTMLElement;
    expect(menu.getAttribute("aria-label")).toBe("文件改动");
    expect([...menu.querySelectorAll(".ctx-menu-item")].map((n) => n.textContent)).toEqual([
      "查看差异",
      "暂存此文件",
      "复制路径",
      "丢弃此文件的改动",
    ]);
    expect(menu.querySelectorAll(".ctx-menu-item.danger")).toHaveLength(1);

    (menu.querySelectorAll(".ctx-menu-item")[3] as HTMLButtonElement).click();
    await settle();
    expect(ask).toHaveBeenCalledOnce();
    expect(discardPath).toHaveBeenCalledWith("/repo/", "a.log", true, false, "live");
  });

  it("keeps partial changes staged by default and puts full discard behind a distinct confirmation", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([{ ...change("a.log", "modified", true), worktree: "modified" }]);
    log.mockResolvedValue([]);
    discardPlan.mockResolvedValueOnce({ staged: true, worktree: true, bytes: 22, effect: "index", revision: "partial" })
      .mockResolvedValueOnce({ staged: true, worktree: true, bytes: 22, effect: "head", revision: "full" });
    const { box } = mount();
    await settle();
    box.querySelector<HTMLButtonElement>('[title="仅丢弃未暂存改动"]')!.click();
    await settle();
    expect(discardPlan).toHaveBeenCalledWith("/repo/", "a.log", true);
    expect(ask.mock.calls[0][0]).toContain("保留已暂存的改动");
    expect(ask.mock.calls[0][0]).toContain("22 字节");
    expect(discardPath).toHaveBeenCalledWith("/repo/", "a.log", true, true, "partial");
    box.querySelector<HTMLElement>(".git-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const actions = [...document.querySelectorAll<HTMLButtonElement>(".ctx-menu-item.danger")];
    expect(actions.map(b => b.textContent)).toEqual(["仅丢弃未暂存改动", "丢弃此文件的全部改动"]);
    actions[1].click();
    await settle();
    expect(ask.mock.calls[1][0]).toContain("同时还原暂存区和磁盘文件");
    expect(discardPath).toHaveBeenLastCalledWith("/repo/", "a.log", true, false, "full");
  });

  it("mentions recreated files explicitly and never discards after cancellation or panel replacement", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([{ ...change("name.log", "deleted", true), worktree: "untracked" }]);
    log.mockResolvedValue([]);
    discardPlan.mockResolvedValue({ staged: true, worktree: true, bytes: 97, effect: "remove", revision: "safe" });
    const { box } = mount();
    await settle();
    const remove = () => box.querySelector<HTMLButtonElement>('[title="仅丢弃未暂存改动"]')!.click();
    ask.mockResolvedValueOnce(false);
    remove();
    await settle();
    expect(ask.mock.calls[0][0]).toContain("保留暂存的删除");
    expect(ask.mock.calls[0][1]).toMatchObject({ okLabel: "确认删除" });
    expect(discardPath).not.toHaveBeenCalled();
    let answer!: (v: boolean) => void;
    ask.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    remove();
    remove();
    await settle();
    expect(ask).toHaveBeenCalledTimes(2);
    box.remove();
    answer(true);
    await settle();
    expect(discardPath).not.toHaveBeenCalled();
  });

  it("refreshes a stale scope or disk version and hides discard tools for unresolved conflicts", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValueOnce([change("a", "modified")])
      .mockResolvedValueOnce([change("a", "new", true)])
      .mockResolvedValue([change("a", "conflicted")]);
    log.mockResolvedValue([]);
    const plan: GitDiscardPlan = { staged: true, worktree: false, bytes: 2, effect: "remove", revision: "v1" };
    discardPlan.mockResolvedValue(plan);
    const { box, error } = mount();
    await settle();
    const discard = () => box.querySelector<HTMLButtonElement>('[title="丢弃此文件的改动"]')!.click();
    discard();
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(discardPath).not.toHaveBeenCalled();
    discardPath.mockRejectedValueOnce(new Error("文件已变化"));
    discard();
    await settle();
    expect(error).toHaveBeenCalledOnce();
    expect(status).toHaveBeenCalledTimes(3);
    box.querySelector<HTMLElement>(".git-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    expect(document.querySelector(".ctx-menu")!.textContent).not.toContain("丢弃");
    expect(box.querySelector('[title="丢弃此文件的改动"]')).toBeNull();
  });

  it("right-click a commit row: detail / copy / checkout / revert", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([commit("abcdef0123456", "first")]);

    const { box } = mount();
    await settle();

    const row = box.querySelector(".git-graph .git-item") as HTMLElement;
    row.dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
    );
    const menu = document.querySelector(".ctx-menu") as HTMLElement;
    expect(menu.getAttribute("aria-label")).toBe("提交");
    expect([...menu.querySelectorAll(".ctx-menu-item")].map((n) => n.textContent)).toEqual([
      "查看提交详情",
      "复制短哈希",
      "复制提交信息",
      "检出此提交（分离 HEAD）",
      "还原此提交（生成新提交）",
    ]);
  });

  it("renders empty repo/lists and commits the typed message with Ctrl+Enter", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    commitChanges.mockResolvedValue("deadbee");

    const { box, toast } = mount();
    await settle();

    expect(box.querySelector(".git-count")?.textContent).toBe("工作树干净");
    expect(box.querySelector(".git-empty-inline")?.textContent).toBe("没有改动");
    expect([...box.querySelectorAll(".git-empty-inline")].some((n) => n.textContent === "尚无提交")).toBe(true);
    expect(box.querySelector<HTMLButtonElement>(".git-commit-btn")?.disabled).toBe(true);

    // A draft survives a manual refresh (same repo root key), and the submit
    // button enables once the refreshed status reports a change.
    let ta = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    ta.value = "feat: one";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(box.querySelector<HTMLButtonElement>(".git-commit-btn")?.disabled).toBe(true);

    status.mockResolvedValue([change("a.log", "modified")]);
    (box.querySelector(".git-btn") as HTMLButtonElement).click();
    await settle();
    ta = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    expect(box.querySelector<HTMLOptionElement>(".git-commit-scope option:checked")?.textContent).toBe("暂存并提交全部（1）");
    expect(ta.value).toBe("feat: one");
    expect(box.querySelector<HTMLButtonElement>(".git-commit-btn")?.disabled).toBe(false);
    ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    await settle();

    expect(commitChanges).toHaveBeenCalledWith("/repo/", "feat: one", "all", "snapshot", undefined, undefined);
    expect(toast).toHaveBeenCalledWith("已提交 deadbee");
    expect(box.querySelector<HTMLTextAreaElement>(".git-commit-input")?.value).toBe("");
    expect(box.querySelector(".git-count")?.textContent).toBe("1 项改动");
  });

  it("separates the two versions of a partially staged file and commits only its index", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([{ ...change("a.txt", "modified", true), worktree: "modified" }, change("log", "untracked")]);
    log.mockResolvedValue([]);
    diffFile.mockImplementation(async (_r, _f, ref) => ({ patch: ref, notice: null }));
    commitChanges.mockResolvedValue("cc1234");
    const { box } = mount();
    await settle();
    expect(box.querySelector(".git-phase")?.textContent).toBe("部分暂存");
    expect(box.querySelector<HTMLSelectElement>(".git-commit-scope")?.value).toBe("staged");
    box.querySelector<HTMLButtonElement>(".git-path")!.click();
    await settle();
    expect(box.querySelector(".git-diff-pre")?.textContent).toBe("INDEX");
    for (const target of ["WORKTREE", "HEAD", "INDEX"]) {
      const select = box.querySelector<HTMLSelectElement>(".git-preview-scope")!;
      select.value = target;
      select.dispatchEvent(new Event("change"));
      await settle();
      expect(diffFile).toHaveBeenLastCalledWith("/repo/", "a.txt", target);
      expect(box.querySelector(".git-diff-pre")?.textContent).toBe(target);
    }
    const msg = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    msg.value = "only the index";
    msg.dispatchEvent(new Event("input"));
    msg.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true }));
    expect(commitChanges).not.toHaveBeenCalled();
    box.querySelector<HTMLButtonElement>(".git-commit-btn")!.click();
    await settle();
    expect(commitChanges).toHaveBeenCalledWith("/repo/", "only the index", "staged", "index", undefined, undefined);
    expect(ask).not.toHaveBeenCalled();
  });

  it("searches all changes beyond 1000 and keeps scope and total independent from the visible page", async () => {
    const rows = Array.from({ length: 1001 }, (_, i) => change("run/" + i + ".txt", "untracked"));
    rows.push({ ...change("bench/信号.txt", "modified", true), worktree: "modified" });
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue(rows);
    const { box } = mount();
    await settle();
    expect(box.querySelector(".git-count")?.textContent).toBe("1002 项改动");
    expect(box.querySelectorAll(".git-list .git-item")).toHaveLength(60);
    const page = box.querySelector<HTMLInputElement>(".git-change-pages input")!;
    page.value = "17";
    page.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    expect(box.querySelectorAll(".git-list .git-item")).toHaveLength(42);
    const group = box.querySelector<HTMLSelectElement>(".git-change-filter select")!;
    group.value = "partial";
    group.dispatchEvent(new Event("change"));
    const search = box.querySelector<HTMLInputElement>(".git-change-filter input")!;
    search.value = "BENCH\\ 信号";
    search.dispatchEvent(new Event("input"));
    expect(box.querySelectorAll(".git-list .git-item")).toHaveLength(1);
    expect(box.querySelector(".git-list .git-path")!.textContent).toBe("bench/信号.txt");
    expect(page.value).toBe("1");
    expect(status).toHaveBeenCalledTimes(1);
    box.querySelector<HTMLButtonElement>('[aria-label="刷新状态"]')!.click();
    await settle();
    expect(box.querySelector<HTMLSelectElement>(".git-change-filter select")!.value).toBe("partial");
    const scope = box.querySelector<HTMLSelectElement>(".git-commit-scope")!;
    scope.value = "all";
    scope.dispatchEvent(new Event("change"));
    const msg = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    msg.value = "all files";
    msg.dispatchEvent(new Event("input"));
    ask.mockResolvedValueOnce(false);
    box.querySelector<HTMLButtonElement>(".git-commit-btn")!.click();
    await settle();
    expect(ask.mock.calls[0][0]).toContain("全部 1002 项变更");
    expect(ask.mock.calls[0][0]).toContain("1001 个未跟踪");
    expect(commitChanges).not.toHaveBeenCalled();
    expect(msg.readOnly).toBe(false);
    expect(msg.value).toBe("all files");
    commitChanges.mockResolvedValue("eef456");
    box.querySelector<HTMLButtonElement>(".git-commit-btn")!.click();
    await settle();
    expect(commitChanges).toHaveBeenCalledWith("/repo/", "all files", "all", "snapshot", undefined, undefined);
  });

  it("never commits conflicts or the contents of a panel replaced during confirmation", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValueOnce([change("first", "conflicted")]).mockResolvedValue([change("new", "untracked")]);
    const { box } = mount();
    await settle();
    const type = () => {
      const msg = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
      msg.value = "wait for confirmation";
      msg.dispatchEvent(new Event("input"));
      return box.querySelector<HTMLButtonElement>(".git-commit-btn")!;
    };
    expect(type().disabled).toBe(true);
    box.querySelector<HTMLButtonElement>('[aria-label="刷新状态"]')!.click();
    await settle();
    let confirm!: (ok: boolean) => void;
    ask.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    type().click();
    box.remove();
    confirm(true);
    await settle();
    expect(commitChanges).not.toHaveBeenCalled();
  });

  it("stages, discards after confirmation, shows ahead/behind and switches branch", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("a.log", "modified"), change("b.log", "untracked")]);
    log.mockResolvedValue([]);
    remoteStatus.mockResolvedValue({
      has_remote: true,
      remote: "origin",
      branch: "main",
      detached: false,
      has_upstream: true,
      upstream: "origin/main",
      ahead: 1,
      behind: 2,
    });
    branches.mockResolvedValue([
      { name: "main", current: true, remote: false, upstream: "origin/main" },
      { name: "feature", current: false, remote: false },
    ]);
    checkoutBranch.mockResolvedValue("feature");

    const { box, toast } = mount();
    await settle();

    expect(box.querySelector(".git-sync-ahead")?.textContent).toBe("1");
    expect(box.querySelector(".git-sync-behind")?.textContent).toBe("2");
    expect(box.querySelectorAll(".git-sync-btn")).toHaveLength(3);

    const changes = () => box.querySelectorAll(".git-list")[0];
    const rowFor = (path: string): HTMLElement =>
      [...changes().querySelectorAll<HTMLElement>(".git-item")].find(
        (r) => r.querySelector(".git-path")?.textContent === path,
      )!;

    // Stage tool → git_stage_path, then the panel reloads.
    rowFor("a.log")
      .querySelector<HTMLButtonElement>('.git-row-tool[title="暂存此文件"]')!
      .click();
    await settle();
    expect(stagePath).toHaveBeenCalledWith("/repo/", "a.log");
    expect(toast).toHaveBeenCalledWith("已暂存：a.log");

    discardPlan.mockResolvedValueOnce({ staged: false, worktree: true, bytes: 21, effect: "remove", revision: "untracked" });
    // Discard asks first, then passes confirmed=true (backend second gate).
    rowFor("b.log")
      .querySelector<HTMLButtonElement>('.git-row-tool[title="丢弃此文件的改动"]')!
      .click();
    await settle();
    expect(ask).toHaveBeenCalled();
    expect(ask.mock.calls[0][0]).toContain("删除此未跟踪文件");
    expect(discardPath).toHaveBeenCalledWith("/repo/", "b.log", true, false, "untracked");
    expect(toast).toHaveBeenCalledWith("已丢弃改动：b.log");

    // Branch menu lists local branches and switches on click.
    (box.querySelector(".git-branch-btn") as HTMLButtonElement).click();
    await settle();
    expect(branches).toHaveBeenCalledWith("/repo/");
    const feature = [...box.querySelectorAll<HTMLElement>(".git-branch-row")].find(
      (r) => r.textContent?.includes("feature"),
    )!;
    feature.click();
    await settle();
    expect(checkoutBranch).toHaveBeenCalledWith("/repo/", "feature", false);
    expect(toast).toHaveBeenCalledWith("已切换到分支 feature");
  });

  it("compares a conflict by stage and reviews deletion directly from the preview", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([{ ...change("edit.log", "conflicted"), conflict: { ours: true, theirs: false, base: true } }]);
    diffFile.mockResolvedValue({ patch: "--- ours/edit.log\n+++ /dev/null\n@@ -1 +0,0 @@\n-gone\n", notice: null, index_revision: "index" });
    const { box } = mount();
    await settle();
    box.querySelector<HTMLButtonElement>(".git-path")!.click();
    await settle();
    expect(diffFile).toHaveBeenCalledWith("/repo/", "edit.log", "CONFLICT_SIDES");
    const scope = () => box.querySelector<HTMLSelectElement>('[aria-label="冲突对比范围"]')!;
    expect([...scope().options].map(o => o.text)).toEqual(["本地 → 对方", "共同版本 → 本地", "共同版本 → 对方"]);
    for (const key of ["CONFLICT_OURS", "CONFLICT_THEIRS"]) {
      scope().value = key;
      scope().dispatchEvent(new Event("change"));
      await settle();
      expect(document.activeElement).toBe(scope());
      expect(scope().value).toBe(key);
      expect(diffFile).toHaveBeenLastCalledWith("/repo/", "edit.log", key);
    }
    expect(box.querySelector(".git-diff-del")?.textContent).toBe("-gone");
    const remove = box.querySelector<HTMLButtonElement>(".git-conflict-pick .danger")!;
    expect(remove.textContent).toBe("按对方删除");
    conflictPlan.mockResolvedValueOnce({ revision: "remove", index_revision: "index", bytes: 42, target_id: null, target_bytes: null });
    remove.click();
    await settle();
    expect(ask.mock.calls[0][0]).toContain("删除磁盘文件");
    expect(resolveConflict).toHaveBeenCalledWith("/repo/", "edit.log", "theirs", true, "remove", []);
  });

  it("offers only refresh for a stale conflict preview and cancels if closed during review", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([change("edited", "conflicted")]);
    diffFile.mockResolvedValueOnce({ patch: "outdated", notice: null, index_revision: "changed" })
      .mockResolvedValue({ patch: "", notice: "二进制", index_revision: "index" });
    const { box } = mount();
    await settle();
    const open = () => box.querySelector<HTMLButtonElement>(".git-path")!.click();
    open();
    await settle();
    expect(box.textContent).not.toContain("outdated");
    expect(box.textContent).toContain("冲突版本已变化");
    expect(box.querySelector(".git-conflict-pick")).toBeNull();
    box.querySelector<HTMLButtonElement>(".git-preview-tools .git-btn")!.click();
    await settle();
    expect(status).toHaveBeenCalledTimes(2);
    open();
    await settle();
    expect(box.querySelector(".git-preview-notice")?.textContent).toBe("二进制");
    let answer!: (ok: boolean) => void;
    ask.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    box.querySelector<HTMLButtonElement>(".git-conflict-pick .git-btn")!.click();
    await settle();
    box.querySelector<HTMLButtonElement>(".git-diff-close")!.click();
    answer(true);
    await settle();
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("opens the first marker and checks dirty tabs again before staging the saved merge", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([change("manual.txt", "conflicted")]);
    diffFile.mockResolvedValue({ patch: "patch", notice: null, index_revision: "index" });
    worktreeFile.mockResolvedValueOnce({ absolute: "/repo/manual.txt", marker_line: 74 });
    const openFile = vi.fn(async () => {});
    const dirtyDocs = vi.fn().mockReturnValueOnce([4, 9]).mockReturnValue([11]);
    const { box, toast } = mount("/repo/main", { openFile, dirtyDocs });
    await settle();
    box.querySelector<HTMLButtonElement>(".git-path")!.click();
    await settle();
    const [open, done] = box.querySelectorAll<HTMLButtonElement>(".git-conflict-manual button");
    open.click();
    await settle();
    expect(worktreeFile).toHaveBeenCalledWith("/repo/", "manual.txt");
    expect(openFile).toHaveBeenCalledWith("/repo/manual.txt", 74);
    conflictPlan.mockResolvedValueOnce({ revision: "save", index_revision: "index", bytes: 0, target_id: null, target_bytes: null });
    done.click();
    await settle();
    expect(conflictPlan).toHaveBeenCalledWith("/repo/", "manual.txt", "worktree", [4, 9]);
    expect(ask.mock.calls[0][0]).toContain("已保存的磁盘内容");
    expect(ask.mock.calls[0][1]).toMatchObject({ okLabel: "暂存并标记已解决" });
    expect(resolveConflict).toHaveBeenCalledWith("/repo/", "manual.txt", "worktree", true, "save", [11]);
    expect(toast).toHaveBeenCalledWith("已暂存手工合并结果：manual.txt");
  });

  it("stops on markers or unsaved files and explicitly confirms a manual deletion", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([change("ours", "conflicted")]);
    conflictPlan.mockRejectedValueOnce(new FakeIpcError("第 2 行仍有冲突标记", "git_conflict"))
      .mockRejectedValueOnce(new FakeIpcError("未保存", "git_dirty"))
      .mockResolvedValueOnce({ revision: "gone", index_revision: "index", bytes: null, target_id: null, target_bytes: null });
    const { box, error } = mount();
    await settle();
    const choose = () => {
      box.querySelector<HTMLElement>(".git-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
      [...document.querySelectorAll<HTMLButtonElement>(".ctx-menu-item")].find(item => item.textContent?.includes("手工合并"))!.click();
    };
    choose();
    await settle();
    choose();
    await settle();
    expect(error).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    expect(resolveConflict).not.toHaveBeenCalled();
    choose();
    await settle();
    expect(ask.mock.calls[0][1]).toMatchObject({ okLabel: "确认保留删除" });
    expect(resolveConflict).toHaveBeenCalledWith("/repo/", "ours", "worktree", true, "gone", []);
  });

  it("resolves by confirmed blob ID and treats zero-byte files as replacements", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([{ ...change("a", "conflicted"), conflict: { base: false, ours: true, theirs: true } }]);
    const { box, toast } = mount();
    await settle();
    expect(box.querySelector(".git-phase")?.textContent).toBe("双方新增");
    const button = box.querySelector<HTMLButtonElement>('[title="用对方版本解决（theirs）"]')!;
    button.click();
    button.click();
    await settle();
    expect(conflictPlan).toHaveBeenCalledOnce();
    expect(conflictPlan).toHaveBeenCalledWith("/repo/", "a", "theirs", []);
    expect(ask.mock.calls[0][0]).toContain("a1234567（0 字节）");
    expect(ask.mock.calls[0][0]).toContain("覆盖磁盘文件");
    expect(ask.mock.calls[0][1]).toMatchObject({ kind: "warning", okLabel: "采用对方版本" });
    expect(resolveConflict).toHaveBeenCalledWith("/repo/", "a", "theirs", true, "checked", []);
    expect(toast).toHaveBeenCalledWith("已用对方版本解决：a");
  });

  it("labels the missing side and confirms deletion separately from a missing working copy", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([{ ...change("gone.txt", "conflicted"), conflict: { base: true, ours: false, theirs: true } }]);
    const plan = { revision: "remove", index_revision: "index", bytes: 12, target_id: null, target_bytes: null };
    conflictPlan.mockResolvedValueOnce(plan).mockResolvedValueOnce({ ...plan, bytes: null });
    const { box } = mount();
    await settle();
    expect(box.querySelector(".git-phase")!.textContent).toBe("本地删除");
    box.querySelector<HTMLElement>(".git-item")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    const remove = document.querySelector<HTMLButtonElement>(".ctx-menu-item.danger")!;
    expect(remove.textContent).toContain("按本地一侧删除文件");
    ask.mockResolvedValueOnce(false);
    remove.click();
    await settle();
    expect(ask.mock.calls[0][0]).toContain("将删除磁盘文件");
    expect(ask.mock.calls[0][1]).toMatchObject({ okLabel: "确认删除" });
    expect(resolveConflict).not.toHaveBeenCalled();
    box.querySelector<HTMLButtonElement>('[title="按本地一侧删除文件（ours）"]')!.click();
    await settle();
    expect(ask.mock.calls[1][0]).toContain("将保留删除状态");
    expect(ask.mock.calls[1][1]).toMatchObject({ okLabel: "确认保留删除" });
    expect(resolveConflict).toHaveBeenCalledWith("/repo/", "gone.txt", "ours", true, "remove", []);
  });

  it("rejects stale conflict rows before showing a dialog and after switching tabs", async () => {
    probe.mockResolvedValue(repoInfo());
    log.mockResolvedValue([]);
    status.mockResolvedValue([{ ...change("work", "conflicted"), conflict: { base: true, ours: true, theirs: false } }]);
    const { box, toast } = mount();
    await settle();
    const pick = () => box.querySelector<HTMLButtonElement>('[title="用本地版本解决（ours）"]')!.click();
    const plan = { revision: "new", index_revision: "other", bytes: 0, target_id: "a", target_bytes: 12 };
    conflictPlan.mockResolvedValueOnce(plan)
      .mockResolvedValueOnce({ ...plan, index_revision: "index", target_id: null, target_bytes: null });
    pick();
    await settle();
    pick();
    await settle();
    expect(toast).toHaveBeenCalledTimes(2);
    expect(ask).not.toHaveBeenCalled();
    let answer!: (ok: boolean) => void;
    ask.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    pick();
    await settle();
    expect(ask).toHaveBeenCalledOnce();
    box.remove();
    answer(true);
    await settle();
    expect(resolveConflict).not.toHaveBeenCalled();
  });

  it("keeps independent commit and merge drafts including deliberately cleared text", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("item", "modified", true)]);
    log.mockResolvedValue([]);
    draftKey = "branch-a";
    const { box, error } = mount();
    await settle();
    const ta = () => box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    const type = (text: string) => {
      ta().value = text;
      ta().dispatchEvent(new Event("input"));
    };
    const refresh = async (key: string) => {
      draftKey = key;
      box.querySelector<HTMLButtonElement>('[aria-label="刷新状态"]')!.click();
      await settle();
    };
    type("a draft");
    await refresh("branch-b");
    expect(ta().value).toBe("");
    type("b draft");
    await refresh("branch-a");
    expect(ta().value).toBe("a draft");
    mergeInfo = { subject: "Merge topic", incoming: ["a12345678", "abcd12345"] };
    await refresh("both");
    expect(ta().value).toBe("Merge topic");
    expect(box.querySelector(".git-merge-source")!.textContent).toContain("a1234567 等 2 个提交");
    expect(box.querySelector(".git-merge-hint")!.textContent).toContain("暂存区（1 项）");
    type("");
    await refresh("both");
    expect(ta().value).toBe("");
    type("合并\n\n保留说明");
    await refresh("another");
    expect(ta().value).toBe("Merge topic");
    await refresh("both");
    expect(ta().value).toBe("合并\n\n保留说明");
    ta().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true }));
    expect(mergeCommit).not.toHaveBeenCalled();
    mergeCommit.mockRejectedValueOnce(new FakeIpcError("changed", "git_changed"));
    const submit = () => ta().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true }));
    submit();
    await settle();
    expect(error).toHaveBeenCalledOnce();
    expect(ta().value).toBe("合并\n\n保留说明");
    submit();
    await settle();
    expect(mergeCommit).toHaveBeenLastCalledWith("/repo/", "合并\n\n保留说明", "index");
    expect(ta().value).toBe("Merge topic");
    mergeInfo = undefined;
    await refresh("branch-b");
    expect(ta().value).toBe("b draft");
  });

  it("does not abort a replaced merge panel or lose the draft on cancellation", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("item", "conflicted")]);
    log.mockResolvedValue([]);
    draftKey = "abort-test";
    mergeInfo = { subject: "Merge topic", incoming: ["abcd12345"] };
    const { box } = mount();
    await settle();
    const msg = box.querySelector<HTMLTextAreaElement>(".git-commit-input")!;
    msg.value = "custom";
    msg.dispatchEvent(new Event("input"));
    const abort = box.querySelector<HTMLButtonElement>(".git-merge-bar .git-btn:last-child")!;
    abort.click();
    await settle();
    const cancel = document.querySelector<HTMLButtonElement>('.git-abort [data-choice="cancel"]')!;
    expect(document.activeElement).toBe(cancel);
    expect(document.querySelector(".abort-summary")?.textContent).toContain("删除 1 项");
    expect(document.querySelector(".git-abort")?.textContent).toContain("其余 4 项变更将保留");
    cancel.click();
    await settle();
    expect(msg.value).toBe("custom");
    expect(msg.readOnly).toBe(false);
    abort.click();
    await settle();
    expect(msg.readOnly).toBe(true);
    box.remove();
    document.querySelector<HTMLButtonElement>('.git-abort [data-choice="abort"]')!.click();
    await settle();
    expect(mergeAbort).not.toHaveBeenCalled();
  });

  it("reviews every affected path and uses the whole review after filtering", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("item", "conflicted")]);
    log.mockResolvedValue([]);
    draftKey = "many";
    mergeInfo = { subject: "Merge many", incoming: ["abcdef"] };
    const dirtyDocs = vi.fn().mockReturnValueOnce([3]).mockReturnValue([4]);
    const { box } = mount(undefined, { dirtyDocs });
    await settle();
    abortPlan.mockResolvedValueOnce({
      revision: "all", index_revision: "index", restore: ["ok"], index_only: ["dir/keep"],
      remove: Array.from({ length: 103 }, (_, i) => "工位/" + i + ".log"), preserved: 0,
    });
    box.querySelector<HTMLButtonElement>(".git-merge-bar .git-btn:last-child")!.click();
    await settle();
    expect(abortPlan).toHaveBeenCalledWith("/repo/", [3]);
    const dlg = document.querySelector<HTMLDialogElement>("dialog.git-abort")!;
    expect(dlg.querySelectorAll("li")).toHaveLength(50);
    const search = dlg.querySelector("input")!;
    const tab = (shiftKey = false) => dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true }));
    const next = dlg.querySelector<HTMLButtonElement>(".abort-pages button:last-child")!;
    const list = dlg.querySelector("ul");
    expect(document.activeElement).toBe(dlg.querySelector('[data-choice="cancel"]'));
    tab();
    expect(document.activeElement).toBe(search);
    tab(true);
    expect(document.activeElement).toBe(dlg.querySelector('[data-choice="cancel"]'));
    tab();
    tab();
    expect(document.activeElement).toBe(dlg.querySelector("select"));
    tab();
    expect(document.activeElement).toBe(list);
    tab();
    expect(document.activeElement).toBe(next);
    next.click();
    next.click();
    expect(dlg.querySelectorAll("li")).toHaveLength(5);
    expect(document.activeElement).toBe(list);
    search.value = "missing";
    search.dispatchEvent(new Event("input"));
    search.focus();
    tab();
    tab();
    expect(document.activeElement).toBe(dlg.querySelector('[data-choice="abort"]'));
    search.value = "";
    const category = dlg.querySelector("select")!;
    category.value = "index_only";
    category.dispatchEvent(new Event("change"));
    expect(dlg.querySelector("li bdi")?.textContent).toBe("dir/keep");
    category.value = "all";
    search.value = "工位\\102.LOG";
    search.dispatchEvent(new Event("input"));
    expect(dlg.querySelectorAll("li")).toHaveLength(1);
    expect(dlg.querySelector("li bdi")?.textContent).toBe("工位/102.log");
    expect(dlg.textContent).toContain("筛选不改变操作范围");
    dlg.querySelector<HTMLButtonElement>('[data-choice="abort"]')!.click();
    await settle();
    expect(mergeAbort).toHaveBeenCalledWith("/repo/", true, "all", [4]);
    expect(dlg.isConnected).toBe(false);
  });

  it("does not offer an outdated abort plan and lets Escape dismiss an empty review", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    draftKey = "stale-abort";
    mergeInfo = { subject: "Merge other", incoming: ["abcdef"] };
    const empty = { revision: "empty", index_revision: "index", restore: [], remove: [], index_only: [], preserved: 1 };
    abortPlan.mockResolvedValueOnce({ ...empty, index_revision: "new" }).mockResolvedValueOnce(empty);
    const { box, toast } = mount();
    await settle();
    const abort = () => box.querySelector<HTMLButtonElement>(".git-merge-bar .git-btn:last-child")!.click();
    abort();
    await settle();
    expect(document.querySelector(".git-abort")).toBeNull();
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("已变化"));
    abort();
    await settle();
    const dlg = document.querySelector<HTMLDialogElement>("dialog.git-abort")!;
    expect(dlg.textContent).toContain("仅清除本次合并状态");
    dlg.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle();
    expect(mergeAbort).not.toHaveBeenCalled();
    expect(dlg.isConnected).toBe(false);
  });

  it("switches the commit form for a merge in progress", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([change("a.log", "conflicted")]);
    log.mockResolvedValue([commit("abcdef0123456", "first")]);
    mergeInfo = { subject: "Merge local/other", incoming: ["123456789abcdef"] };
    draftKey = "merge-local";
    mergeCommit.mockResolvedValue("merge01");

    const { box, toast } = mount();
    await settle();

    expect(box.querySelector(".git-merge-bar")).not.toBeNull();
    expect(box.querySelector(".git-merge-title")?.textContent).toBe(
      "合并进行中 · 1 处冲突待解决",
    );
    expect(box.querySelector<HTMLButtonElement>(".git-merge-bar .git-btn-primary")?.disabled).toBe(
      true,
    );
    // Conflicts offer exactly the local/remote side pickers.
    expect(box.querySelectorAll('.git-row-tool[title="用本地版本解决（ours）"]')).toHaveLength(1);
    expect(box.querySelectorAll('.git-row-tool[title="用对方版本解决（theirs）"]')).toHaveLength(1);

    // Refresh with no conflicts → the merge can be committed with the message.
    status.mockResolvedValue([]);
    (box.querySelector(".git-btn") as HTMLButtonElement).click();
    await settle();
    const submit = box.querySelector<HTMLButtonElement>(".git-merge-bar .git-btn-primary");
    expect(submit?.disabled).toBe(false);
    submit?.click();
    await settle();
    expect(mergeCommit).toHaveBeenCalledWith("/repo/", "Merge local/other", "index");
    expect(toast).toHaveBeenCalledWith("已提交合并 merge01");
  });

  it("falls back to the error placeholder when git cannot be read", async () => {
    probe.mockRejectedValue(new FakeIpcError("仓库损坏"));
    const { box } = mount();
    await settle();
    expect(box.querySelector(".git-empty")?.textContent).toBe("读取 Git 状态失败：仓库损坏");
  });

  it("creates a branch from the menu, rejecting bad and duplicate names inline", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([commit("abcdef0123456", "first")]);
    branches.mockResolvedValue([
      { name: "main", current: true, remote: false, upstream: "origin/main" },
      { name: "feature", current: false, remote: false },
    ]);

    const { box, toast } = mount();
    await settle();

    (box.querySelector(".git-branch-btn") as HTMLButtonElement).click();
    await settle();
    const create = [...box.querySelectorAll<HTMLElement>(".git-branch-row")].find((r) =>
      r.textContent?.includes("新建分支"),
    )!;
    create.click();
    await settle();

    const dlg = document.querySelector<HTMLElement>(".prompt-box")!;
    expect(dlg.querySelector(".prompt-title")?.textContent).toBe("新建分支");
    // Start-point select offers HEAD plus recent commits.
    expect(dlg.querySelectorAll(".prompt-select option")).toHaveLength(2);
    const nameInput = dlg.querySelector<HTMLInputElement>(".prompt-input")!;
    const confirm = dlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!;

    // Duplicate local name → inline error, backend untouched.
    nameInput.value = "feature";
    confirm.click();
    await settle();
    expect(dlg.querySelector<HTMLElement>(".prompt-err")?.textContent).toBe("分支 feature 已存在");
    expect(branchCreate).not.toHaveBeenCalled();

    // Invalid ref name → inline error as well.
    nameInput.value = "bad name";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    confirm.click();
    await settle();
    expect(dlg.querySelector<HTMLElement>(".prompt-err")?.textContent).toContain("空格");
    expect(branchCreate).not.toHaveBeenCalled();

    nameInput.value = "feat/x";
    nameInput.dispatchEvent(new Event("input", { bubbles: true }));
    confirm.click();
    await settle();

    expect(branchCreate).toHaveBeenCalledWith("/repo/", "feat/x", undefined, true);
    expect(toast).toHaveBeenCalledWith("已创建并切换到分支 feat/x（起点 abc1234）");
    expect(document.querySelector(".prompt-box")).toBeNull();
  });

  it("adds a remote with inline name/url validation when none is configured", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    remoteStatus.mockResolvedValue({
      has_remote: false,
      branch: "main",
      detached: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
    });
    remotes.mockResolvedValue([]);

    const { box, toast } = mount();
    await settle();
    expect(box.querySelector(".git-sync-target")?.textContent).toBe("未配置远端");

    const add = [...box.querySelectorAll<HTMLButtonElement>(".git-sync-btn")].find((b) =>
      b.textContent?.includes("添加远端"),
    )!;
    add.click();
    await settle();

    const dlg = document.querySelector<HTMLElement>(".prompt-box")!;
    const inputs = dlg.querySelectorAll<HTMLInputElement>(".prompt-input");
    expect(inputs[0].value).toBe("origin");
    const confirm = dlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!;
    const visibleErr = (): string =>
      [...dlg.querySelectorAll<HTMLElement>(".prompt-err")].find((n) => !n.hidden)?.textContent ??
      "";

    // Empty URL and a non-git scheme are rejected before any IPC call.
    confirm.click();
    await settle();
    expect(visibleErr()).toBe("请输入远端地址");
    expect(remoteAdd).not.toHaveBeenCalled();

    inputs[1].value = "ftp:/nope";
    inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
    confirm.click();
    await settle();
    expect(visibleErr()).toContain("地址需形如");
    expect(remoteAdd).not.toHaveBeenCalled();

    inputs[1].value = "https://example.com/r.git";
    inputs[1].dispatchEvent(new Event("input", { bubbles: true }));
    confirm.click();
    await settle();

    expect(remoteAdd).toHaveBeenCalledWith("/repo/", "origin", "https://example.com/r.git");
    expect(toast).toHaveBeenCalledWith("已添加远端 origin");
    expect(document.querySelector(".prompt-box")).toBeNull();
  });

  it("edits the existing remote URL from the sync target", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    remoteStatus.mockResolvedValue({
      has_remote: true,
      remote: "origin",
      url: "https://example.com/a.git",
      branch: "main",
      detached: false,
      has_upstream: true,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
    });

    const { box, toast } = mount();
    await settle();

    const target = box.querySelector<HTMLElement>(".git-sync-target-btn")!;
    expect(target.getAttribute("role")).toBe("button");
    target.click();
    await settle();

    const dlg = document.querySelector<HTMLElement>(".prompt-box")!;
    expect(dlg.querySelector(".prompt-title")?.textContent).toBe("编辑远端 origin");
    const url = dlg.querySelector<HTMLInputElement>(".prompt-input")!;
    expect(url.value).toBe("https://example.com/a.git");

    url.value = "git@github.com:me/b.git";
    url.dispatchEvent(new Event("input", { bubbles: true }));
    dlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!.click();
    await settle();

    expect(remoteSetUrl).toHaveBeenCalledWith("/repo/", "origin", "git@github.com:me/b.git");
    expect(toast).toHaveBeenCalledWith("已更新远端 origin 的地址");
    expect(document.querySelector(".prompt-box")).toBeNull();
  });

  it("removes the remote only after typing its name, then returns to the unconfigured sync block", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    remoteStatus.mockResolvedValueOnce({
      has_remote: true,
      remote: "origin",
      url: "https://example.com/a.git",
      branch: "main",
      detached: false,
      has_upstream: true,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
    });
    remoteStatus.mockResolvedValue({
      has_remote: false,
      branch: "main",
      detached: false,
      has_upstream: false,
      ahead: 0,
      behind: 0,
    });

    const { box, toast } = mount();
    await settle();
    box.querySelector<HTMLElement>(".git-sync-target-btn")!.click();
    await settle();

    const edit = document.querySelector<HTMLElement>(".prompt-box")!;
    const danger = edit.querySelector<HTMLButtonElement>(".prompt-danger-btn")!;
    expect(danger.textContent).toBe("移除这个远端…");
    // Danger sits in its own row, not inside the 保存/取消 row, and never owns focus.
    expect(edit.querySelector(".prompt-row")?.contains(danger)).toBe(false);
    expect(document.activeElement).toBe(edit.querySelector(".prompt-input"));

    danger.click();
    await settle();

    const dialogs = document.querySelectorAll<HTMLElement>(".prompt-box");
    expect(dialogs).toHaveLength(2);
    const confirmDlg = dialogs[1];
    expect(confirmDlg.querySelector(".prompt-title")?.textContent).toBe("移除远端 origin？");
    expect(confirmDlg.querySelector(".prompt-msg")?.textContent).toContain(
      "只移除本地配置，不会删除远端服务器上的仓库或分支",
    );
    const visibleErr = (): string =>
      [...confirmDlg.querySelectorAll<HTMLElement>(".prompt-err")].find((n) => !n.hidden)?.textContent ??
      "";
    const input = confirmDlg.querySelector<HTMLInputElement>(".prompt-input")!;
    const ok = confirmDlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!;

    // A single click is not enough: the exact remote name has to be typed.
    ok.click();
    await settle();
    expect(visibleErr()).toContain("请完整输入远端名 origin");
    expect(remoteRemove).not.toHaveBeenCalled();

    input.value = "origi";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    ok.click();
    await settle();
    expect(visibleErr()).toContain("请完整输入远端名 origin");
    expect(remoteRemove).not.toHaveBeenCalled();

    input.value = "origin";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    ok.click();
    await settle();
    await settle();

    expect(remoteRemove).toHaveBeenCalledWith("/repo/", "origin");
    expect(toast).toHaveBeenCalledWith("已移除远端 origin（仅本地配置）");
    expect(document.querySelector(".prompt-box")).toBeNull();
    // The reloaded sync block falls back to the "no remote" state.
    expect(box.querySelector(".git-sync-target")?.textContent).toBe("未配置远端");
    const add = [...box.querySelectorAll<HTMLButtonElement>(".git-sync-btn")].find((b) =>
      b.textContent?.includes("添加远端"),
    );
    expect(add).toBeTruthy();
  });

  it("keeps the remote and shows the error when removal fails", async () => {
    probe.mockResolvedValue(repoInfo());
    status.mockResolvedValue([]);
    log.mockResolvedValue([]);
    remoteStatus.mockResolvedValue({
      has_remote: true,
      remote: "origin",
      url: "https://example.com/a.git",
      branch: "main",
      detached: false,
      has_upstream: true,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
    });
    remoteRemove.mockRejectedValue(new FakeIpcError("移除远端失败：权限不足", "git"));

    const { box } = mount();
    await settle();
    box.querySelector<HTMLElement>(".git-sync-target-btn")!.click();
    await settle();
    document.querySelector<HTMLButtonElement>(".prompt-danger-btn")!.click();
    await settle();

    const dialogs = document.querySelectorAll<HTMLElement>(".prompt-box");
    const confirmDlg = dialogs[1];
    const input = confirmDlg.querySelector<HTMLInputElement>(".prompt-input")!;
    input.value = "origin";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    confirmDlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!.click();
    await settle();

    const formErr = confirmDlg.querySelector<HTMLElement>(".prompt-form-err")!;
    expect(formErr.hidden).toBe(false);
    expect(formErr.textContent).toBe("移除远端失败：权限不足");
    expect(confirmDlg.querySelector<HTMLButtonElement>(".prompt-btn.primary")!.disabled).toBe(false);
    // Nothing was reloaded or removed: the sync block still shows the remote.
    expect(document.querySelectorAll(".prompt-box")).toHaveLength(2);
    expect(box.querySelector(".git-sync-target")?.textContent).toBe("origin · main");
  });

  it("validates branch names, remote names and remote URLs", () => {
    expect(branchNameError("")).toBe("请输入分支名");
    for (const bad of ["a b", "a..b", "a//b", "a.lock", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "@", "a.", "/a", "a/", "-a", ".a"]) {
      expect(branchNameError(bad), bad).not.toBeNull();
    }
    expect(branchNameError("feat/x-1")).toBeNull();
    expect(branchNameError("feature", ["main", "feature"])).toBe("分支 feature 已存在");

    expect(remoteNameError("")).toBe("请输入远端名");
    for (const bad of ["a/b", "a b", "a..b", "-a", ".a", "a:b", "a@b", "a{b}"]) {
      expect(remoteNameError(bad), bad).not.toBeNull();
    }
    expect(remoteNameError("upstream-1")).toBeNull();
    expect(remoteNameError("origin", ["origin"])).toBe("远端 origin 已存在");

    for (const ok of [
      "https://github.com/a/b.git",
      "ssh://git@host:22/a/b.git",
      "git@github.com:a/b.git",
      "file:///tmp/a.git",
      "D:\\repos\\a.git",
    ]) {
      expect(remoteUrlError(ok), ok).toBeNull();
    }
    for (const bad of ["", "example.com/a.git", "ftp:/nope", "https://", "git@host", "a b"]) {
      expect(remoteUrlError(bad), bad).not.toBeNull();
    }
  });
});
