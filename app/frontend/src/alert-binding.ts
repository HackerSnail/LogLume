import type { AlertRule } from "./ipc";
import { alertError, type AlertTracker } from "./alert-model";
import { alertExamples, AlertPresets, sameSettings, type AlertPreset } from "./alert-presets";

const cancelFailed = "本次已取消恢复，但会话写入失败，下次启动前请检查本机存储";

type State = Pick<AlertTracker, "rule" | "scope" | "validating" | "enabled" | "validationError">;

function resolve(id: string): AlertPreset | undefined {
  return alertExamples.find(p => p.id === id) ?? new AlertPresets(localStorage).get(id);
}

/** Only an explicit opt-in associates a monitored tab with a preset.
 * The tracker owns an independent copy of its rule. Updating the preset
 * must never change a running scan or substitute a rule on restart. */
export class AlertBinding {
  preset?: AlertPreset;
  id?: string;
  note = "";
  error = "";
  private seen?: AlertRule;
  private preferred?: string;
  private recheck = false;

  constructor(private persist: (id?: string) => boolean) {}

  restore(id: string): AlertPreset | undefined {
    this.id = id;
    try {
      const preset = resolve(id);
      if (preset) {
        this.preferred = id;
        return preset;
      }
      this.error = "原提醒预设已更新或删除，请重新选择";
    } catch (error) {
      this.error = "无法恢复提醒。" + alertError(error);
    }
    this.save();
  }

  prefer(id: string): void {
    this.preferred = id;
  }

  refresh(state: State, force = false): void {
    // Validation can keep the previous rule by reference on failure. A
    // storage change mid-flight must still invalidate that cached binding.
    this.recheck ||= force;
    if (state.validating) return;
    const rule = state.enabled ? state.rule : undefined;
    if (!this.recheck && rule === this.seen && (!this.id || rule)) return;
    this.recheck = false;
    const changed = this.seen !== rule;
    this.seen = rule;
    this.preset = undefined;
    if (changed) this.dismiss();
    if (!rule) {
      if (this.id) {
        if (state.validationError) this.error = "恢复提醒时条件校验失败，请检查预设";
        this.save();
      }
      return;
    }
    const settings = { rule, scope: state.scope };
    const match = (p: AlertPreset) => sameSettings(p, settings);
    let user: readonly AlertPreset[] = [];
    try { user = new AlertPresets(localStorage).user; }
    catch (error) {
      if (this.id && !alertExamples.some(p => p.id === this.id)) this.error = alertError(error);
    }
    const candidates = [...user, ...alertExamples].filter(match);
    const preferred = this.id ?? this.preferred;
    this.preset = candidates.find(item => item.id === preferred) ?? candidates[0];
    if (this.id && this.id !== this.preset?.id) {
      this.note = changed ? "条件已改变，已取消随会话恢复" : "原预设已更新或删除，本次提醒继续，已取消随会话恢复";
      this.save();
    }
  }

  toggle(state: State): void {
    if (state.validating || !state.enabled) return;
    this.dismiss();
    if (this.id) {
      this.save();
      return;
    }
    const selected = this.preset;
    if (!selected) return;
    try {
      const fresh = resolve(selected.id);
      if (!fresh || !sameSettings(selected, fresh)) {
        this.refresh(state, true);
        this.error = "预设已变化，请重新选择";
        return;
      }
      this.save(selected.id);
    } catch (error) {
      this.error = alertError(error);
    }
  }

  confirmRemoval(): boolean {
    if (this.id || this.error !== cancelFailed) return false;
    this.error = "";
    return true;
  }

  dismiss(): void {
    this.note = "";
    this.error = "";
  }

  private save(id?: string): void {
    if (this.persist(id)) this.id = id;
    else {
      this.id = undefined;
      this.error = id
        ? "会话写入失败，提醒仅在本次运行中生效"
        : cancelFailed;
    }
  }
}
