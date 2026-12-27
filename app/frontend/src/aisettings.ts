//! AI settings modal (opt-in). AI ships disabled; this dialog is the only place
//! that turns it on. The API key is write-only from the webview's perspective:
//! `ai_config_get` reports `hasKey`, never the key itself.
import { baseUrlProblem, endpoint, loopback } from "./aiendpoint";
import { aiConfigGet, aiConfigSet, aiModelsList, IpcError, type AiConfigView } from "./ipc";

export interface AiSettingsOpts {
  /** Called with the freshly saved view so the caller can update its cache. */
  onSaved: (cfg: AiConfigView) => void;
  onClose: () => void;
}

/** Presets are endpoint + model only — never keys. */
const PRESETS: { id: string; label: string; baseUrl: string; model: string }[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
  },
  {
    id: "zhipu",
    label: "智谱",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-flash",
  },
  {
    id: "kimi",
    label: "Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-8k",
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
  },
  {
    id: "ollama",
    label: "本机 Ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "qwen2.5:7b",
  },
];

/** Not a preset: any endpoint that matches no preset above (NoteLume parity). */
const CUSTOM_ID = "custom";

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  text = "",
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function errText(err: unknown): string {
  return err instanceof IpcError ? err.zh : String(err);
}

export function openAiSettingsModal(opts: AiSettingsOpts): void {
  if (document.querySelector(".ai-modal")) return;

  const overlay = el("div", "keymap-modal ai-modal");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  const box = el("div", "keymap-box ai-box");
  const title = el("div", "keymap-title", "AI 设置");
  const note = el(
    "div",
    "keymap-note",
    "AI 默认关闭。只有在这里显式开启后，AI 面板才会向你填写的接口地址发送内容；未开启、未配置或缺少 Key 时，相关操作会直接提示，不会静默失败。",
  );
  const form = el("div", "ai-form");
  const status = el("div", "keymap-status", "");
  const foot = el("div", "keymap-foot");
  const appRoot = document.getElementById("app");

  let cfg: AiConfigView | null = null;
  let saving = false;

  const close = (): void => {
    if (saving) return;
    overlay.remove();
    appRoot?.removeAttribute("inert");
    document.removeEventListener("keydown", onKey, true);
    opts.onClose();
  };

  const onKey = (e: KeyboardEvent): void => {
    if (e.key === "Escape" && !saving) {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };

  // Field widgets are created once, then filled from `cfg` after the fetch.
  const enabledChk = el("input");
  enabledChk.type = "checkbox";
  enabledChk.id = "ai-enabled";
  const enabledRow = el("label", "ai-toggle");
  enabledRow.append(enabledChk, el("span", "", "启用 AI（默认关闭）"));

  const presetRow = el("div", "ai-presets");
  const baseInput = el("input", "ai-input");
  baseInput.type = "text";
  baseInput.placeholder = "https://api.example.com/v1";
  baseInput.spellcheck = false;
  const modelInput = el("input", "ai-input");
  modelInput.type = "text";
  modelInput.placeholder = "模型名，如 deepseek-chat";
  modelInput.spellcheck = false;
  modelInput.setAttribute("list", "ai-models");
  const modelList = el("datalist");
  modelList.id = "ai-models";
  const tempInput = el("input", "ai-input ai-temp");
  tempInput.type = "number";
  tempInput.min = "0";
  tempInput.max = "2";
  tempInput.step = "0.1";
  tempInput.value = "0.2";

  const keyInput = el("input", "ai-input");
  keyInput.type = "password";
  keyInput.autocomplete = "off";
  keyInput.spellcheck = false;
  const keyHint = el("div", "ai-sub");
  const clearKey = el("input");
  clearKey.type = "checkbox";
  const clearRow = el("label", "ai-clear");
  clearRow.append(clearKey, el("span", "", "清除已保存的 Key"));

  const ack = el("input");
  ack.type = "checkbox";
  ack.id = "ai-ack";
  const ackRow = el("label", "ai-ack");
  ackRow.append(ack, el("span", "", "我了解：发送的日志内容会发往上面填写的接口地址"));

  // Inline, per-field errors (specific copy; never a silent preset fallback).
  const baseErr = el("div", "ai-err ai-err-base");
  baseErr.setAttribute("role", "alert");
  const modelErr = el("div", "ai-err ai-err-model");
  modelErr.setAttribute("role", "alert");
  const tempErr = el("div", "ai-err ai-err-temp");
  tempErr.setAttribute("role", "alert");

  const baseField = el("label", "ai-field");
  baseField.append(el("span", "ai-label", "接口地址（OpenAI 兼容）"), baseInput, baseErr);
  const testBtn = el("button", "ai-preset ai-test", "保存并测试连接 / 拉取模型…");
  testBtn.type = "button";
  const modelField = el("label", "ai-field");
  modelField.append(
    el("span", "ai-label", "模型（可手填，也可从测试连接的结果选择）"),
    modelInput,
    modelList,
    testBtn,
    el("div", "ai-sub", "模型列表拉取失败或尚未配置时，直接手填模型名即可。"),
    modelErr,
  );
  const tempField = el("label", "ai-field");
  tempField.append(el("span", "ai-label", "温度（0–2）"), tempInput, tempErr);
  const keyField = el("label", "ai-field");
  keyField.append(el("span", "ai-label", "API Key（只写，不回显）"), keyInput, keyHint, clearRow);

  const warn = el(
    "div",
    "ai-warn",
    "Key 明文保存在本机 config.toml，仅用于对应接口。更换接口后请重新填写。本机回环地址可不填 Key。测试连接会保存设置，只请求模型列表。",
  );
  const target = el("div", "ai-sub", "");
  const presetBtns: { id: string; btn: HTMLButtonElement }[] = [];
  /** Values typed while "自定义" was selected; restored when returning to it. */
  let customMemory: { baseUrl: string; model: string } | null = null;

  const activePresetId = (base: string): string => {
    const v = base.trim();
    return PRESETS.find((p) => p.baseUrl === v)?.id ?? CUSTOM_ID;
  };

  const syncPresetActive = (): void => {
    const id = activePresetId(baseInput.value);
    for (const { id: btnId, btn } of presetBtns) {
      const on = btnId === id;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };

  const setErr = (node: HTMLElement, msg: string): void => {
    node.textContent = msg;
  };

  const clearErrors = (): void => {
    setErr(baseErr, "");
    setErr(modelErr, "");
    setErr(tempErr, "");
  };

  const clearModelOptions = (): void => {
    modelList.textContent = "";
  };

  /** Remember custom values before a preset overwrites the two inputs. */
  const rememberCustom = (): void => {
    const base = baseInput.value.trim();
    if (base && activePresetId(base) === CUSTOM_ID) {
      customMemory = { baseUrl: base, model: modelInput.value.trim() };
    }
  };

  const selectPreset = (p: (typeof PRESETS)[number]): void => {
    rememberCustom();
    baseInput.value = p.baseUrl;
    modelInput.value = p.model;
    clearModelOptions();
    clearErrors();
    syncPresetActive();
    changedAddress();
  };

  for (const p of PRESETS) {
    const b = el("button", "ai-preset", p.label);
    b.type = "button";
    b.dataset.preset = p.id;
    b.addEventListener("click", () => selectPreset(p));
    presetBtns.push({ id: p.id, btn: b });
    presetRow.append(b);
  }

  const customBtn = el("button", "ai-preset", "自定义");
  customBtn.type = "button";
  customBtn.dataset.preset = CUSTOM_ID;
  customBtn.title = "任意 OpenAI 兼容接口：自由填写 base URL 与模型名";
  customBtn.addEventListener("click", () => {
    if (activePresetId(baseInput.value) === CUSTOM_ID) {
      // Already custom: keep every typed value, just hand over the cursor.
      baseInput.focus();
      return;
    }
    if (customMemory) {
      baseInput.value = customMemory.baseUrl;
      modelInput.value = customMemory.model;
    } else {
      baseInput.value = "";
      modelInput.value = "";
    }
    clearModelOptions();
    clearErrors();
    syncPresetActive();
    changedAddress();
    baseInput.focus();
  });
  presetBtns.push({ id: CUSTOM_ID, btn: customBtn });
  presetRow.append(customBtn);

  const saveBtn = el("button", "keymap-close", "保存");
  const cancelBtn = el("button", "keymap-reset-all", "取消");
  cancelBtn.addEventListener("click", () => close());

  const sameAddress = () => !!cfg && !!endpoint(cfg.baseUrl) &&
    endpoint(baseInput.value.trim()) === endpoint(cfg.baseUrl);
  let lastAddress = "";
  let testVersion = 0;
  const refreshKeyHint = (): void => {
    const typed = keyInput.value.trim();
    if (typed) {
      keyHint.textContent = "将替换已保存的 Key（不会回显）。";
    } else if (clearKey.checked) {
      keyHint.textContent = "保存后会删除已保存的 Key。";
    } else if (cfg?.hasKey && !sameAddress()) {
      keyHint.textContent = "接口已改变，旧 Key 不会沿用。请填新 Key，或勾选清除旧 Key。";
    } else if (cfg?.hasKey) {
      keyHint.textContent = "已保存 Key：留空保持不变。";
    } else {
      keyHint.textContent = "尚未保存 Key。";
    }
  };
  const changedAddress = (): void => {
    const base = baseInput.value.trim();
    const route = endpoint(base);
    if (!route || route !== lastAddress) {
      testVersion++;
      keyInput.value = "";
      clearKey.checked = false;
      ack.checked = !!cfg?.enabled && sameAddress();
      lastAddress = route;
      clearModelOptions();
    }
    refreshKeyHint();
    target.textContent = route ? "请求地址前缀 " + route : "";
    status.textContent = "";
  };
  keyInput.addEventListener("input", () => {
    if (keyInput.value) clearKey.checked = false;
    refreshKeyHint();
  });
  clearKey.addEventListener("change", () => {
    if (clearKey.checked) keyInput.value = "";
    refreshKeyHint();
  });
  baseInput.addEventListener("input", () => {
    changedAddress();
    syncPresetActive();
    setErr(baseErr, "");
    setErr(modelErr, "");
  });
  baseInput.addEventListener("blur", () => {
    const base = baseInput.value.trim();
    setErr(baseErr, base ? baseUrlProblem(base) : "");
  });
  modelInput.addEventListener("input", () => setErr(modelErr, ""));

  interface FieldProblem {
    field: HTMLElement | null;
    msg: string;
  }

  /** Validate the whole form, writing inline errors and returning the first one. */
  const validate = (): FieldProblem => {
    clearErrors();
    const base = baseInput.value.trim();
    const model = modelInput.value.trim();
    const temp = Number(tempInput.value);
    // A non-empty endpoint is always checked, even while AI stays disabled.
    const baseMsg = base || enabledChk.checked ? baseUrlProblem(base) : "";
    if (baseMsg) {
      setErr(baseErr, baseMsg);
      return { field: baseInput, msg: baseMsg };
    }
    if (enabledChk.checked && !model) {
      const msg = "启用 AI 前需要填写模型名（可手填，不必等模型列表）。";
      setErr(modelErr, msg);
      return { field: modelInput, msg };
    }
    const typed = keyInput.value.trim();
    if (!base && typed) return { field: baseInput, msg: "保存 Key 时请先填写接口地址。" };
    if (cfg?.hasKey && !sameAddress() && !typed && !clearKey.checked) {
      return { field: keyInput, msg: "接口已改变，请填写新 Key，或勾选清除旧 Key。" };
    }
    if (enabledChk.checked) {
      const hasKey = !!typed || (cfg?.hasKey && sameAddress() && !clearKey.checked);
      if (!loopback(base) && !hasKey) {
        return { field: keyInput, msg: "远程接口需要填写 API Key。" };
      }
      if ((!cfg?.enabled || !sameAddress()) && !ack.checked) {
        return { field: ack, msg: "请勾选确认内容将发往当前接口。" };
      }
    }
    if (!Number.isFinite(temp) || temp < 0 || temp > 2) {
      const msg = "温度必须在 0 到 2 之间。";
      setErr(tempErr, msg);
      return { field: tempInput, msg };
    }
    return { field: null, msg: "" };
  };

  const doSave = async (): Promise<boolean> => {
    if (saving || !cfg) return false;
    const problem = validate();
    if (problem.msg) {
      status.textContent = problem.msg;
      problem.field?.focus();
      return false;
    }
    saving = true;
    testVersion++;
    form.inert = true;
    saveBtn.disabled = true;
    cancelBtn.disabled = true;
    status.textContent = "保存中…";
    const typed = keyInput.value.trim();
    const apiKey = typed !== "" ? typed : clearKey.checked ? "" : null;
    try {
      const next = await aiConfigSet({
        enabled: enabledChk.checked,
        baseUrl: baseInput.value.trim(),
        model: modelInput.value.trim(),
        apiKey,
        temperature: Number(tempInput.value),
      });
      cfg = next;
      lastAddress = endpoint(next.baseUrl);
      ack.checked = next.enabled;
      keyInput.value = "";
      clearKey.checked = false;
      refreshKeyHint();
      status.textContent = next.enabled ? "已保存并启用。" : "已保存（未启用）。";
      opts.onSaved(next);
      return true;
    } catch (err) {
      status.textContent = errText(err);
      return false;
    } finally {
      saving = false;
      form.inert = false;
      saveBtn.disabled = false;
      cancelBtn.disabled = false;
    }
  };
  saveBtn.addEventListener("click", () => void doSave());

  // "Test" is an egress action too: it saves (so Rust sees the same config) and
  // only runs while the enable box is checked. It never sends log content.
  testBtn.addEventListener("click", () => {
    void (async () => {
      if (!enabledChk.checked) {
        status.textContent = "测试连接也会联网：请先勾选启用并保存。";
        return;
      }
      if (!(await doSave()) || !cfg || !overlay.isConnected) return;
      const request = testVersion;
      status.textContent = "正在连接…";
      testBtn.disabled = true;
      try {
        const ids = await aiModelsList({ baseUrl: cfg.baseUrl, model: cfg.model });
        if (request !== testVersion || !overlay.isConnected) return;
        modelList.textContent = "";
        for (const id of ids.slice(0, 200)) {
          const opt = el("option");
          opt.value = id;
          modelList.append(opt);
        }
        status.textContent =
          ids.length === 0
            ? "连接成功，但接口没有返回可用的对话模型；可直接手填模型名。"
            : `连接成功：${ids.length} 个对话模型，可在模型框中选择。`;
      } catch (err) {
        if (request !== testVersion || !overlay.isConnected) return;
        status.textContent = `${errText(err)}（模型列表不可用，可直接在模型框手填模型名）`;
      } finally {
        testBtn.disabled = false;
      }
    })();
  });

  foot.append(cancelBtn, saveBtn);
  form.append(
    enabledRow,
    presetRow,
    baseField,
    modelField,
    tempField,
    keyField,
    ackRow,
    warn,
    target,
  );
  box.append(title, note, form, status, foot);
  overlay.append(box);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  document.body.append(overlay);
  appRoot?.setAttribute("inert", "");
  document.addEventListener("keydown", onKey, true);

  form.inert = true;
  status.textContent = "读取设置…";
  void (async () => {
    try {
      cfg = await aiConfigGet();
    } catch (err) {
      status.textContent = errText(err);
      saveBtn.disabled = true;
      return;
    }
    if (!overlay.isConnected) return;
    form.inert = false;
    enabledChk.checked = cfg.enabled;
    baseInput.value = cfg.baseUrl;
    modelInput.value = cfg.model;
    tempInput.value = String(cfg.temperature);
    ack.checked = cfg.enabled; // already opted in: no need to re-confirm
    lastAddress = endpoint(cfg.baseUrl);
    changedAddress();
    clearErrors();
    syncPresetActive(); // a saved custom endpoint lights up "自定义", not a preset
    refreshKeyHint();
    status.textContent = cfg.enabled ? "" : "AI 当前未启用。";
    saveBtn.disabled = false;
  })();
  saveBtn.disabled = true;
  cancelBtn.focus();
}
