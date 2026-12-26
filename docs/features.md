# 功能清单

LumeLog 功能规划与交付记录。`[x]` 已交付，`[ ]` 待做；`↳` 为交付细节（分支 / Plan 编号、实现要点、验收方式）。

## 已交付

- [x] 基础文本编辑、语法高亮、正则搜索替换
- [x] 多编码自动识别与切换
      ↳ 同编码保存 UTF-16 时保留原来的 BOM 状态。保存与桌面导出共用同目录临时文件和提交前检查，核对目标文件身份、大小、修改时间、权限及首尾各 512 字节样本。只读文件拒绝替换，Unix 上保留原有读写执行位。
      ↳ 显式编码支持 `utf16le`、`utf-8-sig`、`cp936`、`sjis` 等别名。跨 UTF-16 字节序或单字节换行格式切换会按原始字节重新索引，同步行数和行尾。追加、建索引共用分块扫描，支持拆开写入的 UTF-16 码元和未换行的末行。文件被替换时核对文件身份与原始首尾样本。
- [x] 流式加载大文件（按需取块虚拟列表，不一次性全载入内存；>200MB 只读）
      ↳ 超长日志、报文、解析插件表格共用缩放滚动条，支持精确键盘翻行、翻页和首尾跳转，窗口尺寸变化时保持原行或继续跟随尾部。只读列表横滚时保留原行号。
      ↳ Ctrl+G 接受原始行号、相对行数（+20 / -5）、百分比（0%–100%）、末行 / end。只读模式从首个可见原行计算，隐藏未命中行时定位到下一个可见结果，超过最后一个结果则定位到最后一项。编辑模式支持“行:列”，列按状态栏的 UTF-16 位置计，超长列夹到行尾。
      ↳ M1 已交付：`DocFile::chunk_at` 分块解码 + 64MB LRU + 前端只读虚拟列表按需取窗。
      ↳ Plan 37 `feat/bg-index` 后台流式索引：readonly 打开即首屏（估算行数 + 待索引占位），`open_deferred` + 后台线程逐 8MiB 块 `index_step`（每步短暂持锁，取块请求可穿插），tick 推进占位分界（前端 120ms 节流刷新），done 校正真实行数；UTF-16 经 `extend_u16` 偶对齐增量扫描（1 字节跨块 carry）；半截索引下 try_append 免疫、越界行拒绝。
- [x] DBC 文件导入，CAN 报文翻译、信号查看
      ↳ 桌面导入 DBC 沿用文档编码探测。支持单选择器复用信号的 `Mode M :`、`Speed m0 :` 写法和旧版冒号后标记。仅解码当前分支，选择器缺失或截断时保留普通信号。区分同号标准帧和扩展帧，远程请求保留请求长度、数据与信号为空。支持带点号字节、单/双位 FD 标志及 `#R8` 的 candump，支持 `base dec/hex` 和带可选消息名的 ASC CANFD 记录。命令行可用 `--format blf` 读取 BLF 文件。
      ↳ M2 引擎已交付（Plan 2 `feat/m2-can-engine`，纯 Rust `lumelog-can`）：DBC 子集解析 + Intel/Motorola 信号位序解码（cantools golden 对拍）+ candump/ASC/正则三源 + 解码 CLI（10 万帧验收）。Plan 3 `feat/m2-can-panel` 已交付 IPC 命令层与 CanPanel 报文表格 UI：`can_parse` 后台流式解码（`spawn_blocking` + 惰性分块，边解边填、可中途 `can_cancel`）+ `dbc_import` 宽容导入 + `can_decode_snippet` 选中识别；前端固定表头虚拟表格，按标签页保留解析源和过滤条件，自动识别 .asc。按 ID 范围、标准/扩展、通道、帧类型、完整字节、消息、信号和时间窗组合筛选，导出复用相同条件。点行定位并高亮与同组上个可见帧的字节差异。ID 统计按通道、ID、格式、类型分组，列出帧数和平均/最小/最大间隔。缺时间戳的相邻对不计，时间倒退单独计数。支持下钻、返回、复制 TSV 和面板放大。
