# 功能清单

LumeLog 功能规划与交付记录。`[x]` 已交付，`[ ]` 待做；`↳` 为交付细节（分支 / Plan 编号、实现要点、验收方式）。

## 已交付

- [x] 基础文本编辑、语法高亮、正则搜索替换
- [x] 多编码自动识别与切换
      ↳ 同编码保存 UTF-16 时保留原来的 BOM 状态。保存与桌面导出共用同目录临时文件和提交前检查，核对目标文件身份、大小、修改时间、权限及首尾各 512 字节样本。只读文件拒绝替换，Unix 上保留原有读写执行位。
      ↳ 显式编码支持 `utf16le`、`utf-8-sig`、`cp936`、`sjis` 等别名。跨 UTF-16 字节序或单字节换行格式切换会按原始字节重新索引，同步行数和行尾。追加、建索引共用分块扫描，支持拆开写入的 UTF-16 码元和未换行的末行。文件被替换时核对文件身份与原始首尾样本。
- [x] 流式加载大文件，超过 200 MiB 自动进入只读列表
      ↳ 支持超过 4 GiB 的日志，每 256 行共用一个 64 位起点，等长记录存步长，变长记录按跨度选 16/32/64 位相对位置。行号协议最多容纳 4,294,967,295 行，实际容量取决于可用内存。行索引、追加和编码切换都使用相同的分组逻辑。
      ↳ 只读列表一次取窗最多预览 4 MiB 源字节。超过预算的行单独标记，悬停可看原始长度。编辑器拒绝加载裁剪数据。命令行 `open --head N` 和 `--tail N` 分段解码选中的完整记录，保留真实空行，输出换行为 LF。
- [x] 只读日志按 `Ctrl+F` 查找每一处命中，支持区分大小写、整词和逐行正则。`Enter` / `F3` 向下，配合 `Shift` 反向，首尾循环。完成后可在序号框输入目标并回车，按 `Esc` 关闭并释放结果。各标签独立，选中文字或右键也可以开始查找。
      ↳ 优先在已索引的起始行附近取每侧最多 64 个命中，后台按块统计并按需读取至多 128 个位置。行查询只看结果时默认查可见行和上下文，支持最多 10 万个连续区间。取消勾选后搜索全文，跳至隐藏行时退出「只看结果」。行查询面板内或关闭普通查找后，`F3` 仍按命中行跳转。
      ↳ 每次查询限单行、8,192 个 UTF-8 字节。普通查找可跨块查找超长行，正则要求单条记录不超过 200 MiB。超长列会打开完整行查看器，文件变化或切换编码后需重新查找。
      ↳ 点击长行标记、双击行号或选中后按 Enter，按约 64 KiB 源字节分页，边界避开多字节字符。支持页号跳转、Alt+左右方向键、Ctrl+Home / End、原始偏移提示、换行、本页查找（Ctrl+F）和本页复制。勾选「整行」后按 Enter 可跨页精确查找，Shift+Enter 反向跳转，可取消。按页记录命中次数、首末位置与列号，跨页结果只计起始页。查找词上限 8,192 个 UTF-8 字节，最多 131,072 个命中页。Ctrl+G 可在行内直接跳列。对于无分隔符的多字节旧编码，跳到远页可能要从行首解码以确定边界。
      ↳ 单击选中整行，Shift+单击或 Shift+上下键扩选，Ctrl+A 全选当前视图，Esc 清除。Ctrl+C 优先复制鼠标选中的文字，否则复制整行，Ctrl+Shift+C 附原始行号。右键可提取到新文档或导出。复制与提取按 LF 连接，解码后上限 16 MiB，超限提示导出。
      ↳ 按原始行号合并可见选区，最多 10 万个分散区间。导出分块保留原始字节、行尾和一份文件 BOM，取消时不提交部分结果。读取前校验文档版本及编码，读前和读后核对文件身份、大小、修改时间及首尾样本。保留全部这些属性的纯中部改写可能无法识别。
      ↳ 超长日志、报文、解析插件表格共用缩放滚动条，支持精确键盘翻行、翻页和首尾跳转，窗口尺寸变化时保持原行或继续跟随尾部。只读列表横滚时保留原行号。
      ↳ Ctrl+G 接受原始行号、相对行数（+20 / -5）、百分比（0%–100%）、末行 / end。只读模式从首个可见原行计算，隐藏未命中行时定位到下一个可见结果，超过最后一个结果则定位到最后一项。编辑和只读模式都支持“行:列”，列按状态栏的 UTF-16 位置计，超长列夹到行尾。显式输入列号或来自目录查找时定位原行，必要时退出只看结果，等待该行完整索引后标记并横向滚动。列号或匹配长度超过 4,096 时按需打开目标所在页。
      ↳ M1 已交付：`DocFile::chunk_at` 分块解码 + 64MB LRU + 前端只读虚拟列表按需取窗。
      ↳ Plan 37 `feat/bg-index` 后台流式索引：readonly 打开即首屏（估算行数 + 待索引占位），`open_deferred` + 后台线程逐 8MiB 块 `index_step`（每步短暂持锁，取块请求可穿插），tick 推进占位分界（前端 120ms 节流刷新），done 校正真实行数；UTF-16 经 `extend_u16` 偶对齐增量扫描（1 字节跨块 carry）；半截索引下 try_append 免疫、越界行拒绝。
