//! Inspector Git section, rebuilt on NoteLume's git panel (`git-panel.js`).
//!
//! Layout parity: head (branch · change count · refresh) / merge bar or commit
//! box / collapsible "变更" list with per-file tools / collapsible "图形" commit
//! graph (lane SVG, HEAD pill, checkout/revert tools) / "同步" remote block /
//! diff-or-commit-detail box. Row metrics (24px rows, 16px status badge, 11px
//! section titles and diff) follow `style.css:4522-5080`.
//!
//! Every affordance here is a real git2 call from `app/src-tauri/src/gitinfo.rs`
//! — no fake buttons. Text input (new branch, remote URL) uses the in-app
//! prompt from `promptdialog.ts`; NoteLume's own native dialogs have no
//! LogLume equivalent.

import { ask } from "@tauri-apps/plugin-dialog";
import {
  gitBranches,
  gitBranchCreate,
  gitCheckoutBranch,
  gitCheckoutCommit,
  gitCommitChanges,
  gitCommitFiles,
  gitConflictPlan,
  gitDiffFile,
  gitDiscardPath,
  gitDiscardPlan,
  gitFetch,
  gitInit,
  gitLog,
  gitMergeAbort,
  gitMergeAbortPlan,
  gitMergeCommit,
  gitProbe,
  gitPull,
  gitPush,
  gitRemoteAdd,
  gitRemoteRemove,
  gitRemotes,
  gitRemoteSetUrl,
  gitRemoteStatus,
  gitResolveConflict,
  gitRevertCommit,
  gitStagePath,
  gitStatus,
  gitUnstagePath,
  gitWorktreeFile,
  IpcError,
  type GitBranchInfo,
  type GitChanges,
  type GitCommit,
  type GitCommitFile,
  type GitConflictSide,
  type GitResolution,
  type GitFileChange,
  type GitDiscardPlan,
  type GitInfo,
  type GitRemoteStatus,
} from "./ipc";
import { promptDialog } from "./promptdialog";
import { changeList } from "./git-changes";
import { reviewAbort } from "./git-abort";
import { showContextMenu, type CtxRow } from "./contextmenu";

export interface GitPanelHooks {
  toast: (msg: string) => void;
  error: (err: unknown) => void;
  openFile?: (absolute: string, line: number | null) => Promise<void>;
  dirtyDocs?: () => number[];
}

const KIND_BADGE: Record<string, string> = {
  modified: "M",
  new: "N",
  deleted: "D",
  renamed: "R",
  untracked: "?",
  conflicted: "C",
  ignored: "·",
  typechange: "T",
};

const KIND_LABEL: Record<string, string> = {
  modified: "修改",
  new: "新增",
  deleted: "删除",
  renamed: "重命名",
  untracked: "未跟踪",
  conflicted: "冲突",
  ignored: "忽略",
  typechange: "类型变化",
};

function diskSize(bytes: number | null): string {
  return bytes === null ? "当前磁盘上没有此文件" : `磁盘大小 ${bytes.toLocaleString()} 字节`;
}

function conflictLabel(c: GitFileChange): string {
  const s = c.conflict;
  if (!s) return "";
  if (!s.ours && !s.theirs) return "双方缺失";
  if (!s.ours) return s.base ? "本地删除" : "本地缺失";
  if (!s.theirs) return s.base ? "对方删除" : "对方缺失";
  return s.base ? "双方修改" : "双方新增";
}

function sideLabel(side: GitConflictSide): string {
  return side === "ours" ? "本地" : "对方";
}

function conflictAction(c: GitFileChange, side: GitConflictSide): string {
  return c.conflict?.[side] === false
    ? `按${sideLabel(side)}一侧删除文件（${side}）`
    : `用${sideLabel(side)}版本解决（${side}）`;
}

function discardMessage(file: string, plan: GitDiscardPlan, workingOnly: boolean): string {
  const where = !workingOnly && plan.staged ? "同时还原暂存区和磁盘文件。" : "";
  const effect = {
    index: "磁盘文件将恢复到暂存版本，保留已暂存的改动。",
    head: "将恢复到最近一次提交（HEAD）的版本。" + where,
    remove: workingOnly ? "将删除磁盘上重新创建的文件，保留暂存的删除操作。" :
      plan.staged ? "将从磁盘删除此文件，并移除暂存的新文件。" : "将从磁盘删除此未跟踪文件。",
    unstage: "磁盘文件已不存在，将移除暂存区内的新增版本。",
  }[plan.effect];
  const size = diskSize(plan.bytes);
  return `${file}\n${size}\n\n${effect}\n此操作无法撤销。`;
}

const GW = 14; // one lane's horizontal width (NoteLume's graph)
const FOLD_KEY = "lumelog.git-fold.";

const REF_PUNCT = ["~", "^", ":", "?", "*", "[", "\\"];

/** git's `check-ref-format --branch` rules, evaluated inline so an invalid name
 *  never reaches the backend. `existing` is the local branch list for dupes. */
export function branchNameError(name: string, existing: string[] = []): string | null {
  if (name === "") return "请输入分支名";
  if (name === "@") return "分支名不能只有一个 @";
  if (/[\x00-\x20\x7f]/.test(name)) return "分支名不能包含空格或控制字符";
  if (name.startsWith("-")) return "分支名不能以 - 开头";
  if (REF_PUNCT.some((c) => name.includes(c))) {
    return "分支名不能包含 ~ ^ : ? * [ \\ 等字符";
  }
  if (name.includes("..")) return "分支名不能包含 ..";
  if (name.includes("@{")) return "分支名不能包含 @{";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//")) {
    return "分支名不能以 / 开头结尾，也不能有连续的 /";
  }
  if (name.startsWith(".") || name.endsWith(".")) return "分支名不能以 . 开头或结尾";
  const parts = name.split("/");
  if (parts.some((p) => p.startsWith("."))) return "分支名的每一段都不能以 . 开头";
  if (parts.some((p) => p.endsWith(".lock"))) return "分支名的每一段都不能以 .lock 结尾";
  if (existing.includes(name)) return `分支 ${name} 已存在`;
  return null;
}

/** Remote names: letters/digits/. _ - only, not starting with - or ., no `/`. */
export function remoteNameError(name: string, existing: string[] = []): string | null {
  if (name === "") return "请输入远端名";
  if (name.startsWith("-") || name.startsWith(".")) return "远端名不能以 - 或 . 开头";
  if (name.includes("/")) return "远端名不能包含 /";
  if (name.includes("..")) return "远端名不能包含 ..";
  if (/[\x00-\x20\x7f]/.test(name)) return "远端名不能包含空格或控制字符";
  if ([...REF_PUNCT, "@", "{", "}"].some((c) => name.includes(c))) {
    return "远端名不能包含 ~ ^ : ? * [ \\ @ { } 等字符";
  }
  if (existing.includes(name)) return `远端 ${name} 已存在`;
  return null;
}

/** Accept http(s)/ssh/git/file URLs, scp-like `user@host:path`, and local
 *  absolute paths — the same shapes the backend re-checks. */
export function remoteUrlError(url: string): string | null {
  if (url === "") return "请输入远端地址";
  if (/\s/.test(url)) return "地址不能包含空格";
  if (/^(https?|ssh|git):\/\/[^\s/]+/i.test(url)) return null;
  if (/^file:\/\/[^\s]+/i.test(url)) return null;
  if (/^[^\s@]+@[^\s:/]+:[^\s]+$/.test(url)) return null;
  if (/^([A-Za-z]:[\\/]|[\\/])/.test(url)) return null;
  return "地址需形如 https://host/path、ssh://host/path 或 git@host:path";
}

/** Fold state (true = collapsed) survives refresh and tab switches, like
 *  NoteLume's `nl-git-fold.<key>` localStorage entries. */
const fold = { changes: readFold("changes"), graph: readFold("graph") };
/** Session-only drafts for a branch, detached commit or set of merge parents. */
const drafts = new Map<string, string>();
let token = 0;

function readFold(key: string): boolean {
  try {
    return localStorage.getItem(FOLD_KEY + key) === "1";
  } catch {
    return false;
  }
}

function writeFold(key: string, collapsed: boolean): void {
  try {
    localStorage.setItem(FOLD_KEY + key, collapsed ? "1" : "0");
  } catch {
    // localStorage can be unavailable; folds then just reset next launch.
  }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
}

function icon(id: string): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(NS, "use");
  use.setAttribute("href", "#" + id);
  svg.append(use);
  return svg;
}

function empty(text: string): HTMLElement {
  const n = el("div", "git-empty");
  n.textContent = text;
  return n;
}

