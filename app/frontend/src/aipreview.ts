import { estimateChars, MAX_CHARS, recentHistory, type AiContext } from "./aitasks";
import type { AiConfigView, AiMessage } from "./ipc";
import "./aipreview.css";

export interface Review {
  context: AiContext;
  history: AiMessage[];
}

/** All automatically gathered file content stays local until Send. The
 * editable message and expandable system/history are the actual payload. */
export function reviewExcerpt(
  ctx: AiContext, history: AiMessage[], cfg: AiConfigView, signal: AbortSignal,
): Promise<Review | null> {
  if (signal.aborted) return Promise.resolve(null);
  const [system, user] = ctx.messages;
  const dialog = document.createElement("dialog");
  dialog.className = "ai-review";
  dialog.setAttribute("aria-labelledby", "ai-review-title");
  dialog.innerHTML = `
    <h2 id="ai-review-title">检查发送内容</h2>
    <div class="ai-review-to"></div>
    <div class="ai-review-sample"></div>
    <label for="ai-review-body">本轮消息可编辑。请检查文件名、日志和查询条件中的敏感信息。</label>
    <textarea id="ai-review-body" spellcheck="false" aria-label="本轮消息"></textarea>
    <div class="ai-review-history">
      <label><input type="checkbox" checked> 附带此前对话</label>
      <span></span>
    </div>
    <details>
      <summary>查看系统指令与附带的对话</summary>
      <pre></pre>
    </details>
    <footer>
      <span role="status"></span>
      <button data-action="reset">还原</button>
      <button data-action="cancel">取消</button>
      <button data-action="send">发送</button>
    </footer>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => dialog.querySelector<T>(selector)!;
  const target = get(".ai-review-to");
  target.textContent = `发送至 ${new URL(cfg.baseUrl).host} · ${cfg.model}`;
  target.title = cfg.baseUrl;
  const body = get<HTMLTextAreaElement>("textarea");
  const previous = get<HTMLInputElement>("input");
  const send = get<HTMLButtonElement>('[data-action="send"]');
  const status = get("footer span");
  const extra = get("pre");
  const sample = get(".ai-review-sample");
  const details = get<HTMLDetailsElement>("details");
  get(".ai-review-history").hidden = !history.length;
  body.value = user.content;
  const initial = body.value;
  let latest: Review | null = null;
  let cached: AiMessage[] | null = null;
  const update = () => {
    const messages: AiMessage[] = [system, { role: "user", content: body.value }];
    const total = estimateChars(messages);
    const edited = body.value !== initial;
    const label = edited ? `已编辑的文件片段 · ${total} 字符` : ctx.label;
    sample.textContent = label;
    const invalid = !body.value.trim() || total > MAX_CHARS;
    const prior = invalid || !previous.checked ? [] : recentHistory(messages, history);
    get(".ai-review-history span").textContent = `将附带 ${prior.length} / ${history.length} 条`;
    if (!cached || cached.length !== prior.length) {
      cached = prior;
      extra.textContent = [system, ...prior].map(m =>
        `【${m.role === "system" ? "系统" : m.role === "user" ? "用户" : "助手"}】\n${m.content}`).join("\n\n");
    }
    send.disabled = invalid;
    status.textContent = invalid ? (!body.value.trim() ? "请输入消息" : "本轮超出 " + (total - MAX_CHARS) + " 字符") :
      `共 ${(total + estimateChars(prior)).toLocaleString()} 字符（含系统指令）`;
    status.classList.toggle("is-error", invalid);
    latest = invalid ? null : { context: { messages, label }, history: prior };
  };
  return new Promise(resolve => {
    let closed = false;
    const finish = (value: Review | null) => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", cancel);
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    const cancel = () => finish(null);
    signal.addEventListener("abort", cancel, { once: true });
    body.oninput = previous.onchange = update;
    get('[data-action="reset"]').onclick = () => { body.value = initial; update(); body.focus(); };
    get('[data-action="cancel"]').onclick = cancel;
    send.onclick = () => { update(); if (latest) finish(latest); };
    dialog.oncancel = e => { e.preventDefault(); cancel(); };
    dialog.onclose = cancel;
    dialog.onkeydown = e => {
      e.stopPropagation();
      if (!e.isComposing && e.key === "Escape" && details.open) {
        e.preventDefault();
        details.open = false;
      }
    };
    update();
    document.body.append(dialog);
    dialog.showModal();
    body.focus();
    body.setSelectionRange(0, 0);
  });
}