- [x] 日志行过滤、高亮标记、时序筛选
      ↳ M3 子项目 A 已全部交付：增量1（Plan 4 `feat/m3-filter-highlight`）只读视图多条件 AND 行过滤（包含/排除 × 字面/正则 × 大小写）+ 命中区 cu16 背景高亮 + F3/Shift+F3 跳转 + 实时取消（`filter_run` 异步流式、`doc_lines_at` 按需取子集文本），统一“查询面板”取代旧单框搜索；增量2（Plan 5 `feat/m3-timeline-export`）**时序筛选**：时间戳抽取正则 + 内置格式（ISO8601/epoch s/ms，chrono）按区间过滤，无抽取正则时退化为行号区间。
- [x] 导出筛选后的报文/日志片段
      ↳ 桌面日志、CAN/BLF、MF4、文档查看器和脚本输出会检查源文件与目标是否相同，包含硬链接。写入同目录临时文件，成功后才替换目标。取消导出或脚本运行出错时，新目标可保留已完成部分。已有目标保持原样，部分结果另存为 `文件名.partial.扩展名`，重名顺延编号。检测到读写中断或目标发生变化时不提交结果。
      ↳ 已全部交付：日志片段导出（Plan 5 `feat/m3-timeline-export` `export_lines`，按行号取原始字节流式写、保编码/行尾） + CAN 报文导出（Plan 6 `feat/m3-can-export` `export_csv` 宽表（meta+DBC 信号列、物理值）/`export_jsonl`（每帧对象），后端重解码并套用与 CanPanel 一致的 `frame_matches` 视图过滤，流式可取消）。
- [x] 新建、批量保存和退出保护
      ↳ Ctrl+N、标签栏加号或双击空白处新建文档。Ctrl+S 首次保存时选路径，Ctrl+Alt+S 按标签顺序保存全部修改。未命名文档可设置保存编码和行尾，保存前不进入最近文件与磁盘会话。
      ↳ Ctrl+W 关闭当前文档。关闭其他、关闭全部、退出窗口时一次列出待保存的文件，提供保存、不保存、取消。中途取消或保存失败保留全部标签，已完成的写入生效。
- [x] 未保存编辑的崩溃恢复（影子文件 + 启动横幅恢复 + 侧栏开关）
      ↳ 每份草稿有独立恢复键，同名文档可分别找回。原文件缺失、只读或已有新修改时，旧内容恢复到新标签。未选择恢复的副本不会随自动打开的干净标签关闭而消失。
      ↳ M3 子项目 B1（Plan 7 `feat/m3-crash-recovery`）：编辑模式脏文档停输 2s 把全量文本+编码/行尾写入 `$APP_CONFIG/LumeLog/recovery/<FNV(path)>.lumelog`；启动以单列表横幅逐项“恢复/丢弃”（恢复后仍脏、保存才落盘）；保存/关闭/换编码后自动删影；侧栏“崩溃恢复”勾选开关持久化到 `config.toml` 的 `recovery_enabled`（默认开、禁用不删既有影子）。
- [x] 外部修改持续监听（干净自动重载 / 脏黄点+三选 / 删除与降级）
      ↳ Ctrl+O 支持多选。启动参数、第二个进程和拖放按顺序处理，重复路径及硬链接激活原标签。标签和侧栏右键可保存、另存为、从磁盘重新加载。另存为同步文件名、完整路径、最近文件、书签、会话、时间和自动语法，保护其他已打开标签的目标。
      ↳ 按实际读入的磁盘版本检查保存冲突。保存和重载期间新输入的文字、行尾改动不会被清除，撤销到已保存内容自动清除修改标记。重载时保留显式指定的编码，跨过 200 MiB 直接在原标签切换编辑和只读模式。
      ↳ M3 子项目 B2（Plan 8 `feat/m3-external-watch`）：`notify` 监听文档父目录（抗 rename）+ 500ms 静默去抖 + `(size,mtime)` 快照抑制自我写入；干净文档自动重载（编辑保光标/滚动；只读保滚动并清查询结果），脏文档黄点 + 非阻断提示条（重新加载/保留），保存冲突**三选**（重新加载/强制覆盖/取消）；删除/改名提示；watcher 失败降级为保存前检查并在状态栏标注；Save-As 后后端重绑 `DocFile` 并迁移监听。
