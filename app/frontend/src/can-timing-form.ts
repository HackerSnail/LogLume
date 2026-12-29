import type { CanFilter } from "./canfilter";
import { CAN_REGEX_HINT } from "./can-regex";
import { FieldError, initialIds, readTiming, type TimingOptions } from "./can-timing-model";
import { readSignalOptions, type SignalOptions } from "./can-signal-report-model";

const idField = `<label>报文 ID<input name="ids" placeholder="全部或 0x123" spellcheck="false" title="单个 ID 或范围，例如 0x120..0x12F。纯数字按十进制读取"></label>`;
const signalFields = `
      <div class="ct-limits ct-definition">
        ${idField}
        <label>信号名<input name="signal" spellcheck="false" placeholder="全部或精确名称"></label>
        <label>定义序号<input name="position" inputmode="numeric" placeholder="从 1 开始" maxlength="16"></label>
        <label>最少连续帧数<input name="minFrames" inputmode="numeric" placeholder="1" maxlength="16"></label>
      </div>
      <div class="ct-limits ct-bounds">
        <label>物理下限<input name="lower" placeholder="按 DBC" maxlength="48"></label>
        <label>物理上限<input name="upper" placeholder="按 DBC" maxlength="48"></label>
        <label>最短跨度（ms）<input name="minSpan" inputmode="decimal" placeholder="不限" maxlength="26"></label>
        <label>最大间隔（ms）<input name="maxGap" inputmode="decimal" placeholder="不限" maxlength="26"></label>
      </div>
      <small>上下限留空时按 DBC 声明检查，跳过等值或无效范围。自定义只检查填写的一侧或两侧，需指定单个 ID 和唯一信号。</small>`;

const signalControls = `
      <button data-action="series">信号汇总</button><button data-action="events">越界明细</button>
      <div class="ct-find">
        <input type="search" maxlength="256" name="search" placeholder="ID、报文、信号或单位" aria-label="搜索汇总，空格分词，回车应用" title="例如 CAN0 0x123 #2 Tick，空格分隔多个条件">
        <button data-action="find">搜索</button>
      </div>
      <select name="filter" aria-label="筛选信号组">
        <option value="all">全部信号组</option><option value="events">发生越界</option>
        <option value="above">超上限</option><option value="below">低于下限</option>
        <option value="missing">读数异常</option><option value="empty">无有效读数</option>
        <option value="excluded">有排除段</option>
      </select>
      <select name="sort" aria-label="汇总排序">
        <option value="events">越界段最多</option><option value="frames">越界帧最多</option>
        <option value="missing">异常读数最多</option><option value="readings">有效读数最多</option>
        <option value="excluded">排除段最多</option><option value="key">通道和 ID 顺序</option>
      </select>
      <select name="direction" aria-label="越界方向">
        <option value="">全部方向</option><option value="above">超上限</option><option value="below">低于下限</option>
      </select>
      <select name="clock" aria-label="时间状态">
        <option value="">全部时间状态</option><option value="valid">跨度有效</option>
        <option value="unknown">跨度未知</option><option value="missing">缺时间戳</option>
        <option value="reversed">时间倒退</option>
      </select>`;

export function layout(signals: boolean): string {
  const title = signals ? "信号越界检查" : "周期检查";
  return `
  <header>
    <h2 id="ct-title">CAN ${title}</h2>
    <span class="ct-source"></span>
    <button data-action="settings" hidden>修改条件</button>
    <button data-action="close" title="关闭（Esc）" aria-label="关闭${title}">×</button>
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
        <small class="ct-catalog">${signals ? "" : "无需导入 DBC 或预先解析报文"}</small>
      </div>
      <div class="ct-pattern" hidden>
        <label>正则表达式<input name="regex" spellcheck="false" placeholder="${CAN_REGEX_HINT}"></label>
        <button type="button" data-action="trial">试跑与规则…</button>
      </div>
      ${signals ? signalFields : `<div class="ct-limits">
        <label>周期下限（ms）<input name="lower" inputmode="decimal" placeholder="不限" maxlength="26"></label>
        <label>周期上限（ms）<input name="upper" inputmode="decimal" placeholder="不限" maxlength="26"></label>
        ${idField}
      </div>
      <small>限值含两端，最多三位小数。留空时仍检查时间倒退和缺失。ID 范围可填 0x120..0x12F。</small>`}
      <div class="ct-scope">
        <label>通道<input name="channel" inputmode="numeric" placeholder="全部" maxlength="3"></label>
        <label>ID 格式<select name="extended">
          <option value="">全部</option><option value="standard">标准帧</option><option value="extended">扩展帧</option>
        </select></label>
        <label>帧类型<select name="frameKind">
          <option value="">全部</option><option value="classic">普通 CAN</option><option value="fd">CAN FD</option>
          ${signals ? "" : '<option value="remote">远程请求</option><option value="error">错误帧</option>'}
        </select></label>
        <label><span class="ct-range-name">原文行号</span><input name="range" placeholder="全部或 10:200"></label>
      </div>
      <div class="ct-input">
        <button type="button" data-action="selection" hidden>使用选区</button>
        <button type="button" data-action="clear">清空条件</button>
        <small>${signals ? "时间最多三位小数。指定最短跨度时排除缺时间或倒退的段。最大间隔用于断段。" : "按通道、ID、格式和类型分组，逐组检查相邻帧。"}忽略面板的时间和内容筛选。</small>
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
      ${signals ? signalControls : `<button data-action="series">分组汇总</button><button data-action="events">异常明细</button>
      <select name="sort" aria-label="汇总排序">
        <option value="key">通道和 ID 顺序</option><option value="issues">异常最多优先</option>
        <option value="frames">帧数最多优先</option><option value="longest">最长间隔优先</option>
        <option value="shortest">最短间隔优先</option>
      </select>
      <select name="issue" aria-label="异常类型">
        <option value="">全部异常</option><option value="too_short">过短</option>
        <option value="too_long">过长</option><option value="reversal">时间倒退</option>
        <option value="missing_time">缺时间戳</option>
      </select>`}
      <button data-action="all" hidden title="清除组筛选"></button>
    </div>
    <div class="ct-grid" tabindex="0" role="region" aria-label="${title}报告数据"></div>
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
    <progress hidden aria-label="${title}进度"></progress>
    <span role="status"></span>
    <button data-action="stop" hidden>停止</button>
    <button data-action="folder" hidden>所在文件夹</button>
  </div>
  <div class="ct-error" role="alert"></div>`;
}

export function fillScope(form: HTMLFormElement, filter: CanFilter): void {
  if (form.elements.namedItem("signal")) {
    const single = filter.idFrom !== undefined && filter.idFrom === filter.idTo;
    for (const [name, value] of Object.entries({
      signal: filter.signalName ?? "", position: single ? String(filter.signalPosition ?? "") : "",
      lower: "", upper: "", minSpan: "", minFrames: "", maxGap: "",
    })) (form.elements.namedItem(name) as HTMLInputElement).value = value;
  }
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

export function readForm(form: HTMLFormElement, dbcId?: number): TimingOptions | SignalOptions {
  const entries = Object.fromEntries(new FormData(form)) as Record<string, string>;
  if (entries.format === "regex" && !entries.regex?.trim()) {
    throw new FieldError("regex", CAN_REGEX_HINT);
  }
  return dbcId === undefined ? readTiming(entries) : readSignalOptions(entries, dbcId);
}