- [x] DBC 文件导入，CAN 报文翻译、信号查看
      ↳ CAN 文本解析和 CSV / JSONL 导出、逐行脚本、JS 和 Wasm 解析插件共用同一套输入规则。草稿、未保存改动和换行已规范化的文本使用启动时的编辑器内容。其他文件使用独立游标顺序读取，支持后台索引尚未完成的日志。每条记录上限 200 MiB，读取中断、源版本变化或结果缺批会报告失败。编辑后清除过期表格，更换 DBC 后需要重新解析。
      ↳ CAN、BLF 和脚本输出在启动及提交前检查其他已打开文档（包括硬链接）。停止解析可在连续无效行和超长行内生效。
      ↳ 桌面导入 DBC 沿用文档编码探测。支持单选择器复用信号的 `Mode M :`、`Speed m0 :` 写法和旧版冒号后标记。仅解码当前分支，选择器缺失或截断时保留普通信号。区分同号标准帧和扩展帧，远程请求保留请求长度、数据与信号为空。支持带点号字节、单/双位 FD 标志及 `#R8` 的 candump，支持 `base dec/hex` 和带可选消息名的 ASC CANFD 记录。命令行可用 `--format blf` 读取 BLF 文件。
      ↳ M2 引擎已交付（Plan 2 `feat/m2-can-engine`，纯 Rust `lumelog-can`）：DBC 子集解析 + Intel/Motorola 信号位序解码（cantools golden 对拍）+ candump/ASC/正则三源 + 解码 CLI（10 万帧验收）。Plan 3 `feat/m2-can-panel` 已交付 IPC 命令层与 CanPanel 报文表格 UI：`can_parse` 后台流式解码（`spawn_blocking` + 惰性分块，边解边填、可中途 `can_cancel`）+ `dbc_import` 宽容导入 + `can_decode_snippet` 选中识别；前端固定表头虚拟表格，按标签页保留解析源和过滤条件，自动识别 .asc。按 ID 范围、标准/扩展、通道、帧类型、完整字节、消息、信号和时间窗组合筛选，导出复用相同条件。点行定位并高亮与同组上个可见帧的字节差异。ID 统计按通道、ID、格式、类型分组，列出帧数和平均/最小/最大间隔。缺时间戳的相邻对不计，时间倒退单独计数。支持下钻、返回、复制 TSV 和面板放大。