- [x] 自定义主题（浅 / 暗 / Dracula 三主题 + 跟随系统 + localStorage 持久化；无边框自绘标题栏；Ctrl+Shift+P 命令面板）
      ↳ UI 重构 `feat/m-ui-notelume`（参考 NoteLume）已交付：主题 token 体系、三栏外壳（侧栏/检查器/可拖分栏）、命令面板、工具条即标题栏
- [x] 快捷键自定义（内置默认方案 + 用户覆盖；跨设备同步为后续）
      ↳ M3 子项目 C（Plan 9 `feat/m3-keymap`）：命令面板“快捷键设置…”（及侧栏免快捷键入口）可为编辑器动作录制/清除/恢复默认，覆盖存 `config.toml` 的 `[keymap]`；非法/冲突/保留键（F3、Ctrl+F）被拒绝；旧硬编码快捷键改为查表分发，面板 hint 显示生效键。跨设备同步仍为后续。
- [x] Roadmap：tail 跟随与滚动截断（只读）
      ↳ Plan 10 `feat/roadmap-tail-follow`：只读状态栏“跟随尾部”开关，新增字节**增量扩展行索引**（不重建、不整页重载）并自动滚底；上滚暂停 + “回到底部”；截断/轮转（缩小或头签名变化，含 rename 替换）回退全量重载；编辑模式不跟随。
- [x] Roadmap：BLF（Vector 二进制日志）报文源
      ↳ Plan 11 `feat/roadmap-blf`：工具栏“打开 BLF…”直接进 CanPanel；解析 `LOGG` 容器（无压缩/zlib）+ 对象 1/86/100/101；跨容器切分、1ns/10µs 时间；复用过滤/DBC/停止；导出 CSV/JSONL 复用 `export_frames`；无源文本（`lineNumber`=帧序号）。
- [x] Roadmap：MF4（ASAM MDF4）测量数据查看器（增量1 表格 + 增量2 自绘波形）
      ↳ Plan 13 `feat/roadmap-mf4-viewer`：工具栏“测量”/面板“测量数据…”打开 `.mf4`（`falcon_mdf 0.7`，只开 `mmap`；workspace MSRV 1.87→1.89）；独立 dock：元数据行 + 通道搜索/多选（≤32）+ 分页记录表（100/500/1000，时间跳页、列序仅本页，缺失 `—`，不可读列 `⚠`）+ 时间窗 + 流式 CSV 导出（与表格同一单元格映射，可取消、保前缀）；会话上限 4、`mf4_records` 按时间轴分块、其余通道按页取块。
      ↳ Plan 14 `feat/roadmap-mf4-chart`：dock 内「表格 / 波形」tab；`mf4_series` 后端 **min/max 包络**（≤8 序列、≤4000 桶、同一 channel group + 时间主通道、单遍 `aligned_signal_chunks` 流式）；自绘双层 canvas（DPR/ResizeObserver/rAF、滚轮以光标为锚点缩放、拖拽平移、双击复位、hover 十字线 + 原值 tooltip、归一化绘制）；窗口独立，「应用到表格」显式同步；无时间轴禁用波形。
- [x] 语法高亮覆盖常见编程与配置语言（19 种）
      ↳ Plan 15 `feat/syntax-languages` 已交付：`language.ts` 改为注册表（模式 id → 扩展名集合 / 显示名 / 加载器），在原有 Log/INI/JSON/C-C++ 上加 JS/TS、Python、HTML、CSS、XML、Markdown、SQL、Rust、Java（lezer 包）与 YAML/TOML/Shell/Diff/PowerShell（`@codemirror/legacy-modes` 流模式）；`modeIdForExt` 同步推断（AUTO 与未知扩展名都走它），`resolveLanguage` 按需 `import()` 并缓存，语言包不进首屏主 chunk（623.3→506.9KB）；模式 id 与扩展名解耦（`applyMode` 传 id，不再把模式名当扩展名），`setMode` 异步重配带 token 防连切覆盖，destroy 后回包不 dispatch；状态栏下拉显示「C/C++」「TypeScript」等显示名、回传仍是模式 id。大文件只读路径无 CodeMirror，仍不高亮。
