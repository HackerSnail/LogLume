import type { GitPanelHooks, mountGitPanel } from "./gitpanel";

const FOLD = "lumelog.git-fold.panel";
type Loader = () => Promise<{ mountGitPanel: typeof mountGitPanel }>;

/** A document's counters may change for every log viewport. Only replace
 * the Git subtree on an actual file switch, an explicit refresh or a save. */
export class InspectorGit {
  readonly root = document.createElement("section");
  private readonly toggle = document.createElement("button");
  private readonly body = document.createElement("div");
  private path: string | null = null;
  private visible = false;
  private folded = false;
  private version = 0;
  private timer = 0;
  private dispose?: () => void;

  constructor(private hooks: GitPanelHooks, private load: Loader = () => import("./gitpanel")) {
    try { this.folded = localStorage.getItem(FOLD) === "1"; } catch { /* session only */ }
    this.toggle.className = "insp-section insp-git-toggle";
    this.toggle.textContent = "Git";
    this.toggle.title = "展开或收起 Git，收起时停止自动刷新";
    this.toggle.setAttribute("aria-controls", "insp-git");
    this.toggle.onclick = () => {
      this.folded = !this.folded;
      try { localStorage.setItem(FOLD, this.folded ? "1" : "0"); } catch { /* session only */ }
      this.update();
    };
    this.body.id = "insp-git";
    this.root.append(this.toggle, this.body);
    this.update();
  }

  setFile(path: string | null, refresh = false): void {
    if (path === this.path && !refresh) return;
    this.path = path;
    this.update();
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.update();
  }

  private update(): void {
    const version = ++this.version;
    window.clearTimeout(this.timer);
    this.dispose?.();
    this.dispose = undefined;
    this.root.hidden = !this.path;
    this.body.hidden = this.folded || !this.visible;
    this.body.replaceChildren();
    this.toggle.setAttribute("aria-expanded", String(!this.folded));
    if (!this.path || this.body.hidden) return;
    const path = this.path;
    this.body.className = "insp-empty";
    this.body.textContent = "检测中…";
    const current = () => version === this.version && this.body.isConnected;
    this.timer = window.setTimeout(async () => {
      if (!current()) return;
      try {
        const panel = await this.load();
        if (current()) this.dispose = panel.mountGitPanel(this.body, path, this.hooks);
      } catch {
        if (!current()) return;
        const retry = document.createElement("button");
        retry.textContent = "Git 面板加载失败，点击重试";
        retry.onclick = () => this.update();
        this.body.replaceChildren(retry);
      }
    }, 120);
  }
}
