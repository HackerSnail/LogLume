import type { CanFilter } from "./canfilter";
import { CAN_REGEX_HINT } from "./can-regex";
import { FieldError, initialIds, readTiming, type TimingOptions } from "./can-timing-model";

export const layout = `
  <header>
    <h2 id="ct-title">CAN 周期检查</h2>
    <span class="ct-source"></span>
    <button data-action="settings" hidden>修改条件</button>
    <button data-action="close" title="关闭（Esc）" aria-label="关闭周期检查">×</button>
  </header>
  <form autocomplete="off">
    <fieldset>
      <div class="ct-input">
        <label>报文源<select name="format">
          <option value="candump">candump</option>
          <option value="asc">ASC</option><option value="regex">正则</option>
          <option value="blf">BLF</option>
        </select></label>
        <button type="button" data-action="blf">选择 BLF…</button>
        <button type="button" data-action="doc">使用当前文档</button>
        <small>无需导入 DBC 或预先解析报文</small>
      </div>
      <div class="ct-pattern" hidden>
        <label>正则表达式<input name="regex" spellcheck="false" placeholder="${CAN_REGEX_HINT}"></label>
        <button type="button" data-action="trial">试跑与规则…</button>
      </div>
      <div class="ct-limits">
        <label>周期下限（ms）<input name="lower" inputmode="decimal" placeholder="不限" maxlength="26"></label>
        <label>周期上限（ms）<input name="upper" inputmode="decimal" placeholder="不限" maxlength="26"></label>
        <label>报文 ID<input name="ids" placeholder="全部或 0x123" spellcheck="false" title="单个 ID 或范围，例如 0x120..0x12F。纯数字按十进制读取"></label>
      </div>
      <small>限值含两端，最多三位小数。留空时仍检查时间倒退和缺失。ID 范围可填 0x120..0x12F。</small>
      <div class="ct-scope">
        <label>通道<input name="channel" inputmode="numeric" placeholder="全部" maxlength="3"></label>
        <label>ID 格式<select name="extended">
          <option value="">全部</option><option value="standard">标准帧</option><option value="extended">扩展帧</option>
        </select></label>
        <label>帧类型<select name="frameKind">
          <option value="">全部</option><option value="classic">普通 CAN</option><option value="fd">CAN FD</option>
          <option value="remote">远程请求</option><option value="error">错误帧</option>
        </select></label>
        <label><span class="ct-range-name">原文行号</span><input name="range" placeholder="全部或 10:200"></label>
      </div>
      <div class="ct-input">
        <button type="button" data-action="selection" hidden>使用选区</button>
        <button type="button" data-action="clear">清空条件</button>
        <small>按通道、ID、格式和类型分组，逐组检查相邻帧。忽略面板的时间和内容筛选。</small>
      </div>
      <div class="ct-submit">
        <button type="button" data-action="back" hidden>返回原报告</button>
        <button class="ct-primary" data-action="start">开始检查</button>
      </div>
    </fieldset>
  </form>
  <section class="ct-report" hidden>
    <div class="ct-stats"></div>
    <div class="ct-switch">
      <button data-action="series">分组汇总</button><button data-action="events">异常明细</button>
      <select name="sort" aria-label="汇总排序">
        <option value="key">通道和 ID 顺序</option><option value="issues">异常最多优先</option>
        <option value="frames">帧数最多优先</option><option value="longest">最长间隔优先</option>
        <option value="shortest">最短间隔优先</option>
      </select>
      <select name="issue" aria-label="异常类型">
        <option value="">全部异常</option><option value="too_short">过短</option>
        <option value="too_long">过长</option><option value="reversal">时间倒退</option>
        <option value="missing_time">缺时间戳</option>
      </select>
      <button data-action="all" hidden title="清除组筛选"></button>
    </div>
    <div class="ct-grid" tabindex="0" role="region" aria-label="周期报告数据"></div>
    <div class="ct-paging">
      <span class="ct-count"></span>
      <button data-action="first">首页</button><button data-action="prev" title="上一页（Page Up）">上一页</button>
      <input name="page" inputmode="numeric" aria-label="页码，按回车跳转"><span class="ct-pages"></span>
      <button data-action="next" title="下一页（Page Down）">下一页</button><button data-action="last">末页</button>
    </div>
    <footer>
      <small class="ct-guide"></small>
      <button data-action="copy">复制本页</button>
      <button data-action="export" class="ct-primary">导出 CSV…</button>
    </footer>
  </section>
  <div class="ct-feedback" hidden>
    <progress hidden aria-label="周期检查进度"></progress>
    <span role="status"></span>
    <button data-action="stop" hidden>停止</button>
    <button data-action="folder" hidden>所在文件夹</button>
  </div>
  <div class="ct-error" role="alert"></div>`;

export function fillScope(form: HTMLFormElement, filter: CanFilter): void {
  for (const [name, value] of Object.entries({
    ids: initialIds(filter),
    channel: String(filter.channel ?? ""),
    extended: filter.extended === undefined ? "" : filter.extended ? "extended" : "standard",
    frameKind: filter.frameKind ?? "",
    range: "",
  })) {
    (form.elements.namedItem(name) as HTMLInputElement).value = value;
  }
}

export function readForm(form: HTMLFormElement): TimingOptions {
  const entries = Object.fromEntries(new FormData(form)) as Record<string, string>;
  if (entries.format === "regex" && !entries.regex?.trim()) {
    throw new FieldError("regex", CAN_REGEX_HINT);
  }
  return readTiming(entries);
}