- [x] 编码兼容：EUC-JP、EUC-KR、KOI8-R、KOI8-U（原条目所列 Big5、Shift-JIS v1 已交付，属笔误）
      ↳ Plan 16 `feat/encoding-extension`：`EncodingLabel` 加 4 变体（`as_str`/`from_label` 含 `EUCJP` 等别名/`encoding()` 映射），解码、编码（不可映射仍单字节 `?`）、前端菜单 13 项全链路；检测双 pass——带 `cn` hint 判成 GBK/GB18030 时无 hint 复核、仅采纳 EUC-JP/EUC-KR（探针实测中文样本不受影响），俄文按 chardetng 结果检出 KOI8-U（与 KOI8-R 俄文字节一致）。UTF-32 无 WHATWG/encoding_rs 编码，不做。
- [x] 编辑器对齐 Notepad++：行操作/换行切换/字号缩放/选区匹配高亮
      ↳ Plan 27 `feat/editor-parity`：命令面板 13 条新命令（行排序升/降、去重、反转、大小写、Trim、去空行、合并为一行——作用于选区行或整篇、单步撤销；切换自动换行并持久化；字体 ±/重置 + Ctrl+滚轮缩放 9–28px）；查找/替换面板（正则/大小写/整词/全部替换）与转到行（Ctrl+G）此前已随 CodeMirror 内建就位。
      ↳ Plan 28 `feat/bookmarks` 书签栏：Ctrl+F2 切换、F2/Shift-F2 环绕跳转、清除全部（命令面板同款 4 条），gutter 圆点 + 书签行背景，锚点随编辑自动跟行。列选择模式已随 `rectangularSelection()` 内建（Alt+左键拖拽出矩形选区），多光标用 Ctrl+左键点击追加光标；两者都依赖 `EditorState.allowMultipleSelections`——矩形选区是每行一个 range 的多 range 选区，不开这个 facet 会在 state 更新时被 `asSingle()` 塌回单条。
      ↳ Plan 38 `feat/bookmarks-session` 书签跨会话：按文件路径存行号（`localStorage["lumelog.bookmarks.v1"]`，每文档 ≤200 条，坏数据逐文档丢弃），F2 切换/清除即整表落盘（空表删键），打开文档时装载（越界行号丢弃）；纯函数在 `bookmarks-store.ts`。
      ↳ Plan 40 `feat/session-restore` 工作区会话恢复：开/关/激活标签即快照（`localStorage["lumelog.session.v1"]`，≤50 个去重保序 + 激活路径），启动逐个静默重开（缺失文件跳过），完成后 toast 恢复数并激活上次页面；纯函数在 `session.ts`。
      ↳ Plan 41 `feat/macro-keys` 宏绑定快捷键：快捷键设置弹窗新增宏分区（录制/清除，跨表查重——动作与宏互相检冲突），绑定存 `localStorage["lumelog.keymap.macros.v1"]`（宏名 → 规范化 accel，复用 keymap 校验规则），键盘分发在动作查空后走 `macroForAccel` 触发宏；已保存宏以 `宏：<名>` 进命令面板（hint 显示绑定键）；删除宏连带删绑定；纯函数在 `macrokeys.ts`。
      ↳ Plan 42 `feat/formatters` JSON/XML/SQL 格式化：palette 四条命令（JSON 格式化/压缩、XML 格式化、SQL 排版），作用于选区（空 = 整篇）单次 dispatch；JSON 走 parse/stringify（大整数精度限制），XML 走 DOMParser 重排（注释/CDATA/PI 保留、属性重转义、doctype 内部子集不保真），SQL 为词法级 best-effort（字符串/注释原样、关键字大写、主子句与逗号列表换行、括号深度缩进）；校验失败 toast 错误不改文本；纯函数在 `formatters.ts`。
      ↳ Plan 43 `feat/file-assoc` 文件关联 + 单实例：`tauri-plugin-single-instance`（第二实例 argv 经事件转发首实例并 set_focus），`launch_args` 命令回传初始命令行文件（双击/关联打开），前端监听 `second-instance-open` 逐个打开；bundle 配置注册 `.log` 关联（Editor；WiX 1252 代码页吃不下中文描述，description 用 ASCII），.blf/.asc 走 CAN 面板独立入口不进关联。
      ↳ Plan 44 `feat/find-in-files` 目录级多文件搜索：「在文件中查找…」面板（目录浏览 + 字面/正则 + 大小写 + 查找/停止），扫描进 lumelog-core `fif.rs`——递归走目录（跳过点目录/.git/target/node_modules/符号链接/64MiB 大文件）、每文件头 64KB 编码检测 + 整体解码后逐行匹配（GBK 台架日志与打开文档同等命中）、10000 命中上限截断、复用取消注册表；命中列表点击 openPath 后按路径定位（编辑器/只读列表各自 reveal）；纯函数可测。
      ↳ Plan 45 `feat/csv-view` CSV/分隔日志列表视图：解析 dock 插件下拉首项「内置：分隔符表格」（逗号/Tab/分号/竖线 + 首行为表头），`csv_run` 命令 DocLines 流式切列（RFC 4180 引号子集：引号段内分隔符失效、`""` 字面引号；列上限 64 超出并入末列、行上限 50 万、空行计 skipped），行形状复用 `ParserRowJson`——表格/回跳/取消零改动；palette「分隔符表格（CSV/TSV）…」直达；切分纯函数在 core `csv.rs`。
      ↳ Plan 46 `feat/replace-preview` 替换预览：palette「查找并替换（预览）…」——查找/替换串（字面/正则 + 大小写）、范围（选区或整篇），预览列表（行号 + 行摘要，渲染上限 1000、计数全量）后单次 dispatch 全部替换（一步撤销）；literal 模式 `$` 不具义、regex 模式保留 `$1` 组引用、零长匹配跳过防死循环；校验失败 toast 不改文本；只读视图不支持；纯函数在 `replacetools.ts`。
      ↳ Plan 29 `feat/editor-tools` 三件套：宏录制（命令面板开始/停止/播放，相对光标重放）、概览条（右缘 canvas 文档地图，非空行密度 + 视口窗框，点击/拖拽跳行，>50 万行只画视口框）、函数列表（按语法的正则符号表，泛化列表面板过滤 + 跳行；js/ts/python/rust/java/c/markdown/sql，其余语法暂无规则）。
      ↳ Plan 30 `feat/macro-advanced` 宏高级形态：操作模型从字节级扩为四类动作——插入、带方向删除（Backspace 重放向光标前删，修 Plan 29 把 Backspace 放成向后删的问题）、光标移动（←→↑↓/行首/行尾，跳词、翻页、跨行折行不录）、命名行操作（Plan 27 九种进入宏，重放取当前选区或整篇）；已保存宏存 `localStorage["lumelog.macros.v1"]`（上限 50 个、名 100 字、每宏 1 万操作，坏宏丢弃不拖垮库），命令面板新增「宏：保存为…/运行已保存宏/删除已保存宏」，保存复用列表面板输入名称、同名覆盖。
      ↳ Plan 31 `feat/macro-run-variants` 宏播放变体：「宏：重复播放 N 次…」（列表面板输入次数，1–10000 钳制）与「宏：运行到文件尾」（连续播放至文档长度与光标都不再变化，上限 1 万次防失控；排序/大小写这类无进展宏播一次即停）。
      ↳ Plan 32 `feat/macro-selection-words` 宏补遗：真实方向键/选区扩展进宏（修 Plan 29 起方向键事件名用错导致键盘移动从未被录到的 bug，CM 光标命令 userEvent 是 `select`）；shift 单步选区录为 `{move, select:true}`，重放删选区实现"选中再输入"替换；Ctrl+←→、Ctrl+Backspace/Delete 跳词动作经键位拦截录制（与默认命令同键位同行为），宏录制不记单光标点击（普通点击不算宏步骤）。
      ↳ Plan 47 `feat/multi-cursor` 多光标与列选择：编辑器开 `EditorState.allowMultipleSelections`（矩形选区是每行一个 range 的多 range 选区，不开这个 facet 会在 state 更新时被塌回单条）；Alt+左键拖拽出矩形选区、Ctrl+左键点击追加光标（再点一次同处移除）；状态栏在多光标时显示「N 个光标」；宏录制新增两类操作——`{kind:"cursors", spots}` 记光标集（行/列坐标）、`{kind:"multi-edit", edits}` 记各光标互不相同的编辑，重放的插入/删除/跳词/移动改为作用到所有光标。
      ↳ Plan 33 `feat/inspector-tags` 检查器分区 + 文档标签（对齐 NoteLume）：「文档属性」「标签」两小节，属性补大小与修改时间（存 `DocState`，外部重载刷新；tail 增长不回刷）；标签按路径存 `localStorage["lumelog.doc-tags.v1"]`（每文档 ≤20 个、单个 32 字符、坏数据逐文档丢弃），chips + 回车添加、× 删除即落盘，纯函数在 `doctags.ts`。
      ↳ Plan 34 `feat/inspector-git` 检查器 Git 小节：仓库探测（rev-parse/symbolic-ref/status/log 走系统 git CLI，零新依赖）显示仓库根/分支/文件状态（porcelain XY 中文映射）/最近提交；无仓库给「初始化仓库」按钮（ask 确认后 `git init`）；只读不做 add/commit，探测无超时（on-demand 触发，不进热路径）。
      ↳ Plan 35 `feat/git-commit` Git 内置化 + 暂存并提交：探测层从 git CLI 换成编译期内置的 `git2`（libgit2，不再依赖 PATH；release exe +约1.6MB）；新增「暂存并提交…」——对话框（信息必填 + 作者预填仓库配置，缺身份报 `git_identity` 引导），index add 当前文件后提交整个暂存区（与命令行语义一致），空仓库首提交兼容；不跑仓库钩子、不支持 GPG 签名。