function emptyInline(text: string): HTMLElement {
  const n = el("div", "git-empty-inline");
  n.textContent = text;
  return n;
}

function errText(err: unknown): string {
  if (err instanceof IpcError) return err.zh;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Unix seconds → NoteLume's relative time (minutes → hours → days → date). */
function fmtTime(secs: number): string {
  const then = secs * 1000;
  const delta = Date.now() - then;
  const min = Math.floor(delta / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  const d = new Date(then);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

interface LaneRow {
  c: GitCommit;
  lane: number;
  lanesIn: (string | null)[];
  lanesOut: (string | null)[];
}

/** Lane assignment copied from NoteLume: the first parent inherits the lane,
 *  extra merge parents open a side lane, a missing parent ends the lane. */
function laneRows(commits: GitCommit[]): LaneRow[] {
  const rows: LaneRow[] = [];
  const lanes: (string | null)[] = [];
  for (const c of commits) {
    let idx = lanes.indexOf(c.id);
    if (idx < 0) {
      idx = lanes.indexOf(null);
      if (idx < 0) {
        lanes.push(null);
        idx = lanes.length - 1;
      }
    }
    const lanesIn = lanes.slice();
    lanes[idx] = c.parents.length ? c.parents[0] : null;
    for (const p of c.parents.slice(1)) {
      let pi = lanes.indexOf(p);
      if (pi < 0) {
        pi = lanes.indexOf(null);
        if (pi < 0) {
          lanes.push(p);
          pi = lanes.length - 1;
        } else {
          lanes[pi] = p;
        }
      }
    }
    rows.push({ c, lane: idx, lanesIn, lanesOut: lanes.slice() });
  }
  return rows;
}

/** Mount (or refresh) the Git block for `path` into `box`. */
export function mountGitPanel(box: HTMLElement, path: string, hooks: GitPanelHooks): () => void {
  const my = ++token;
  let disposed = false;
  let busy = false;
  /** Bumped whenever the diff box is (re)opened/closed, so a late async reply
   *  cannot overwrite a newer selection. */
  let diffSeq = 0;
  let diffBox: HTMLElement | null = null;
  let diffTitle: HTMLElement | null = null;
  let diffContent: HTMLElement | null = null;
  /** Re-evaluates the current composer's disabled state after `busy` clears. */
  let syncCommit: (() => void) | null = null;
  /** Open branch popup + its document-level click-away listener. */
  let menu: HTMLElement | null = null;
  let menuCleanup: (() => void) | null = null;
  /** Last remote snapshot, reused by the sync buttons' disabled state. */
  let remote: GitRemoteStatus | null = null;
  /** Last commit list, offered as start points when creating a branch. */
  let lastCommits: GitCommit[] = [];
  const filters = { text: "", category: "all", page: 0 };

  box.dataset.path = path;
  box.className = "git-panel";
  box.textContent = "";
  box.append(empty("读取中…"));

  const stale = (): boolean => disposed || my !== token || box.dataset.path !== path || !box.isConnected;

  /** Clipboard write for the Git context menus. */
  function copy(text: string, what: string): void {
    void navigator.clipboard.writeText(text).then(
      () => hooks.toast(`已复制${what}`),
      () => hooks.toast("复制失败（剪贴板不可用）"),
    );
  }

  void load();
  return () => {
    disposed = true;
    closeMenu();
    closeDiff();
  };

  async function load(): Promise<void> {
    if (stale()) return;
    closeDiff();
    let info: GitInfo;
    try {
      info = await gitProbe(path);
    } catch (err) {
      if (stale()) return;
      placeholder(`读取 Git 状态失败：${errText(err)}`);
      return;
    }
    if (stale()) return;
    if (info.unavailable) {
      placeholder(info.unavailable);
      return;
    }
    closeMenu();
    box.textContent = "";
    if (!info.repo) {
      buildHead(info, 0);
      box.append(empty("此文件夹不是 Git 仓库。点上方「初始化仓库」即可纳入版本管理。"));
      return;
    }

    const root = info.root ?? path;
    let changes: GitChanges;
    let commits: GitCommit[];
    let rs: GitRemoteStatus;
    try {
      [changes, commits, rs] = await Promise.all([
        gitStatus(root),
        gitLog(root, 30),
        gitRemoteStatus(root),
      ]);
    } catch (err) {
      if (stale()) return;
      placeholder(`读取 Git 状态失败：${errText(err)}`);
      return;
    }
    if (stale()) return;

    remote = rs;
    lastCommits = commits;
    buildHead(info, changes.total);
    renderBody(root, info, changes, commits);
    syncCommit?.();
  }

  function placeholder(text: string): void {
    closeMenu();
    box.textContent = "";
    const retry = el("button", "git-btn");
    retry.textContent = "重试";
    retry.onclick = () => void refreshPanel();
    box.append(empty(text), retry);
  }

  async function refreshPanel(): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await load();
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  function buildHead(info: GitInfo, changeCount: number): void {
    const head = el("div", "git-head");
    if (!info.repo) {
      const tip = el("span", "git-branch git-muted");
      tip.textContent = "未检测到 Git 仓库";
      const actions = el("span", "git-actions");
      const init = el("button", "git-btn");
      init.textContent = "初始化仓库";
      init.title = "在当前库根执行 git init";
      init.addEventListener("click", () => void doInit());
      actions.append(init);
      head.append(tip, actions);
      box.append(head);
      return;
    }

    const left = el("button", "git-branch git-branch-btn");
    left.title = `${info.root ?? path}（点击切换分支）`;
    const name = el("span", "git-branch-name");
    name.textContent = info.branch || "（无提交）";
    left.append(icon("i-branch"), name, icon("i-chevron"));
    left.addEventListener("click", () => {
      const root = info.root ?? path;
      if (menu) closeMenu();
      else void openBranchMenu(head, root, left);
    });

    const count = el("span", "git-count");
    count.textContent = changeCount > 0 ? `${changeCount} 项改动` : "工作树干净";

    const actions = el("span", "git-actions");
    const refresh = el("button", "git-btn");
    refresh.append(icon("i-refresh"));
    refresh.title = "刷新状态";
    refresh.setAttribute("aria-label", "刷新状态");
    refresh.addEventListener("click", () => void refreshPanel());
    actions.append(refresh);

    head.append(left, count, actions);
    box.append(head);
  }

  // ---- branch menu -----------------------------------------------------
  function closeMenu(): void {
    menuCleanup?.();
    menuCleanup = null;
    menu?.remove();
    menu = null;
  }

  async function openBranchMenu(
    head: HTMLElement,
    root: string,
    anchor: HTMLElement,
  ): Promise<void> {
    const pop = el("div", "git-branch-menu");
    pop.setAttribute("role", "menu");
    pop.append(emptyInline("读取分支…"));
    head.append(pop);
    menu = pop;
    const away = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (!pop.contains(t) && !anchor.contains(t)) closeMenu();
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") closeMenu();
    };
    // Defer: the click that opened the menu must not immediately close it.
    const raf = window.setTimeout(() => {
      document.addEventListener("mousedown", away);
      document.addEventListener("keydown", key);
    }, 0);
    menuCleanup = () => {
      window.clearTimeout(raf);
      document.removeEventListener("mousedown", away);
      document.removeEventListener("keydown", key);
    };

    let branches: GitBranchInfo[];
    try {
      branches = await gitBranches(root);
    } catch (err) {
      if (menu !== pop) return;
      pop.textContent = "";
      pop.append(emptyInline(`读取分支失败：${errText(err)}`));
      return;
    }
    if (menu !== pop || !pop.isConnected) return;
    pop.textContent = "";
    const local = branches.filter((b) => !b.remote);
    const remoteBranches = branches.filter((b) => b.remote);
    if (local.length === 0) pop.append(emptyInline("没有本地分支"));
    for (const b of local) pop.append(branchRow(root, b, pop));
    if (remoteBranches.length > 0) {
      const sep = el("div", "git-branch-menu-title");
      sep.textContent = "远端";
      pop.append(sep);
      for (const b of remoteBranches) pop.append(branchRow(root, b, pop));
    }
    pop.append(el("div", "git-branch-menu-sep"));
    const create = el("button", "git-branch-row git-branch-new");
    create.setAttribute("role", "menuitem");
    create.append(icon("i-plus"));
    const label = el("span", "git-branch-row-name");
    label.textContent = "新建分支…";
    create.append(label);
    create.title = "从 HEAD 或指定提交创建分支";
    create.addEventListener("click", () => {
      closeMenu();
      void doNewBranch(root, branches);
    });
    pop.append(create);
  }

  /** New-branch dialog: name + start point + "switch now". Name rules and
   *  duplicates are caught inline; the backend re-checks before creating. */
  async function doNewBranch(root: string, branches: GitBranchInfo[]): Promise<void> {
    if (busy) return;
    const local = branches.filter((b) => !b.remote);
    const existing = local.map((b) => b.name);
    const current = local.find((b) => b.current)?.name ?? "HEAD";
    const done = await promptDialog({
      title: "新建分支",
      message: "默认从 HEAD 创建；也可以选择一条已有提交作为起点。",
      fields: [
        {
          key: "name",
          label: "分支名",
          placeholder: "例如 feat/my-branch",
          mono: true,
          validate: (v) => branchNameError(v, existing),
        },
      ],
      extra: (body) => {
        const startLabel = el("label", "prompt-label");
        startLabel.textContent = "起点";
        const start = el("select", "prompt-select");
        const head = el("option");
        head.value = "HEAD";
        head.textContent = `HEAD（${current}）`;
        start.append(head);
        for (const c of lastCommits.slice(0, 10)) {
          const opt = el("option");
          opt.value = c.id;
          opt.textContent = `${c.id_short} ${c.summary}`;
          start.append(opt);
        }
        const check = el("label", "prompt-check");
        const boxEl = el("input", "prompt-checkbox");
        boxEl.type = "checkbox";
        boxEl.checked = true;
        const checkText = el("span");
        checkText.textContent = "创建后立即切换";
        check.append(boxEl, checkText);
        body.append(startLabel, start, check);
        return () => ({
          startPoint: start.value === "HEAD" ? undefined : start.value,
          checkout: boxEl.checked,
        });
      },
      confirmLabel: "创建",
      onSubmit: async (values, extra) => {
        const opts = extra as { startPoint?: string; checkout: boolean };
        const msg = await gitBranchCreate(root, values.name, opts.startPoint, opts.checkout);
        hooks.toast(msg);
      },
    });
    if (done) await load();
  }

  function branchRow(root: string, b: GitBranchInfo, pop: HTMLElement): HTMLElement {
    const row = el("button", "git-branch-row");
    row.setAttribute("role", "menuitem");
    if (b.current) row.classList.add("git-branch-row-current");
    const mark = el("span", "git-branch-check");
    if (b.current) mark.append(icon("i-check"));
    const name = el("span", "git-branch-row-name");
    name.textContent = b.name;
    name.title = b.remote ? `远端分支 ${b.name}` : `本地分支 ${b.name}`;
    row.append(mark, name);
    if (b.upstream) {
      const up = el("span", "git-branch-row-up");
      up.textContent = b.upstream;
      up.title = `上游 ${b.upstream}`;
      row.append(up);
    }
    row.addEventListener("click", () => {
      pop.remove();
      if (menu === pop) {
        menu = null;
        menuCleanup?.();
        menuCleanup = null;
      }
      if (!b.current) void switchBranch(root, b.name);
    });
    return row;
  }

  async function switchBranch(root: string, name: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const now = await gitCheckoutBranch(root, name, false);
      hooks.toast(`已切换到分支 ${now}`);
      await load();
    } catch (err) {
      // Safe checkout refused because local edits would be overwritten.
      // Force only after a second, explicit confirmation.
      if (err instanceof IpcError && err.payload.code === "git_dirty") {
        const go = await ask(
          "切换分支被阻止：工作区有未提交改动会与目标分支冲突。\n\n强制切换会丢弃这些未提交改动，且无法撤销。确定继续？",
          {
            title: "切换分支",
            kind: "warning",
            okLabel: "强制切换",
            cancelLabel: "取消",
          },
        );
        if (go) {
          try {
            const now = await gitCheckoutBranch(root, name, true);
            hooks.toast(`已强制切换到分支 ${now}（未提交改动已丢弃）`);
            await load();
          } catch (forced) {
            hooks.error(forced);
          }
        }
      } else {
        hooks.error(err);
      }
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  async function doInit(): Promise<void> {
    if (busy) return;
    const dir = path.replace(/[\\/][^\\/]*$/, "") || path;
    const go = await ask(`将在 ${dir} 执行 git init，是否继续？`, {
      title: "初始化仓库",
      kind: "info",
      okLabel: "初始化",
    });
    if (!go) return;
    busy = true;
    try {
      await gitInit(path);
      hooks.toast("已初始化仓库");
      await load();
    } catch (err) {
      hooks.error(err);
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  function renderBody(
    root: string,
    info: GitInfo,
    changes: GitChanges,
    commits: GitCommit[],
  ): void {
    const body = el("div", "git-body");
    if (info.relative_path) body.append(currentFile(root, info, info.relative_path));
    body.append(changes.merge
      ? buildMergeBar(root, changes, changes.merge)
      : buildCommitBox(root, info, changes));
    body.append(buildChanges(root, changes));
    body.append(buildGraph(root, commits, info.branch ?? ""));
    body.append(buildSync(root, changes.total));
    diffBox = buildDiffBox();
    body.append(diffBox);
    box.append(body);
  }

  function currentFile(root: string, info: GitInfo, relative: string): HTMLElement {
    const current = el("div", "git-current");
    const state = el("span");
    state.textContent = "当前文件 · " + (info.file_status || "无改动");
    state.title = relative;
    const history = el("button", "git-btn");
    history.textContent = "最近提交";
    history.title = "按当前路径沿第一父提交查找最近改动";
    history.onclick = async () => {
      if (stale() || !current.isConnected) return;
      history.disabled = true;
      history.textContent = "查询中…";
      try {
        const result = await gitProbe(path, true);
        if (stale() || !current.isConnected) return;
        if (result.root !== root || result.branch !== info.branch || result.relative_path !== relative) {
          throw new Error("仓库或分支已变化，请刷新");
        }
        const last = result.last_commit;
        if (!last) {
          history.textContent = "暂无提交";
          return;
        }
        const label = `${last.hash} · ${last.subject || "（无摘要）"}`;
        history.textContent = label;
        history.title = `${fmtTime(last.time)} · ${label} · 查看本文件的改动`;
        history.classList.add("git-last-change");
        history.disabled = false;
        history.onclick = () => void showDiff(root, relative, last.id, label);
      } catch (e) {
        if (stale() || !current.isConnected) return;
        history.textContent = "重试查询";
        history.disabled = false;
        hooks.error(e);
      }
    };
    current.append(state, history);
    return current;
  }

  /** One busy-wrapped git action: toast the backend message, then reload. */
  async function runAction(task: () => Promise<unknown>, fallback: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const result = await task();
      hooks.toast(typeof result === "string" ? result : fallback);
      await load();
    } catch (err) {
      hooks.error(err);
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  function errCode(err: unknown): string | undefined {
    if (!(err instanceof IpcError)) return undefined;
    const payload = err.payload as { code?: string } | undefined;
    return payload?.code;
  }

  // ---- commit box ---------------------------------------------------------
  function buildCommitBox(root: string, info: GitInfo, changes: GitChanges): HTMLElement {
    const sec = el("div", "git-sec git-commit-box");
    const scope = el("select", "git-commit-scope");
    scope.setAttribute("aria-label", "提交范围");
    const staged = new Option(`仅提交暂存区（${changes.staged}）`, "staged");
    staged.disabled = !changes.staged;
    scope.append(staged, new Option(`暂存并提交全部（${changes.total}）`, "all"));
    scope.value = changes.staged ? "staged" : "all";
    const hint = el("div", "git-commit-note");
    sec.append(scope, hint);
    const row = el("div", "git-commit-row");
    const msg = el("textarea", "git-commit-input");
    msg.rows = 1;
    msg.placeholder = "提交信息";
    msg.setAttribute("aria-label", "提交信息");
    msg.value = drafts.get(changes.draft_key) ?? "";

    const submit = el("button", "git-btn git-btn-primary git-commit-btn");
    const label = el("span");
    label.textContent = "提交";
    submit.append(icon("i-check"), label);
    submit.title = "提交（Ctrl+Enter）";

    let nameEl: HTMLInputElement | null = null;
    let emailEl: HTMLInputElement | null = null;

    const sync = (): void => {
      const onlyStaged = scope.value === "staged";
      const count = onlyStaged ? changes.staged : changes.total;
      const omitted = changes.total > changes.rows.length;
      scope.disabled = busy || !changes.total;
      submit.disabled = busy || !msg.value.trim() || !count || omitted || changes.conflicts > 0;
      submit.title = (onlyStaged ? "仅提交暂存区" : "暂存并提交全部变更") + "（Ctrl+Enter）";
      label.textContent = onlyStaged ? "提交暂存" : "提交全部";
      hint.hidden = changes.total === 0;
      hint.textContent = omitted ? "有未列出的路径，请在 Git 客户端核对后提交"
        : changes.conflicts ? "请先解决所有冲突"
        : onlyStaged ? "保留未暂存的修改和未跟踪文件"
        : changes.untracked ? `含 ${changes.untracked} 个未跟踪文件，筛选不影响提交范围`
        : "提交磁盘上的全部变更，筛选不影响范围";
      msg.readOnly = busy;
      msg.style.height = "auto";
      msg.style.height = `${Math.min(msg.scrollHeight + 2, 160)}px`;
    };
    syncCommit = sync;
    scope.onchange = sync;

    msg.addEventListener("input", () => {
      if (msg.value) drafts.set(changes.draft_key, msg.value);
      else drafts.delete(changes.draft_key);
      sync();
    });

    const commit = async (): Promise<void> => {
      if (busy || submit.disabled || stale() || !sec.isConnected) return;
      const message = msg.value.trim();
      if (!message) return;
      const name = nameEl?.value.trim() ?? "";
      const email = emailEl?.value.trim() ?? "";
      if (!info.identity && (!name || !email)) {
        hooks.error("首次提交需要作者姓名和邮箱");
        return;
      }
      busy = true;
      const selection = scope.value === "staged" ? "staged" : "all";
      sync();
      try {
        if (selection === "all" && (changes.untracked || changes.staged || filters.text || filters.category !== "all")) {
          const ok = await ask(
            `将暂存并提交仓库中全部 ${changes.total} 项变更，含 ${changes.untracked} 个未跟踪文件。\n\n列表筛选不限制范围，已暂存文件的后续修改也会被提交。`,
            { title: "提交全部变更", kind: "warning", okLabel: "提交全部", cancelLabel: "取消" },
          );
          if (!ok || stale() || !sec.isConnected) return;
        }
        const revision = selection === "staged" ? changes.revision : changes.all_revision;
        const hash = await gitCommitChanges(root, message, selection, revision, name || undefined, email || undefined);
        if (drafts.get(changes.draft_key) === msg.value) drafts.delete(changes.draft_key);
        hooks.toast(`已提交 ${hash}`);
        await load();
      } catch (err) {
        hooks.error(err);
      } finally {
        busy = false;
        sync();
        syncCommit?.();
      }
    };

    msg.addEventListener("keydown", (e) => {
      if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void commit();
      }
    });
    submit.addEventListener("click", () => void commit());
    row.append(msg, submit);
    sec.append(row);

    // NoteLume asks for user.name/user.email in dialogs on first commit.
    // LogLume has no text-prompt dialog, so the identity lives inline (only
    // while the repo has no configured identity) instead of being dropped.
    if (!info.identity) {
      const idRow = el("div", "git-ident-row");
      nameEl = el("input", "git-ident");
      nameEl.placeholder = "user.name";
      nameEl.setAttribute("aria-label", "作者姓名");
      emailEl = el("input", "git-ident");
      emailEl.placeholder = "user@email.com";
      emailEl.setAttribute("aria-label", "作者邮箱");
      idRow.append(nameEl, emailEl);
      const hint = el("div", "git-ident-note");
      hint.textContent = "首次提交需要作者信息（会记入本仓库配置）";
      sec.append(idRow, hint);
    }

    sync();
    // Initial autosize must wait for layout: scrollHeight is 0 before mount.
    const raf =
      window.requestAnimationFrame?.bind(window) ??
      ((fn: () => void) => window.setTimeout(fn, 0));
    raf(() => sync());
    return sec;
  }

  // ---- merge bar ----------------------------------------------------------
  function buildMergeBar(root: string, changes: GitChanges, merge: NonNullable<GitChanges["merge"]>): HTMLElement {
    const { conflicts, draft_key: key } = changes;
    const omitted = changes.total > changes.rows.length;
    const sec = el("div", "git-sec git-merge-bar");
    const head = el("div", "git-merge-head");
    const title = el("span", "git-merge-title");
    title.textContent =
      conflicts > 0
        ? `合并进行中 · ${conflicts} 处冲突待解决`
        : "合并进行中 · 冲突已全部解决";
    const hint = el("span", "git-merge-hint");
    hint.textContent = omitted ? "有未列出的路径，请在 Git 客户端核对后提交"
      : conflicts > 0 ? "点击文件对比两侧，或手工合并后保存并标记为已解决"
      : `仅提交暂存区（${changes.staged} 项），未暂存的修改保留在磁盘`;
    const sources = el("span", "git-merge-source");
    sources.textContent = `合并来源 ${merge.incoming[0]?.slice(0, 8) ?? ""}` +
      (merge.incoming.length > 1 ? ` 等 ${merge.incoming.length} 个提交` : "");
    sources.title = merge.incoming.join("\n");
    head.append(title, sources, hint);

    const row = el("div", "git-commit-row");
    const msg = el("textarea", "git-commit-input");
    msg.rows = 1;
    msg.setAttribute("aria-label", "合并提交信息");
    msg.value = drafts.get(key) ?? merge.subject;
    msg.placeholder = "合并提交信息";
    const submit = el("button", "git-btn git-btn-primary");
    submit.append(icon("i-check"));
    const submitLabel = el("span");
    submitLabel.textContent = "提交合并";
    submit.append(submitLabel);
    submit.title = "提交合并（Ctrl+Enter）";
    const abort = el("button", "git-btn");
    abort.append(icon("i-close"));
    const abortLabel = el("span");
    abortLabel.textContent = "中止合并";
    abort.append(abortLabel);
    abort.title = "核对将恢复或删除的文件，再中止合并";

    const sync = (): void => {
      submit.disabled = busy || omitted || conflicts > 0 || msg.value.trim() === "";
      abort.disabled = busy;
      msg.readOnly = busy;
      msg.style.height = "auto";
      msg.style.height = `${Math.min(msg.scrollHeight + 2, 120)}px`;
    };
    syncCommit = sync;
    msg.addEventListener("input", () => {
      if (msg.value === merge.subject) drafts.delete(key);
      else drafts.set(key, msg.value);
      sync();
    });

    const finish = async (cancel: boolean): Promise<void> => {
      if (busy || stale() || !sec.isConnected || (!cancel && submit.disabled)) return;
      const message = msg.value.trim();
      if (!cancel && !message) return;
      busy = true;
      sync();
      const label = cancel ? abortLabel : submitLabel;
      const previous = label.textContent;
      label.textContent = cancel ? "核对中…" : "提交中…";
      try {
        if (cancel) {
          const dirty = () => hooks.dirtyDocs?.() ?? [];
          const plan = await gitMergeAbortPlan(root, dirty());
          if (stale() || !sec.isConnected) return;
          if (plan.index_revision !== changes.revision) {
            hooks.toast("合并或暂存状态已变化，请刷新后重新核对");
            await load();
            return;
          }
          const go = await reviewAbort(plan);
          if (!go || stale() || !sec.isConnected) return;
          label.textContent = "还原中…";
          await gitMergeAbort(root, true, plan.revision, dirty());
          hooks.toast("已中止合并");
        } else {
          const id = await gitMergeCommit(root, message, changes.revision);
          hooks.toast(`已提交合并 ${id}`);
        }
        if (drafts.get(key) === msg.value) drafts.delete(key);
        await load();
      } catch (err) {
        hooks.error(err);
        if (errCode(err) === "git_changed") await load();
      } finally {
        label.textContent = previous;
        busy = false;
        syncCommit?.();
      }
    };
    msg.addEventListener("keydown", (e) => {
      if (!e.isComposing && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        void finish(false);
      }
    });
    submit.addEventListener("click", () => void finish(false));
    abort.addEventListener("click", () => void finish(true));
    sec.addEventListener("contextmenu", (e) => {
      if ((e.target as Element | null)?.closest("textarea, input")) return;
      e.preventDefault();
      e.stopPropagation();
      const rows: CtxRow[] = [
        {
          label: "提交合并",
          disabled: submit.disabled,
          run: () => void finish(false),
        },
        "sep",
        { label: "复制合并提示", run: () => copy(title.textContent ?? "", "提示") },
        "sep",
        { label: "中止合并", disabled: abort.disabled, danger: true, run: () => void finish(true) },
      ];
      showContextMenu(e.clientX, e.clientY, rows, "合并");
    });
    row.append(msg, submit, abort);
    sec.append(head, row);
    sync();
    return sec;
  }

  // ---- sync (remote / ahead-behind / fetch-pull-push) ---------------------
  function buildSync(root: string, total: number): HTMLElement {
    const sec = el("div", "git-sec git-sync");
    const title = el("div", "git-sec-title");
    title.textContent = "同步";
    const line = el("div", "git-sync-line");
    const target = el("span", "git-sync-target");
    const state = el("span", "git-sync-state");
    const actions = el("span", "git-sync-actions");
    const rs = remote;

    const hasRemote = rs?.has_remote === true;
    if (!rs || !hasRemote) {
      target.textContent = "未配置远端";
      state.textContent = "添加 origin 后可获取 / 拉取 / 推送";
      state.classList.add("git-sync-dim");
    } else {
      target.textContent = `${rs.remote ?? "origin"} · ${rs.detached ? "分离 HEAD" : rs.branch ?? "（无提交）"}`;
      target.title = `${rs.url ?? ""}（点击修改地址）`;
      target.classList.add("git-sync-target-btn");
      target.setAttribute("role", "button");
      target.tabIndex = 0;
      const edit = (): void => void editRemote(root, rs);
      target.addEventListener("click", edit);
      target.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          edit();
        }
      });
      if (rs.detached) {
        state.textContent = "分离 HEAD";
        state.classList.add("git-sync-dim");
      } else if (!rs.has_upstream) {
        state.textContent = "无上游";
        state.classList.add("git-sync-dim");
      } else if (rs.ahead === 0 && rs.behind === 0) {
        state.textContent = "已同步";
      } else {
        if (rs.ahead > 0) {
          const a = el("span", "git-sync-ahead");
          a.append(icon("i-up"));
          a.append(`${rs.ahead}`);
          a.title = `本地领先 ${rs.ahead} 个提交`;
          state.append(a);
        }
        if (rs.behind > 0) {
          const b = el("span", "git-sync-behind");
          b.append(icon("i-down"));
          b.append(`${rs.behind}`);
          b.title = `本地落后 ${rs.behind} 个提交`;
          state.append(b);
        }
      }
    }

    const tool = (
      iconId: string,
      label: string,
      disabled: boolean,
      title: string,
      action: () => void,
    ): HTMLButtonElement => {
      const btn = el("button", "git-btn git-sync-btn");
      btn.append(icon(iconId));
      const text = el("span");
      text.textContent = label;
      btn.append(text);
      btn.disabled = disabled;
      btn.title = title;
      if (!disabled) btn.addEventListener("click", action);
      return btn;
    };

    const detached = rs?.detached === true;
    if (!hasRemote) {
      const add = el("button", "git-btn git-sync-btn");
      add.append(icon("i-plus"));
      const text = el("span");
      text.textContent = "添加远端";
      add.append(text);
      add.title = "输入远端名与地址（保存到仓库配置，不联网）";
      add.addEventListener("click", () => void addRemote(root));
      actions.append(add);
    }
    actions.append(
      tool(
        "i-globe",
        "获取",
        !hasRemote,
        hasRemote ? "从远端获取最新引用" : "需要先配置远端",
        () => void runAction(() => gitFetch(root), "已获取远端"),
      ),
      tool(
        "i-down",
        "拉取",
        !hasRemote || detached,
        detached
          ? "分离 HEAD 下无法拉取"
          : hasRemote
            ? "获取并快进或合并远端提交"
            : "需要先配置远端",
        () => void doPull(root, total),
      ),
      tool(
        "i-up",
        "推送",
        !hasRemote || detached,
        detached
          ? "分离 HEAD 下无法推送"
          : hasRemote
            ? "推送当前分支到远端"
            : "需要先配置远端",
        () => void doPush(root),
      ),
    );
    line.append(target, state, actions);
    sec.append(title, line);
    return sec;
  }

  async function doPull(root: string, total: number): Promise<void> {
    if (busy) return;
    if (total > 0) {
      const go = await ask(
        `工作区有 ${total} 项未提交改动，拉取可能被阻止或产生冲突。仍然拉取？`,
        { title: "拉取", kind: "warning", okLabel: "拉取", cancelLabel: "取消" },
      );
      if (!go) return;
    }
    busy = true;
    try {
      const result = await gitPull(root);
      hooks.toast(result.message);
      await load();
    } catch (err) {
      hooks.error(err);
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  async function doPush(root: string): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      const message = await gitPush(root, false);
      hooks.toast(message);
      await load();
    } catch (err) {
      if (errCode(err) === "no_upstream") {
        const r = remote;
        const branch = r?.branch ?? "当前分支";
        const remoteName = r?.remote ?? "origin";
        const go = await ask(
          `当前分支 ${branch} 没有上游。向 ${remoteName}/${branch} 首次推送并建立上游？`,
          { title: "首次推送", kind: "info", okLabel: "推送", cancelLabel: "取消" },
        );
        if (go) {
          try {
            const message = await gitPush(root, true);
            hooks.toast(message);
            await load();
          } catch (inner) {
            hooks.error(inner);
          }
        }
      } else {
        hooks.error(err);
      }
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  /** Add a remote: name + URL, both validated inline (duplicates included). */
  async function addRemote(root: string): Promise<void> {
    if (busy) return;
    let existing: string[] = [];
    try {
      existing = (await gitRemotes(root)).map((r) => r.name);
    } catch (err) {
      hooks.error(err);
      return;
    }
    const done = await promptDialog({
      title: "添加远端",
      message: "远端地址写入仓库配置，不会立即联网。",
      fields: [
        {
          key: "name",
          label: "远端名",
          value: "origin",
          mono: true,
          validate: (v) => remoteNameError(v, existing),
        },
        {
          key: "url",
          label: "地址",
          placeholder: "https://github.com/user/repo.git",
          mono: true,
          validate: remoteUrlError,
        },
      ],
      confirmLabel: "添加",
      onSubmit: async (values) => {
        await gitRemoteAdd(root, values.name, values.url);
        hooks.toast(`已添加远端 ${values.name}`);
      },
    });
    if (done) await load();
  }

  /** Edit the URL of the remote the sync block is showing; the name is fixed
   *  (renaming a remote is not part of `git remote set-url`). */
  async function editRemote(root: string, rs: GitRemoteStatus): Promise<void> {
    if (busy) return;
    const name = rs.remote ?? "origin";
    const done = await promptDialog({
      title: `编辑远端 ${name}`,
      message: "只修改地址，远端名保持不变。",
      fields: [
        {
          key: "url",
          label: "地址",
          value: rs.url ?? "",
          mono: true,
          validate: remoteUrlError,
        },
      ],
      confirmLabel: "保存",
      danger: {
        label: "移除这个远端…",
        run: () => removeRemote(root, name),
      },
      onSubmit: async (values) => {
        await gitRemoteSetUrl(root, name, values.url);
        hooks.toast(`已更新远端 ${name} 的地址`);
      },
    });
    if (done) await load();
  }

  /**
   * Danger path of the edit dialog: a second prompt that spells out the blast
   * radius and requires typing the exact remote name. Resolves true only after
   * the backend dropped the remote, so the outer dialog closes and `load()`
   * flips the sync block back to "未配置远端 / 添加远端".
   */
  async function removeRemote(root: string, name: string): Promise<boolean> {
    const done = await promptDialog({
      title: `移除远端 ${name}？`,
      message:
        `只移除本地配置，不会删除远端服务器上的仓库或分支，也不会发起网络请求。` +
        `本地跟踪分支（如 ${name}/main）会一并移除，下次获取时重建。`,
      fields: [
        {
          key: "confirm",
          label: "输入远端名确认",
          placeholder: name,
          mono: true,
          validate: (v) =>
            v === name ? null : `请完整输入远端名 ${name}（区分大小写）`,
        },
      ],
      confirmLabel: "移除远端",
      onSubmit: async () => {
        await gitRemoteRemove(root, name);
        hooks.toast(`已移除远端 ${name}（仅本地配置）`);
      },
    });
    return done !== null;
  }

  // ---- collapsible sections ----------------------------------------------
  function section(
    key: "changes" | "graph",
    title: string,
    badgeText: string,
    rows: HTMLElement,
  ): HTMLElement {
    const sec = el("div", "git-sec git-fold");
    const bar = el("button", "git-fold-bar");
    const collapsed = fold[key];
    bar.setAttribute("aria-expanded", String(!collapsed));
    const chev = el("span", "git-fold-chev");
    chev.append(icon("i-chevron"));
    const label = el("span", "git-fold-title");
    label.textContent = title;
    bar.append(chev, label);
    if (badgeText !== "") {
      const badge = el("span", "git-fold-badge");
      badge.textContent = badgeText;
      bar.append(badge);
    }
    const toggle = (): void => {
      fold[key] = !fold[key];
      writeFold(key, fold[key]);
      bar.setAttribute("aria-expanded", String(!fold[key]));
      sec.classList.toggle("collapsed", fold[key]);
      rows.hidden = fold[key];
    };
    bar.addEventListener("click", toggle);
    sec.classList.toggle("collapsed", collapsed);
    rows.hidden = collapsed;
    sec.append(bar, rows);
    return sec;
  }

  // ---- changes ------------------------------------------------------------
  function buildChanges(root: string, changes: GitChanges): HTMLElement {
    const list = changeList(changes, filters, c => {
      const row = el("div", "git-item");
      if (c.kind === "conflicted") row.classList.add("git-conflict");
      const partial = c.staged && !!c.worktree;
      const phase = partial ? "部分暂存" : c.staged ? "已暂存" : conflictLabel(c);
      const label = KIND_LABEL[c.kind] ?? c.kind;
      row.title = c.path + " · " + phase + label + (partial ? "，另有未暂存" + KIND_LABEL[c.worktree!] : "");
      const badge = el("span", `git-badge git-badge-${c.kind}`);
      badge.textContent = KIND_BADGE[c.kind] ?? "•";
      const pathEl = el("button", "git-path");
      pathEl.textContent = c.path;
      pathEl.setAttribute("aria-label", "查看差异 · " + row.title);
      row.append(badge, pathEl);
      if (phase) {
        const state = el("span", "git-phase");
        state.textContent = phase;
        state.classList.toggle("partial", partial);
        row.append(state);
      }
      const resolve = (side: GitResolution) => void resolveConflict(root, c, side, changes.revision, row);
      row.append(buildChangeTools(root, c, resolve));
      const preview = () => {
        const selected = partial && filters.category === "working" ? "WORKTREE" : c.staged ? "INDEX" : "HEAD";
        const title = `${label}：${c.path}`;
        if (c.kind === "conflicted") {
          void showDiff(root, c.path, "CONFLICT_SIDES", title, undefined, { change: c, revision: changes.revision });
        } else {
          void showDiff(root, c.path, selected, title, undefined, partial ? "partial" : undefined);
        }
      };
      row.addEventListener("click", preview);
      row.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        const acts: CtxRow[] = [
          { label: "查看差异", run: preview },
        ];
        if (hooks.openFile) {
          acts.push({ label: c.kind === "conflicted" ? "打开文件并定位冲突" : "打开工作区文件",
            run: () => void openWorkingFile(root, c.path, row) });
        }
        if (c.kind === "conflicted") {
          acts.push({ label: "标记手工合并结果为已解决", run: () => resolve("worktree") }, "sep");
          for (const side of ["ours", "theirs"] as const) {
            acts.push({ label: conflictAction(c, side), danger: c.conflict?.[side] === false, run: () => resolve(side) });
          }
        } else if (c.staged) {
          if (partial) acts.push({
            label: "暂存后续修改",
            run: () => void runAction(() => gitStagePath(root, c.path), `已暂存：${c.path}`),
          });
          acts.push({
            label: "取消暂存",
            run: () => void runAction(() => gitUnstagePath(root, c.path), `已取消暂存：${c.path}`),
          });
        } else {
          acts.push({
            label: "暂存此文件",
            run: () => void runAction(() => gitStagePath(root, c.path), `已暂存：${c.path}`),
          });
        }
        acts.push("sep", { label: "复制路径", run: () => copy(c.path, "路径") });
        if (c.kind !== "conflicted") {
          acts.push("sep");
          if (partial) acts.push({ label: "仅丢弃未暂存改动", danger: true,
            run: () => void discardChange(root, c, true, row) });
          acts.push({ label: partial ? "丢弃此文件的全部改动" : "丢弃此文件的改动", danger: true,
            run: () => void discardChange(root, c, false, row) });
        }
        showContextMenu(e.clientX, e.clientY, acts, "文件改动");
      });
      return row;
    });
    return section("changes", "变更", changes.total > 0 ? String(changes.total) : "", list);
  }

  /** Per-file tools: stage/unstage/discard, or conflict side-picking. */
  function buildChangeTools(root: string, c: GitFileChange, resolve: (side: GitConflictSide) => void): HTMLElement {
    const tools = el("span", "git-row-tools");
    const add = (iconId: string, title: string, action: () => void): void => {
      const btn = el("button", "git-row-tool");
      btn.append(icon(iconId));
      btn.title = title;
      btn.setAttribute("aria-label", title);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        action();
      });
      tools.append(btn);
    };
    if (c.kind === "conflicted") {
      for (const side of ["ours", "theirs"] as const) {
        const iconId = c.conflict?.[side] === false ? "i-minus" : side === "ours" ? "i-check" : "i-target";
        add(iconId, conflictAction(c, side), () => resolve(side));
      }
      return tools;
    }
    if (c.staged) {
      add("i-minus", "取消暂存", () =>
        void runAction(() => gitUnstagePath(root, c.path), `已取消暂存：${c.path}`),
      );
    } else {
      add("i-plus", "暂存此文件", () =>
        void runAction(() => gitStagePath(root, c.path), `已暂存：${c.path}`),
      );
    }
    const partial = c.staged && !!c.worktree;
    add("i-undo", partial ? "仅丢弃未暂存改动" : "丢弃此文件的改动", () => void discardChange(root, c, partial, tools));
    return tools;
  }

  /** Bind both confirmations to the visible row and the exact backend review. */
  async function reviewFile<T>(
    origin: HTMLElement, inspect: () => Promise<T>,
    describe: (plan: T) => { message: string; title: string; okLabel: string } | null,
    apply: (plan: T) => Promise<string>,
  ): Promise<void> {
    if (busy || stale() || !origin.isConnected) return;
    busy = true;
    syncCommit?.();
    const reminder = window.setTimeout(() => {
      if (!stale() && origin.isConnected) hooks.toast("正在核对磁盘文件和暂存区…");
    }, 400);
    try {
      const plan = await inspect();
      window.clearTimeout(reminder);
      if (stale() || !origin.isConnected) return;
      const dialog = describe(plan);
      if (!dialog) {
        hooks.toast("文件或暂存状态已变化，请重新选择");
        await load();
        return;
      }
      const go = await ask(dialog.message, {
        title: dialog.title, kind: "warning", okLabel: dialog.okLabel, cancelLabel: "取消",
      });
      if (!go || stale() || !origin.isConnected) return;
      const message = await apply(plan);
      hooks.toast(message);
      await load();
    } catch (err) {
      if (!stale()) {
        hooks.error(err);
        await load();
      }
    } finally {
      window.clearTimeout(reminder);
      busy = false;
      syncCommit?.();
    }
  }

  function discardChange(root: string, c: GitFileChange, workingOnly: boolean, origin: HTMLElement): Promise<void> {
    return reviewFile(origin, () => gitDiscardPlan(root, c.path, workingOnly), plan => {
      if (plan.staged !== c.staged || plan.worktree !== (!c.staged || !!c.worktree)) return null;
      return {
        message: discardMessage(c.path, plan, workingOnly),
        title: workingOnly ? "仅丢弃未暂存改动" : "丢弃此文件的全部改动",
        okLabel: plan.effect === "remove" ? "确认删除" : workingOnly ? "恢复暂存版本" : "确认丢弃",
      };
    }, async plan => {
      await gitDiscardPath(root, c.path, true, workingOnly, plan.revision);
      return workingOnly ? `已丢弃未暂存改动：${c.path}` : `已丢弃改动：${c.path}`;
    });
  }

  async function openWorkingFile(root: string, file: string, origin: HTMLElement): Promise<void> {
    if (busy || stale() || !hooks.openFile || !origin.isConnected) return;
    busy = true;
    syncCommit?.();
    try {
      const target = await gitWorktreeFile(root, file);
      if (stale() || !origin.isConnected) return;
      await hooks.openFile(target.absolute, target.marker_line);
    } catch (err) {
      if (!stale()) hooks.error(err);
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  function resolveConflict(
    root: string, c: GitFileChange, side: GitResolution, indexRevision: string, origin: HTMLElement,
  ): Promise<void> {
    const dirty = () => hooks.dirtyDocs?.() ?? [];
    return reviewFile(origin, () => gitConflictPlan(root, c.path, side, dirty()), plan => {
      if (plan.index_revision !== indexRevision) return null;
      if (side === "worktree") {
        const deleted = plan.bytes === null;
        const effect = deleted ? "将保留删除状态，并将此冲突标记为已解决。" :
          "将暂存已保存的磁盘内容，并将此冲突标记为已解决。请核对合并结果，确认所有冲突标记均已清理。";
        return {
          message: `${c.path}\n${diskSize(plan.bytes)}\n\n${effect}`,
          title: "确认手工合并结果", okLabel: deleted ? "确认保留删除" : "暂存并标记已解决",
        };
      }
      const label = sideLabel(side);
      if (c.conflict && c.conflict[side] !== (plan.target_id !== null)) return null;
      const remove = plan.target_id === null;
      const effect = remove
        ? `${label}一侧没有此文件。${plan.bytes === null ? "将保留删除状态" : "将删除磁盘文件"}，并将此冲突标记为已解决。`
        : `将采用${label}版本 ${plan.target_id!.slice(0, 8)}（${plan.target_bytes!.toLocaleString()} 字节），` +
          `${plan.bytes === null ? "创建磁盘文件" : "覆盖磁盘文件"}并暂存。`;
      return {
        message: `${c.path}\n${diskSize(plan.bytes)}\n\n${effect}` +
          (plan.bytes === null ? "" : "\n磁盘上的手工修改将丢失，请先核对。"),
        title: conflictAction(c, side),
        okLabel: remove ? (plan.bytes === null ? "确认保留删除" : "确认删除") : `采用${label}版本`,
      };
    }, async plan => {
      await gitResolveConflict(root, c.path, side, true, plan.revision, dirty());
      if (side === "worktree") return plan.bytes === null
        ? `已按删除解决冲突：${c.path}` : `已暂存手工合并结果：${c.path}`;
      const label = sideLabel(side);
      return plan.target_id === null ? `已按删除解决冲突：${c.path}` : `已用${label}版本解决：${c.path}`;
    });
  }

  // ---- commit graph -------------------------------------------------------
  function buildGraph(root: string, commits: GitCommit[], branch: string): HTMLElement {
    const list = el("div", "git-list git-graph");
    if (commits.length === 0) {
      list.append(emptyInline("尚无提交"));
    } else {
      const headId = commits[0].id;
      const laneX = (i: number): number => i * GW + GW / 2;
      let prevOut: (string | null)[] | null = null;
      for (const { c, lane, lanesIn, lanesOut } of laneRows(commits)) {
        const nLane = Math.max(lanesIn.length, lanesOut.length, lane + 1);
        const cx = laneX(lane);
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "git-gsvg");
        svg.setAttribute("width", String(nLane * GW));
        svg.setAttribute("height", "24");

        const line = (x1: number, y1: number, x2: number, y2: number, main: boolean): void => {
          const l = document.createElementNS("http://www.w3.org/2000/svg", "line");
          l.setAttribute("x1", String(x1));
          l.setAttribute("y1", String(y1));
          l.setAttribute("x2", String(x2));
          l.setAttribute("y2", String(y2));
          l.setAttribute("class", main ? "git-lane-main" : "git-lane");
          svg.append(l);
        };

        // Upper half (0→12): previous row's live lanes connect to this row.
        if (prevOut) {
          for (let i = 0; i < prevOut.length; i++) {
            const oid = prevOut[i];
            if (!oid) continue;
            let xb: number | null = null;
            if (oid === c.id) xb = cx;
            else {
              const j = lanesIn.indexOf(oid);
              if (j >= 0) xb = laneX(j);
            }
            if (xb == null) continue;
            line(laneX(i), 0, xb, 12, i === 0);
          }
        }
        // Lower half (12→24): lanes not consumed here keep going down.
        for (let i = 0; i < lanesIn.length; i++) {
          const oid = lanesIn[i];
          if (!oid || oid === c.id) continue;
          line(laneX(i), 12, laneX(i), 24, i === 0);
        }
        // Lower half: node → parent lanes (first parent inherits, others branch).
        for (let pi = 0; pi < c.parents.length; pi++) {
          const j = lanesOut.indexOf(c.parents[pi]);
          if (j < 0) continue;
          line(cx, 12, laneX(j), 24, pi === 0 && lane === 0);
        }
        // Node; HEAD gets the outlined ring.
        for (const [r, cls] of c.id === headId
          ? [
              [5.5, "git-node-head"],
              [2.5, "git-node-core"],
            ]
          : [[3.5, "git-node"]]) {
          const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
          dot.setAttribute("cx", String(cx));
          dot.setAttribute("cy", "12");
          dot.setAttribute("r", String(r));
          dot.setAttribute("class", String(cls));
          svg.append(dot);
        }

        const row = el("div", "git-item git-commit");
        row.title = `${c.summary}\n${c.author_name} · ${fmtTime(c.time)}`;
        const summary = el("span", "git-summary");
        summary.textContent = c.summary || "（无提交信息）";
        const author = el("span", "git-meta");
        author.textContent = c.author_name;
        const tools = el("span", "git-row-tools git-commit-tools");
        const tool = (iconId: string, title: string, action: () => void): void => {
          const btn = el("button", "git-row-tool");
          btn.append(icon(iconId));
          btn.title = title;
          btn.setAttribute("aria-label", title);
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            action();
          });
          tools.append(btn);
        };
        tool("i-target", "检出此提交（分离 HEAD）", () =>
          void checkoutCommit(root, c),
        );
        tool("i-undo", "还原此提交（生成新提交）", () => void revertCommit(root, c));
        row.append(svg, summary, author, tools);
        if (c.id === headId && branch) {
          const pill = el("span", "git-branch-pill");
          pill.textContent = branch;
          pill.title = branch;
          row.append(pill);
        }
        row.addEventListener("click", () => void showCommit(root, c));
        row.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const rows: CtxRow[] = [
            { label: "查看提交详情", run: () => void showCommit(root, c) },
            { label: "复制短哈希", run: () => copy(c.id_short, "短哈希") },
            { label: "复制提交信息", run: () => copy(`${c.id_short} ${c.summary}`, "提交信息") },
            "sep",
            { label: "检出此提交（分离 HEAD）", run: () => void checkoutCommit(root, c) },
            { label: "还原此提交（生成新提交）", run: () => void revertCommit(root, c) },
          ];
          showContextMenu(e.clientX, e.clientY, rows, "提交");
        });
        list.append(row);
        prevOut = lanesOut;
      }
    }
    return section("graph", "图形", commits.length > 0 ? String(commits.length) : "", list);
  }

  async function checkoutCommit(root: string, c: GitCommit): Promise<void> {
    if (busy) return;
    const go = await ask(
      `检出提交 ${c.id_short}？\n\n将进入分离 HEAD 状态：当前不在任何分支上，新的提交不会推进已有分支；随时可以从分支菜单切回。工作区有未提交改动时会被阻止。`,
      { title: "检出提交", kind: "warning", okLabel: "检出", cancelLabel: "取消" },
    );
    if (!go) return;
    busy = true;
    try {
      const message = await gitCheckoutCommit(root, c.id, false);
      hooks.toast(message);
      await load();
    } catch (err) {
      if (errCode(err) === "git_dirty") {
        const force = await ask(
          "工作区有未提交改动与目标提交冲突。强制检出会丢弃这些改动，且无法撤销。确定继续？",
          { title: "强制检出", kind: "warning", okLabel: "强制检出", cancelLabel: "取消" },
        );
        if (force) {
          try {
            const message = await gitCheckoutCommit(root, c.id, true);
            hooks.toast(message);
            await load();
          } catch (inner) {
            hooks.error(inner);
          }
        }
      } else {
        hooks.error(err);
      }
    } finally {
      busy = false;
      syncCommit?.();
    }
  }

  async function revertCommit(root: string, c: GitCommit): Promise<void> {
    if (busy) return;
    const go = await ask(
      `还原提交 ${c.id_short}「${c.summary}」？\n\n会创建一个新的反向提交；工作区有未提交改动时会被阻止。`,
      { title: "还原提交", kind: "warning", okLabel: "还原", cancelLabel: "取消" },
    );
    if (!go) return;
    await runAction(() => gitRevertCommit(root, c.id), `已还原 ${c.id_short}`);
  }

  // ---- diff / commit detail ----------------------------------------------
  function buildDiffBox(): HTMLElement {
    const wrap = el("div", "git-diff");
    wrap.hidden = true;
    wrap.addEventListener("keydown", e => {
      if (e.key === "Escape" && !e.isComposing) {
        e.stopPropagation();
        closeDiff();
      }
    });
    const head = el("div", "git-diff-head");
    diffTitle = el("span", "git-diff-title");
    const close = el("button", "git-diff-close");
    close.textContent = "×";
    close.title = "关闭";
    close.setAttribute("aria-label", "关闭");
    close.addEventListener("click", closeDiff);
    head.append(diffTitle, close);
    diffContent = el("div", "git-diff-content");
    wrap.append(head, diffContent);
    return wrap;
  }

  function closeDiff(): void {
    diffSeq++;
    if (diffBox) diffBox.hidden = true;
    if (diffContent) diffContent.textContent = "";
  }

  function openDiff(title: string, node: HTMLElement): number {
    const seq = ++diffSeq;
    if (!diffBox || !diffTitle || !diffContent) return seq;
    diffBox.hidden = false;
    diffTitle.textContent = title;
    diffTitle.title = title;
    diffContent.textContent = "";
    diffContent.append(node);
    diffBox.scrollIntoView?.({ block: "start" });
    return seq;
  }

  /** The loading row can fit at the bottom while all of the real content
   * ends up below the fold. Follow it only while its header is still visible. */
  function revealPreview(): void {
    const pane = diffBox?.closest(".insp-body");
    if (!pane || !diffBox) return;
    const top = diffBox.getBoundingClientRect().top;
    const viewport = pane.getBoundingClientRect();
    if (top >= viewport.top - 1 && top < viewport.bottom) diffBox.scrollIntoView({ block: "start" });
  }

  /** `+` add / `-` delete / `@@` hunk / file header / context, one div per line. */
  function paintDiff(text: string): HTMLElement {
    if (!text.trim()) return emptyInline("无差异");
    const pre = el("pre", "git-diff-pre");
    pre.tabIndex = 0;
    pre.setAttribute("aria-label", "差异预览");
    let inHunk = false;
    for (const ln of text.replace(/\n$/, "").split("\n")) {
      let cls = "git-diff-ctx";
      if (ln.startsWith("@@")) { cls = "git-diff-hunk"; inHunk = true; }
      else if (!inHunk) cls = "git-diff-file";
      else if (ln.startsWith("+")) cls = "git-diff-add";
      else if (ln.startsWith("-")) cls = "git-diff-del";
      const d = el("div", cls);
      d.textContent = ln;
      pre.append(d);
    }
    return pre;
  }

  async function showDiff(
    root: string,
    file: string,
    against: string,
    title: string,
    back?: () => void,
    mode?: "partial" | { change: GitFileChange; revision: string },
  ): Promise<void> {
    const preview = el("div", "git-preview");
    const tools = el("div", "git-preview-tools");
    const content = el("div");
    const action = (label: string, run: () => void): void => {
      const button = el("button", "git-btn");
      button.textContent = label;
      button.onclick = run;
      tools.append(button);
    };
    if (back) action("‹ 返回提交", back);
    const conflict = typeof mode === "object" ? mode : null;
    if (mode) {
      const scope = el("select", "git-preview-scope");
      scope.setAttribute("aria-label", conflict ? "冲突对比范围" : "差异范围");
      if (conflict) {
        scope.append(new Option("本地 → 对方", "CONFLICT_SIDES"),
          new Option("共同版本 → 本地", "CONFLICT_OURS"), new Option("共同版本 → 对方", "CONFLICT_THEIRS"));
      } else {
        scope.append(new Option("已暂存", "INDEX"), new Option("未暂存", "WORKTREE"), new Option("合计对比 HEAD", "HEAD"));
      }
      scope.value = against;
      scope.onchange = () => {
        void showDiff(root, file, scope.value, title, back, mode);
        diffBox?.querySelector<HTMLSelectElement>(".git-preview-scope")?.focus({ preventScroll: true });
      };
      tools.append(scope);
    }
    content.append(emptyInline("读取差异中…"));
    preview.append(tools, content);
    const seq = openDiff(title, preview);
    const active = () => seq === diffSeq && !stale() && preview.isConnected;
    try {
      const diff = await gitDiffFile(root, file, against);
      if (!active()) return;
      content.replaceChildren();
      if (conflict && diff.index_revision !== conflict.revision) {
        content.append(emptyInline("冲突版本已变化，请刷新并重新选择文件"));
        action("刷新变更", () => void refreshPanel());
        return;
      }
      if (diff.notice) {
        const note = el("div", "git-preview-notice");
        note.textContent = diff.notice;
        content.append(note);
      }
      if (diff.patch) action("复制预览", () => copy(diff.patch, "差异预览"));
      if (diff.patch || !diff.notice) content.append(paintDiff(diff.patch));
      if (conflict) {
        const pick = el("div", "git-preview-tools git-conflict-pick");
        for (const side of ["ours", "theirs"] as const) {
          const button = el("button", "git-btn");
          const remove = conflict.change.conflict?.[side] === false;
          button.textContent = remove ? `按${sideLabel(side)}删除` : `采用${sideLabel(side)}`;
          button.title = conflictAction(conflict.change, side);
          button.setAttribute("aria-label", button.title);
          button.classList.toggle("danger", remove);
          button.onclick = () => void resolveConflict(root, conflict.change, side, conflict.revision, preview);
          pick.append(button);
        }
        const manual = el("div", "git-preview-tools git-conflict-manual");
        if (hooks.openFile) {
          const open = el("button", "git-btn");
          open.textContent = "打开文件";
          open.title = "打开工作区文件并定位首个冲突标记";
          open.onclick = () => void openWorkingFile(root, file, preview);
          manual.append(open);
        }
        const resolved = el("button", "git-btn");
        resolved.textContent = "标记为已解决";
        resolved.title = "暂存已保存的手工合并结果";
        resolved.onclick = () => void resolveConflict(root, conflict.change, "worktree", conflict.revision, preview);
        manual.append(resolved);
        preview.append(pick, manual);
      }
    } catch (err) {
      if (!active()) return;
      content.replaceChildren(emptyInline("读取差异失败，" + errText(err)));
      action("重试", () => void showDiff(root, file, against, title, back, mode));
    } finally {
      if (active()) revealPreview();
    }
  }

  function metaRow(key: string, value: string, extra = ""): HTMLElement {
    const row = el("div", "git-detail-row");
    const k = el("span", "git-detail-k");
    k.textContent = key;
    const v = el("span", extra ? `git-detail-v ${extra}` : "git-detail-v");
    v.textContent = value;
    row.append(k, v);
    return row;
  }

  async function showCommit(root: string, c: GitCommit): Promise<void> {
    const detail = el("div", "git-commit-detail");
    detail.append(
      metaRow("提交", c.id, "mono"),
      metaRow("摘要", c.summary || "（无摘要）"),
      metaRow("作者", `${c.author_name} <${c.author_email}>`),
      metaRow("时间", fmtTime(c.time)),
    );
    const seq = openDiff(`提交 ${c.id_short}`, detail);
    const fileList = el("div", "git-detail-row");
    const label = el("span", "git-detail-k");
    label.textContent = "变更文件";
    const values = el("span", "git-detail-v git-commit-files");
    values.append(emptyInline("读取中…"));
    fileList.append(label, values);
    detail.append(fileList);
    const active = () => !stale() && seq === diffSeq && detail.isConnected;
    let files: GitCommitFile[];
    try {
      files = await gitCommitFiles(root, c.id);
    } catch (err) {
      if (active()) {
        values.replaceChildren(emptyInline("读取失败，" + errText(err)));
        revealPreview();
      }
      return;
    }
    if (!active()) return;
    const pageSize = 60;
    const renderPage = (offset: number): void => {
      values.replaceChildren();
      if (!files.length) values.append(emptyInline("本次提交没有文件变更"));
      if (files.length > pageSize) {
        const nav = el("div", "git-preview-tools");
        const move = (label: string, next: number) => {
          const b = el("button", "git-btn");
          b.textContent = label;
          b.disabled = next < 0 || next >= files.length;
          b.onclick = () => renderPage(next);
          return b;
        };
        nav.append(move("上一页", offset - pageSize),
          `${offset / pageSize + 1} / ${Math.ceil(files.length / pageSize)}`, move("下一页", offset + pageSize));
        values.append(nav);
      }
      for (const f of files.slice(offset, offset + pageSize)) {
        const row = el("button", "git-item git-commit-file");
        row.title = "查看本次提交的差异 · " + f.path;
        const badge = el("span", `git-badge git-badge-${f.kind.toLowerCase()}`);
        badge.textContent = f.kind;
        const pathEl = el("span", "git-path");
        pathEl.textContent = f.path;
        row.append(badge, pathEl);
        row.onclick = () => void showDiff(root, f.path, c.id, c.id_short + " · " + f.path, () => {
          openDiff("提交 " + c.id_short, detail);
          row.focus();
        });
        values.append(row);
      }
    };
    renderPage(0);
    revealPreview();
  }
}