- [x] 日志行过滤、高亮标记、时序筛选
      ↳ `lumelog filter` 支持包含全部或任一、排除、正则、行号和时间范围、前后文去重。排除条件及范围始终约束上下文，前后最多各 10,000 行。按整数纳秒比较 ISO、epoch 秒 / 毫秒与时分秒，时分秒区间允许跨午夜。默认 JSON 统计，`--out` 导出原始记录，替换已有文件需 `--overwrite`。字面筛选分块处理超长行，正则和时间条件的单条记录上限为 200 MiB。
      ↳ 桌面 `Ctrl+Shift+F` 按标签保留条件、结果和当前位置。多条包含可选全部或任一，排除始终生效。行号、时间均可单边限定并叠加，支持时分秒跨午夜、自定义时间戳正则、前后文去重和本地命名预设。`F3` / `Shift+F3` 只遍历直接命中。普通编辑器原文高亮，只读视图可只显示结果且保留原行号。收起面板仍可跳转和清除。
      ↳ 查询与导出可显示进度、停止，主索引未完成时也能开始扫描。文字高亮最多 5 万处，命中行按连续区间存储，计数和导航不受高亮限制。可复制或提取结果（16 MiB、10 万区间）或直接导出。文档内容、版本或编码变化后过期查询失效。搜索失败或手动停止时保留上次结果。
- [x] 导出筛选后的报文/日志片段
      ↳ 桌面日志、CAN/BLF、MF4、文档查看器和脚本输出会检查源文件与目标是否相同，包含硬链接。写入同目录临时文件，成功后才替换目标。取消导出或脚本运行出错时，新目标可保留已完成部分。已有目标保持原样，部分结果另存为 `文件名.partial.扩展名`，重名顺延编号。检测到读写中断或目标发生变化时不提交结果。
      ↳ `export_lines` 使用与查询相同的条件进行流式导出。磁盘源保留 BOM、编码和原始换行。草稿、未保存改动和因单独 CR 规范化的编辑器内容导出为 UTF-8，采用当前换行，混合换行统一为 CRLF。禁止覆盖源文件或其他已打开文档。
      ↳ CAN 报文导出（Plan 6 `feat/m3-can-export` `export_csv` 宽表（meta+DBC 信号列、物理值）/`export_jsonl`（每帧对象），后端重解码并套用与 CanPanel 一致的 `frame_matches` 视图过滤，流式可取消）。
- [x] 本地图片识别、校对和表格提取
      ↳ Windows 使用系统 OCR，macOS 10.15 起可选 Vision，自动模式按系统实际支持的语言优先简体中文和英语。系统识别失败或没有文字时尝试本地 PP-ONNX 组件，Linux 使用离线组件。任何引擎都不上传图片。
      ↳ Vision 在原图上按词定位，返回候选文字的置信度，个别词无法定位时保留完整文字区域。校对时可从原图定位到单元格、筛出疑点、按列校验类型、修正或还原，再按所选行列复制或新建 TSV、CSV、对齐文本、普通文本文档。
- [x] 新建、批量保存和退出保护
      ↳ Ctrl+N、标签栏加号或双击空白处新建文档。Ctrl+S 首次保存时选路径，Ctrl+Alt+S 按标签顺序保存全部修改。未命名文档可设置保存编码和行尾，保存前不进入最近文件与磁盘会话。
      ↳ Ctrl+W 关闭当前文档。关闭其他、关闭全部、退出窗口时一次列出待保存的文件，提供保存、不保存、取消。中途取消或保存失败保留全部标签，已完成的写入生效。
- [x] 未保存编辑的崩溃恢复（影子文件 + 启动横幅恢复 + 侧栏开关）
      ↳ 每份草稿有独立恢复键，同名文档可分别找回。原文件缺失、只读或已有新修改时，旧内容恢复到新标签。未选择恢复的副本不会随自动打开的干净标签关闭而消失。
      ↳ M3 子项目 B1（Plan 7 `feat/m3-crash-recovery`）：编辑模式脏文档停输 2s 把全量文本+编码/行尾写入 `$APP_CONFIG/LumeLog/recovery/<FNV(path)>.lumelog`；启动以单列表横幅逐项“恢复/丢弃”（恢复后仍脏、保存才落盘）；保存/关闭/换编码后自动删影；侧栏“崩溃恢复”勾选开关持久化到 `config.toml` 的 `recovery_enabled`（默认开、禁用不删既有影子）。