- [x] 脚本引擎（QuickJS 逐行变换）
- [x] 脚本引擎（QuickJS 逐行变换）
      ↳ Plan 12 `feat/roadmap-script`：工具栏/面板“脚本…”开启脚本管理器（`$APP_CONFIG/LumeLog/scripts/*.js`，列表/新建模板/保存/删除 + 控制台）；`onLine(line, ctx)` 对当前文档**逐行流式**变换（返回 string 保留/改写、null 丢弃），输出 UTF-8/LF 新文件；`rquickjs 0.14` 沙箱（无 fs/net/require，64MiB 内存/1MiB 栈/300s 超时/4GiB 输出上限、可取消），workspace MSRV 1.79→1.87。
- [x] 插件接口，支持用户扩展解析器：冷门编程语言的高亮/解析、冷门日志与报文格式，都应能以插件形式补入，不改主程序
      ↳ 三增量全部交付：增量1（Plan 17，见上）声明式高亮；增量2（Plan 18）QuickJS 逐行解析；增量3（Plan 23 `feat/plugin-wasm`，spec `docs/specs/2026-10-30-plugin-wasm-impl-design.md`）wasmi Wasm 解析插件——`plugins/*.wasm`（wasm32-unknown-unknown）导出 `memory/alloc/meta/parse/finish` 朴素 ABI，i64 打包 ptr/len 传 UTF-8 JSON（元数据与行记录同增量2 形状），256KB 完整行块喂入、fuel 每调用 5×10⁸ + 16MB 内存上限 + 300s/取消，512 行/批进同一虚拟表格；Rust/Go 等工具链均可产出，模板见 spec §3。体积账：wasmi 使应用 exe +2.07MB（立项预估 2–3MB 内）。

