import { autoModeId, pluginModeId } from "./syntax-catalog";

export interface SyntaxReport {
  directory: string;
  plugins: { name: string; id: string; extensions: string[] }[];
  problems: string[];
  refreshed: number;
}

export function reportText(report: SyntaxReport): string {
  const text: string[] = [
    "插件目录", report.directory, "",
    `已加载 ${report.plugins.length} 个语法插件，更新 ${report.refreshed} 个文档`,
  ];
  for (const plugin of report.plugins) {
    const extensions = plugin.extensions.map(ext => autoModeId(ext) === pluginModeId(plugin.id)
      ? "." + ext : "." + ext + "（需手动选择）");
    text.push(`${plugin.name} [${plugin.id}]   ${extensions.join("、")}`);
  }
  if (!report.plugins.length) text.push("将语法 JSON 放入上述目录，再从命令面板选择「重载语法插件」。");
  text.push("", `加载问题（${report.problems.length}）`, ...report.problems);
  return text.join("\n");
}

/** Keep diagnostics readable on a desktop build without developer tools. */
export function showSyntaxReport(report: SyntaxReport): void {
  if (document.querySelector("dialog[open]")) return;
  const dialog = document.createElement("dialog");
  dialog.className = "syntax-report";
  dialog.setAttribute("aria-label", "语法插件加载报告");
  dialog.innerHTML = `
    <form method="dialog">
      <strong>语法插件加载报告</strong>
      <textarea readonly aria-label="插件目录、扩展名和加载问题" spellcheck="false"></textarea>
      <div>
        <button type="button" data-copy="dir">复制目录</button>
        <button type="button" data-copy="report">复制报告</button>
        <span role="status"></span>
        <button autofocus>关闭</button>
      </div>
    </form>`;
  const body = dialog.querySelector("textarea")!;
  const status = dialog.querySelector("span")!;
  body.value = reportText(report);
  for (const btn of dialog.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
    btn.onclick = async () => {
      const folder = btn.dataset.copy === "dir";
      try {
        await navigator.clipboard.writeText(folder ? report.directory : body.value);
        status.textContent = folder ? "已复制目录" : "已复制报告";
      } catch { status.textContent = "无法写入剪贴板"; }
    };
  }
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
}