- [x] 外部修改持续监听（干净自动重载 / 脏黄点+三选 / 删除与降级）
      ↳ 起始页支持打开、新建、目录查找、表格、OCR 和命令面板。Ctrl+P 按文件名和目录关键词快速打开已打开文档、草稿、固定项和历史，方向键与 Enter 选择，右键或 Shift+F10 复制路径、显示文件、移除单条。最近 20 条和手动固定的 20 项分别存储在 recent.json、pinned.json。清空历史保留固定项，恢复会话不重新写入历史。窄窗口一次展开一侧面板，恢复窗口后沿用原布局。
      ↳ Ctrl+Shift+T、起始页或右键标签栏重新打开关闭的磁盘文件（本窗口最多 20 项）。重开及会话恢复保留原行列、只读视图顶部源行号与手动编码、语法，文件变短时回到有效位置。清空历史同时清空已关闭列表，重开只读取磁盘文件。
      ↳ Ctrl+Tab / Ctrl+Shift+Tab 循环切换，Ctrl+Shift+PageUp / PageDown 移动标签。拖动可在边缘自动滚动，Esc 取消。侧栏与会话同步顺序，同名文件显示可区分的上级目录。右键可关闭右侧或移动到两端，未保存的文档走统一确认。关闭当前标签优先切到右邻。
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
      ↳ 目录级「在文件中查找」使用 `Ctrl+Shift+H`，支持从右键菜单带入选区、按文件识别编码或手选、整词及正则、文件名和目录筛选、可选大小限制、停止、只计数及跳过原因。分组传输与虚拟滚动支持最多 50,000 条命中行，结果可按路径和预览文字二次筛选、复制或新建清单。`F4` / `Shift+F4` 按完整路径前后跳转，编辑器核对位置并选中，保留已打开文档的编码及未保存修改。只读文件索引到达目标后显示原行。
      ↳ `lumelog find --dir logs --pattern DTC` 按文件探测编码并分块查找，支持整词、正则、指定编码、包含和排除通配符、递归开关、点目录与单文件大小限制。每行返回首处命中及上下文，默认最多 10,000 行。`--max 0` 只计数，目录、解码、二进制、超限和正则超长行均有诊断或统计。JSONL 返回完整路径和相对路径、从 1 开始的行及 UTF-16 列号。
      ↳ 桌面「工控工具 → 离线错误汇总」与行查询结果栏「错误汇总」共用本地分类、分组和 CSV 写出。扫描当前编辑器内容或独立文件快照，按标签保留结果，可停止、筛级别、查示例和首末时间、按次数/级别/首末行排序。行查询范围只统计命中行，不含上下文。`Enter` / `Shift+Enter` 定位首次 / 末次，每组最多 8 个原行样例，`Ctrl+C` 复制当前组。「复制结果」「提取」「导出 CSV」按筛选顺序输出全部可见组，保护表格公式前缀。最多 2 万组、16 MiB 分组键，超过 16 KiB 的行仅计数。达到限制后显示未分组数和首处跳转，超 200 MiB 单条报错。源内容或已用的查询结果变化后需重新汇总。
      ↳ `lumelog issues --file ecu.log --group fold --top 20 --out issues.csv` 在本地按中英文关键词逐行识别告警、错误和致命故障候选，复用时间与行过滤。支持原文、去行首时间戳、归并可变字段三种分组。JSONL 按次数、级别和首行号排序并给出总计、首末时间与样例。超过分组预算的命中仍计数，`--top 0` 不建立分组索引。
      ↳ `lumelog table` 按逻辑记录解析 CSV、TSV 和自定义分隔符，支持多行引号、`sep=`、跳过说明行、无表头、全表或单列条件、精确十进制排序、选列重排和原行号。统计模式不保留行索引。预览和导出按位置回读，输出 UTF-8 CSV / TSV。单条 16 MiB、4,096 列，排序键预算 256 MiB。失败时报告行号或条件，导出保护输入和已有目标。
      ↳ 桌面「工控工具」与命令面板的「分隔符表格」按标签保留筛选、排序、选区、列宽与滚动位置。支持未保存文本和索引中的大文件。`table_open` 构建记录位置索引，`table_rows` 按可见行列回读，`table_output` 按显示顺序复制、提取草稿或导出文件，`table_close` 释放。单元格预览 512 字节，复制原值与选区、新建文档上限 16 MiB。可选列重排、表头及原始行号。取消导出丢弃临时文件，保留已有目标。首处列数异常可定位，修改、保存、重载、追加或切换编码使旧表失效。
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
      ↳ Plan 12 `feat/roadmap-script`：工具栏/面板“脚本…”开启脚本管理器（`$APP_CONFIG/LumeLog/scripts/*.js`，列表/新建模板/保存/删除 + 控制台）；`onLine(line, ctx)` 对当前文档**逐行流式**变换（返回 string 保留/改写、null 丢弃），输出 UTF-8/LF 新文件；`rquickjs 0.14` 沙箱（无 fs/net/require，64MiB 内存/1MiB 栈/300s 超时/4GiB 输出上限、可取消），workspace MSRV 1.79→1.87。
      ↳ 支持未命名代码、脚本名筛选、模板新建（`Ctrl+N`）、刷新、重新加载、保存（`Ctrl+S`）、另存为 UTF-8 副本（`Ctrl+Shift+S`）、运行并导出（`Ctrl+Enter`）。脚本名主体支持 1–64 个英文字母、数字、下划线和连字符，自动补 .js。脚本文件及执行源码的 UTF-8 大小各限 1 MiB。新建和另存不覆盖，保存和删除核对原始字节版本，保护已经打开的文件。更新保留可无损往返的原编码、BOM 和统一换行，无法还原时可另存副本。切换和关闭窗口会提示保存、不保存或取消。
      ↳ `Ctrl+Shift+Enter` 只在内存试跑文件开头或选中行（默认 20，最多 200 行，输入与输出各 2 MiB，执行 5 秒）。编辑器多选区和只读筛选行保留实际行号，每次试跑重新初始化脚本，选区前的代码状态不会累积。对照表区分空行、跳过和改写，可查看控制台，点行号返回原文。成功后可复制或提取预览输出。正式导出始终处理全文。