## 待做

（无——规划内条目已全部交付；衍生增量见各交付注记，如 PDF 文本搜索、Wasm 插件模板文档等。）
- [ ] 图片转文字（本地 OCR，列还原 + 选列提取）
      ↳ 当前可读 PNG、JPEG、BMP、WebP、TIFF，处理透明底、深色终端与 EXIF 方向。Windows 按系统上限缩放并将识别框还原到原图。离线引擎按行和列的实际墨迹提取，减少单字符列、长报文漏读和合并标题误切，支持逐格置信度。对 8 张仿真图的逐格核验命令和已知误差见 `docs/ocr-samples/README.md`。
      ↳ 调研与设计见 spec `docs/specs/2026-11-10-image-ocr-column-design.md`。已定：引擎**混合**（Win/macOS 用系统内置，**PP-ONNX 为保证路径**——Linux 与"系统无目标语言包"时必用，且所有平台都可用）、输入 Phase 1 只做图片文件、选列结果默认落**新标签页**、模型分发**方案 B 离线组件包**（模型 + ONNX Runtime 原生库一起打组件，离线安装、不做运行时下载）、运行时用 **`ort`**（`load-dynamic` 动态加载组件里的原生库，主包体积不变、P6 ≤15MB 不重定）、**运行时依赖集收敛到最小集**（v4 mobile det + v4 ch rec + ort 原生库，det→rec 两段，**砍 cls、砍 en 单独一套**——输入恒 upright，cls 只带来体积、延迟和"1200 被判成 180°"这类静默错误；ch 模型本身中英数一体；v5 留作验收不达标时的升级杠杆，届时只换 rec）、验收 corpus 为**按公开台架/CAN 界面造的仿真样本**。不调用大模型：OCR 是传统检测+识别模型，本地离线可跑；Win 走 `Windows.Media.Ocr`（逐词无置信度）、macOS 走 Vision、PP-ONNX 走 Apache-2.0 的 PP-OCR 模型 + ONNX Runtime。
      ↳ Phase 1 已开工（见 spec §10.1）：引擎抽象 + 引擎选择决策表、Windows 内置 OCR（`Windows.Media.Ocr`，含 `TextAngle` 去偏斜坐标还原）、离线组件包校验（SHA-256 + Ed25519 签名 + 版本强绑定）与打包脚本 `tools/build_ocr_component.py`、PP-ONNX 后端骨架（det→rec，已实现未验证）、命令 `ocr_image` + 前端命令面板「图片转文字…（本地 OCR）」→ 识别结果落新标签页。真机实测：台架表格截图识别 69 词框、还原 5 列 × 10 行、新标签页显示表格。组件已产出（onnxruntime 1.31.1 + PP-OCRv4 det/rec + 字典，合计 33.3MB，zip 20MB），PP-ONNX 端到端跑通且文字全对（优于系统引擎）；Phase 1.5 已做：像素级列分割（列对齐判据）+ 按列切条识别，PP-ONNX 路径从「8 列、词内全是空格」变为 **5 列 × 10 行**且文字干净；残余是数据列尾部裁剪与个别错字（spec §10.2.1）。
      ↳ 列还原（引擎无关）已在 `lumelog-core::ocr` 做完：词框分行 → 找跨行重复且宽于字距的列缝（阈值按**字符宽度**算，不按词宽——中文标签按词宽算会把阈值抬到真实表格没有的量级）→ 填格 → `column_text(i)` 取一列；400 行 × 8 列重建 2.16ms。Phase 0.5 也已落地：扰动测试（位置抖动/框合并/框拆分/丢框/噪声框）+ 仿真 corpus（`docs/ocr-samples/`，8 样本覆盖 CAN 台架工具/SCADA 报警表/监控面板/终端结果表，各含 clean 与 noisy，图像 + 逐词框 + 逐格真值，生成器 `generate.py` 可重跑）+ CI 断言（`crates/lumelog-core/tests/ocr_samples.rs`，词框直喂 → 8 样本 300 格逐格与逐列比对）。为此加了两处防护：**可信词聚类**（只在别的行也出现的词参与列缝计算，孤立噪声框不会切断列缝）与**相接框拼接**（间隙 ≤2px 不插空格，检测器把一个词切两半时 "1200" 不会变成 "12 00"）。spec 里另立四节待实现：坐标映射（EXIF 归一化、缩放与去偏斜还原、显示层单一映射对象）、置信度与纠错（`conf: Option<f32>`、列类型校验、易混字符只提示不改、语言包 fallback 链）、验收样本与 Phase 0.5（corpus 目标 ≥20 张，**门槛只认真实样本口径**：CER ≤2%/≤5%、WERR ≤2%、数值 exact-match ≥98%、列归属 ≥95%、取列一致 ≥99%）、以及组件包的离线可装验证清单（断网干净机装完即用是可用性命门）。
      ↳ 增量1 已交付（Plan 17 `feat/plugin-syntax`，spec `docs/specs/2026-10-30-plugin-syntax-design.md`）：声明式语法高亮插件——`$APP_CONFIG/LumeLog/plugins/*.json` 一个文件一个语法（`id/name/extensions/lineComment/keywords/rules`，规则 `regex + tag`，tag 限 className/keyword/number/string/comment/propertyName/operator 七个），Rust `plugins.rs` 校验加载（坏文件逐条报错不阻塞、id 按文件名序去重、`deny_unknown_fields`），前端编译为 StreamLanguage（正则 JS 方言校验在前端，坏规则跳过并回报）；状态栏「语法」下拉出现插件模式（id `plugin:<id>`），AUTO 按扩展名匹配（内置优先）；命令面板「重载语法插件」。
      ↳ 增量2 已交付（Plan 18 `feat/plugin-parser`，spec `docs/specs/2026-10-30-plugin-parser-design.md`）：QuickJS 逐行解析插件——`plugins/*.js` 定义 `var plugin = { id, name, extensions, columns, parseLine(line, ctx) }`，返回对象（列 key→值）或 null 跳过；rquickjs 沙箱（同脚本引擎 64MiB/1MiB 栈/300s/可取消，元数据加载 5s）；工具栏「解析」开 dock（与报文/测量互斥），按文档扩展名预选插件，512 行/批流式进虚拟表格（`parserpanel.ts`，行号列 + 插件列），点行跳源行，插件 console 输出进 dock 控制台（200 行上限）；单元格字符串化截断 4096 字符。无过滤/导出（后续搬 CanPanel 能力）；Wasm host 为增量3，待做。
