/** Mirror the shell's endpoint rules for immediate feedback. Rust validates
 * the actual destination again, including before each outbound call. */
export function baseUrlProblem(raw: string): string {
  if (!raw) return "启用 AI 前需要填写接口地址。";
  if (!/^https?:\/\//.test(raw)) return "接口地址必须以 http:// 或 https:// 开头。";
  const authority = raw.slice(raw.indexOf("//") + 2).split(/[/?#]/)[0];
  if (!authority || authority.startsWith(":")) return "接口地址缺少主机名。";
  if (/[\s\\\x00-\x1f\x7f]/.test(raw)) return "接口地址不能包含空白、控制字符或反斜线。";
  if (authority.includes("@") || /[?#]/.test(raw)) return "接口地址仅支持主机、端口和路径，凭据请填入 API Key。";
  try {
    const url = new URL(raw);
    if (!url.hostname || url.port === "0") throw new Error();
  } catch {
    return "接口地址格式无效，请检查主机名与端口。";
  }
  return "";
}

export function loopback(raw: string): boolean {
  if (baseUrlProblem(raw)) return false;
  const h = new URL(raw).hostname;
  return h === "localhost" || h === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export function endpoint(raw: string): string {
  if (baseUrlProblem(raw)) return "";
  const url = new URL(raw);
  const path = url.pathname.replace(/\/+$/, "");
  const root = path.replace(/\/(?:chat\/completions|models)$/, "");
  return url.origin + root.replace(/\/+$/, "") +
    (root !== path || /\/v[0-9]/.test(root) ? "" : "/v1");
}