- [x] 插件接口，支持用户扩展解析器：冷门编程语言的高亮/解析、冷门日志与报文格式，都应能以插件形式补入，不改主程序
      ↳ 三增量全部交付：增量1（Plan 17，见上）声明式高亮；增量2（Plan 18）QuickJS 逐行解析；增量3（Plan 23 `feat/plugin-wasm`，spec `docs/specs/2026-10-30-plugin-wasm-impl-design.md`）wasmi Wasm 解析插件——`plugins/*.wasm`（wasm32-unknown-unknown）导出 `memory/alloc/meta/parse/finish` 朴素 ABI，i64 打包 ptr/len 传 UTF-8 JSON（元数据与行记录同增量2 形状），256KB 完整行块喂入、fuel 每调用 5×10⁸ + 16MB 内存上限 + 300s/取消，512 行/批进同一虚拟表格；Rust/Go 等工具链均可产出，模板见 spec §3。体积账：wasmi 使应用 exe +2.07MB（立项预估 2–3MB 内）。

- [x] 图片转文字、校对与选列提取
      ↳ 从工控工具菜单或命令面板选择图片，支持 PNG、JPEG、BMP、WebP 和 TIFF。系统引擎优先，可切换至签名离线组件 PP-ONNX。支持取消、重试和语言选择。Windows 根据平台上限缩放并还原原图坐标，离线引擎按墨迹行列裁格，处理单字符列、长报文和深色终端。
      ↳ 预览图与表格双向定位，支持缩放、调整分栏、逐格编辑还原、校验类型、设置低置信度阈值与跳转疑点。系统引擎没有置信度时只做类型校验。可选择起始行、勾选行列、提取或跳过疑点行，复制到剪贴板或新建 TSV、CSV、对齐文本和普通文本草稿。
      ↳ 识别不自动替换可疑字符。8 张仿真图片的逐格核验和已知误差见 `docs/ocr-samples/README.md`，设计和组件分发见 `docs/specs/2026-11-10-image-ocr-column-design.md`。真实现场样本和性能验收仍待补充。