- [x] 常见文档格式查看与导出（PPT 等 Office 格式）
      ↳ docx/xlsx（Plan 19）、PDF 文本提取（Plan 21）+ 真渲染（Plan 22）+ 文本搜索（Plan 24）、pptx 文本提取（Plan 25 `feat/pptx-text`：幻灯片数值排序、分隔行标记、TXT 导出；真渲染不做——版式/主题/图片成本远超价值，.ppt 老二进制格式不支持）。
      ↳ PDF 已交付四步（Plan 21 `feat/pdf-text` 文本提取、Plan 22 `feat/pdf-render` 真渲染、Plan 24 `feat/pdf-search` 文本搜索、Plan 26 `feat/pdf-select-thumbs` 文本选择 + 缩略图）：真渲染用 pdf.js（动态加载，主包零增长，worker 按需），查看器 dock 两态——pdf 显示 canvas 翻页/页码/缩放（0.5–4、±1.25 步进、适应宽度）与全文档文本搜索（大小写不敏感、命中高亮跟随缩放/翻页、Enter/◀▶ 循环跳转、Esc 清除；命中框为字符比例近似、跨 item 词不识别，见 spec §3）、TextLayer 文本选择与复制、懒加载缩略图栏（点击跳页）；文本提取保留为 TXT 导出按需能力（open 不再预提取，文本层损坏的 PDF 仍可渲染）；扫描件无文本层不 OCR。PPT 真渲染不做，pptx 文本提取见下条。
      ↳ 增量1 已交付（Plan 19 `feat/doc-viewer`，spec `docs/specs/2026-10-30-doc-viewer-design.md`）：工具栏「查看」打开 xlsx/xlsm（`calamine` 表格：sheet 下拉、窗口加载、CSV 导出）与 docx（zip+quick-xml 提取正文段落、TXT 导出）；复用解析插件的虚拟表格（`ParserPanel`）。PDF 推迟（查看需 pdfium 级渲染引擎，原生库体积与分发代价大）；PPT 推迟（版式复杂、文本提取价值低）；xls/ods 推迟（calamine 支持但测试面翻倍）。