- [x] 语法和解析插件
      ↳ 增量1 已交付（Plan 17 `feat/plugin-syntax`，spec `docs/specs/2026-10-30-plugin-syntax-design.md`）：声明式语法高亮插件——`$APP_CONFIG/LumeLog/plugins/*.json` 一个文件一个语法（`id/name/extensions/lineComment/keywords/rules`，规则 `regex + tag`，tag 限 className/keyword/number/string/comment/propertyName/operator 七个），Rust `plugins.rs` 校验加载（坏文件逐条报错不阻塞、id 按文件名序去重、`deny_unknown_fields`），前端编译为 StreamLanguage（正则 JS 方言校验在前端，坏规则跳过并回报）；状态栏「语法」下拉出现插件模式（id `plugin:<id>`），AUTO 按扩展名匹配（内置优先）；命令面板「重载语法插件」。
      ↳ 增量2 已交付（Plan 18 `feat/plugin-parser`，spec `docs/specs/2026-10-30-plugin-parser-design.md`）：QuickJS 逐行解析插件——`plugins/*.js` 定义 `var plugin = { id, name, extensions, columns, parseLine(line, ctx) }`，返回对象（列 key→值）或 null 跳过；rquickjs 沙箱（同脚本引擎 64MiB/1MiB 栈/300s/可取消，元数据加载 5s）；工具栏「解析」开 dock（与报文/测量互斥），按文档扩展名预选插件，512 行/批流式进虚拟表格（`parserpanel.ts`，行号列 + 插件列），点行跳源行，插件 console 输出进 dock 控制台（200 行上限）；单元格字符串化截断 4096 字符。无过滤/导出（后续搬 CanPanel 能力）；Wasm host 为增量3，待做。
- [x] 常见文档格式查看与导出（PPT 等 Office 格式）
      ↳ docx/xlsx（Plan 19）、PDF 文本提取（Plan 21）+ 真渲染（Plan 22）+ 文本搜索（Plan 24）、pptx 文本提取（Plan 25 `feat/pptx-text`：幻灯片数值排序、分隔行标记、TXT 导出；真渲染不做——版式/主题/图片成本远超价值，.ppt 老二进制格式不支持）。
      ↳ PDF 已交付四步（Plan 21 `feat/pdf-text` 文本提取、Plan 22 `feat/pdf-render` 真渲染、Plan 24 `feat/pdf-search` 文本搜索、Plan 26 `feat/pdf-select-thumbs` 文本选择 + 缩略图）：真渲染用 pdf.js（动态加载，主包零增长，worker 按需），查看器 dock 两态——pdf 显示 canvas 翻页/页码/缩放（0.5–4、±1.25 步进、适应宽度）与全文档文本搜索（大小写不敏感、命中高亮跟随缩放/翻页、Enter/◀▶ 循环跳转、Esc 清除；命中框为字符比例近似、跨 item 词不识别，见 spec §3）、TextLayer 文本选择与复制、懒加载缩略图栏（点击跳页）；文本提取保留为 TXT 导出按需能力（open 不再预提取，文本层损坏的 PDF 仍可渲染）；扫描件无文本层不 OCR。PPT 真渲染不做，pptx 文本提取见下条。
      ↳ 增量1 已交付（Plan 19 `feat/doc-viewer`，spec `docs/specs/2026-10-30-doc-viewer-design.md`）：工具栏「查看」打开 xlsx/xlsm（`calamine` 表格：sheet 下拉、窗口加载、CSV 导出）与 docx（zip+quick-xml 提取正文段落、TXT 导出）；复用解析插件的虚拟表格（`ParserPanel`）。PDF 推迟（查看需 pdfium 级渲染引擎，原生库体积与分发代价大）；PPT 推迟（版式复杂、文本提取价值低）；xls/ods 推迟（calamine 支持但测试面翻倍）。
