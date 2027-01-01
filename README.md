<h1 align="center">LogLume · 澄章</h1>

<p align="center">
给「嫌 VS Code 太重、嫌 Notepad++ 打不开几 GB 日志」的人做的轻量编辑器。日常改文本该有的操作习惯、宏、语法高亮和 Git 面板都在，超大日志、工控编码、DBC/CAN 报文解析也在原生功能里。文件都在本地，不联网也能用。
</p>

<p align="center">
A lightweight editor for people who find VS Code too heavy and Notepad++ unable to open multi-GB logs. Everyday text editing (macros, syntax highlighting, a Git panel) and industrial log work (huge files, legacy encodings, DBC/CAN decoding) are both built in. Files stay local; the app works offline.
</p>

<p align="center">
  <a href="#中文">中文</a> ·
  <a href="#english">English</a>
</p>

仓库 / Repo：[GitHub](https://github.com/HackerSnail/LogLume) · 应用标识 / App ID：`com.lumelog.desktop` · 窗口标题 / Window title：`LogLume` · 许可证 / License：[Apache-2.0](LICENSE)

---

## 中文

### 简介

VS Code 功能全，但启动和内存开销大，打开 GB 级日志容易把资源占满；Notepad++ 只在 Windows 上跑，大文件、GBK 日志、CAN 报文都得靠插件；Sublime Text 是闭源商业软件，没有原生的 DBC / MF4 解析；Notepad-- 同属轻量替代，大文件性能和工控场景覆盖还有差距。LogLume（中文名「澄章」）既是处理台架、HIL 测试和嵌入式调试日志的工具：分块解码的大文件视图、GBK / GB2312 等老编码、DBC 信号解码与 MF4 测量数据；也是日常文本编辑器：多编码切换、正则查找替换、宏、语法高亮、Git 面板。

**适合谁用**：嵌入式、商用车动力电控、HIL 自动化测试的工程师用它打开台架产出的几 GB 连续日志、按 GBK / GB2312 读设备输出、看 DBC 解出的 CAN 信号；普通开发者用它改代码和配置文件，多编码、正则替换、宏、语法高亮和 Git 面板都在。要插件生态或 IDE 级开发，用 VS Code 更合适。

功能清单见 [docs/features.md](docs/features.md)，设计文档在 [docs/specs](docs/specs)，测试口径见 [docs/test-checklist.md](docs/test-checklist.md)，项目约定见 [docs/agent.md](docs/agent.md)。

### 功能亮点

* **实时监控** 在工控工具选择“打开并监控日志…”可同时跟随多个文件，包括空文件和小日志。上滚暂停后，点击新增行数或“末行已更新”可跳到首处变化。按 End 或点击“回到底部”继续跟随。写入程序保持打开时也能更新，轮转期间遇到文件缺失或暂不可读会自动重试。现有文件可在标签右键选择“监控当前日志尾部”。结束监控时，未超过 200 MiB 的文件会从磁盘重新载入编辑器。
* **日志实时提醒** 从工控工具或监控状态栏打开，按关键词、正则或错误级别跟踪新增内容。可先检查末尾 1,000 行或全文。标签上显示命中行数，点击最近 200 条预览中的一条可暂停跟随并定位原文，支持复制和导出 TSV。点“预设…”可将常用条件保存在本机，或直接选用通信超时、CAN 总线离线和复位示例。开启提醒后，可为当前标签选择“随会话恢复”。
* **提取提醒命中** 在提醒面板点“提取命中…”，从最近 200 条命中里勾选，按需带上前后文。支持复制含原始行号的文本、提取到新文档、按原始编码导出或将命中行加入书签。窗口打开后，新的写入不会混进本次提取。
* **日志监控总览** 集中查看监控中的所有日志、暂停后的变化和异常。按路径、条件或最近命中搜索，直接跳到对应行。可勾选多份日志暂停或恢复跟随、批量启用提醒预设。也可固定画面供排查，复制筛选后的统计或导出跨文件命中预览。
* **超大日志**支持超过 4 GiB 的文件。超过 200 MiB 自动进入只读，后台分组建立行索引，边读边显示。虚拟列表只取当前窗口，遇到异常长的记录会标明仅预览行首。滚动条或 `End` 可到达最后一行，滚轮仍按原行高移动。
* **回到刚才的位置**。`Ctrl+Alt+←` 后退，`Ctrl+Alt+→` 前进，`Ctrl+Shift+Backspace` 回到上次编辑位置。右键「位置导航 → 跳转历史」可按文件名、行列号筛选。编辑器和只读日志共用本窗口的历史。
* **标记重要行**。在编辑器或只读日志中，单击行号旁的书签栏或按 `Ctrl+F2` 切换书签。用 `F2` 和 `Shift+F2` 循环跳转。只看查询结果时，跳过被隐藏的书签。每个文件最多 2,000 个，未保存编辑中的书签随文件保存。
* **整理书签并提取现场片段**。`Ctrl+Shift+F2` 打开列表，按行首文字或 `#15` 精确找行。可一键标记查询直接命中、勾选书签、加入前后文并去重，再复制、提取到新文档或导出。只读日志导出保留源字节，编辑器按当前内容导出 UTF-8。大段原文可分块导出并随时取消，点“导出含行号”还能带上每行在源文件中的位置。
* **定位并修改文字**。在编辑器按 `Ctrl+F`，可粘贴多行或勾选「仅选区」。`Enter` / `F3` 向下，按住 `Shift` 反向。输入命中序号直达，或用「全选命中」同时编辑最多 5,000 处。展开箭头可单次替换，`Ctrl+H` 把当前条件和范围带到替换预览。大文档按 `Enter` 开始后台查找，随时可停止。
* **跨标签查找** 按 `Ctrl+Shift+H`，将“磁盘目录”切到“已打开文档”“仅未保存”或“监控日志”。也可以在命令面板选择“在已打开文档中查找…”。查找使用编辑器里的未保存文字和各标签的编码，按 `F4` 或 `Shift+F4` 可跳到下一处或上一处仍有效的结果。
* **只改查到的行**。在「已打开文档」或「仅未保存」中查找，按路径或预览二次筛选，点「在结果行中替换」。可以换一个查找词。替换预览会逐行查找筛选范围内的全部匹配，跳过只读和已过期的行。
* **给命中行加书签**。在跨标签查找结果中点「结果行书签」，按文档核对已有、缺少和跳过的行数。可以批量添加，也能只移除筛选范围内的书签。监控日志同样适用。
* **提取完整原文**。跨标签查找后点「提取原文」，勾选文件并设置前后文，可加原行号或文档标题，再复制、新建文档或另存 UTF-8 文本。复制和新建文档合计限 16 MiB，更大的结果可用「另存文本」分块写入。监控日志保留查找时的内容，后续追加不混入。
* **查看和提取命中**。在编辑器查找栏点“结果列表”或按 `Alt+Enter`。按上下键定位、空格勾选，按住 `Shift` 可连选。完整匹配、去重后的所在行和含行列号的 TSV 都能分块另存为 UTF-8 文件，超过 16 MiB 也可导出，支持中途停止。复制、提取到新文档和捕获组模板导出仍限 16 MiB。未勾选时工具栏处理全部命中，也可批量加书签。
* **提取自定义分组**。打开正则查找，输入 `ECU(?<id>\d+) RPM:(\d+)`，在结果列表选“捕获组模板”，用 `$<id>\t$2` 提取编号与转速。按 `Enter` 试取前 3 处，勾选“去重”保留首次出现的值。模板只提取，不改原文。
* **整理 JSON 和 JSON Lines**。右键「格式化」或按 `Ctrl+Shift+P` 输入 `JSON`。格式化、压缩和校验可处理全文或多个选区，保留大整数、小数原貌、重复键和转义。JSON Lines 按非空行校验和压缩。遇到问题可跳转并复制错误位置，所有记录通过后才会修改。
* **整理 XML**。按 `Ctrl+Shift+P` 输入 `XML`，选择格式化或只校验。保留声明、原始属性、注释、CDATA、混排文本和 `xml:space` 指定的空白。支持多个选区，有错可跳转，全程不加载外部实体。
* **排版 SQL**。右键「格式化 → SQL：排版」或在命令面板输入 `SQL`。可单独选择完整语句排版。保留单行注释换行、引用文本、命名参数和子查询。遇到未闭合的引号、注释或括号时定位问题。工具按词法排版，不执行 SQL。
* **核对批量替换**。按 `Ctrl+H`，输入查找和替换内容，用 `Ctrl+Enter` 预览。支持多个选区、跨行文字和正则捕获组。空格勾选，双击返回原文。给每行加前缀时，查找 `^`，同时开启正则、逐行锚点和允许零宽。
* **一起改多份文件**。在 `Ctrl+H` 范围中选「多个文档」，或从命令面板打开「在多个文档中替换」。可只勾选未保存文档。预览后点文件名核对，按整篇或单处勾选。确认时会列出完整路径和数量，应用后可在各标签单独撤销，保存才写盘。命令面板的「撤销上次多文档替换」和「重做上次多文档替换」会列出能处理的标签和跳过原因。
* **在只读日志中查找**。按 `Ctrl+F`，输入内容后按 `Enter`。支持区分大小写、整词和逐行正则。`Enter` 或 `F3` 逐处向下，按住 `Shift` 反向。统计期间可先浏览附近的命中，完成后输入序号跳转。过滤后默认只搜可见行。`Esc` 关闭并回到日志。
* **查看与提取日志行**。点击长行标记、双击行号或选中后按 `Enter` 分页查看，`Ctrl+F` 在本页查找。勾选「整行」后按 `Enter` 可跨页查找，`Shift+Enter` 反向跳转。`Ctrl+G` 在查看器里定位到指定列。上下键、`Page Up/Down`、`Home/End` 移动选中行，按住 `Shift` 移动或单击扩选，`Esc` 清除，`Ctrl+A` 全选当前视图，`Ctrl+C` 复制，`Ctrl+Shift+C` 附原行号。右键可提取到新文档或按原编码导出完整记录。筛选后只取可见行。
* **保护磁盘上的改动**。每个打开的文件独立合并修改通知。收到外部改写通知后，干净的文档自动刷新，有未保存内容时可从提示条或保存冲突窗口点“对比磁盘…”，只把勾选的差异合并到编辑器。保存可编辑文件时，程序会核对打开时和保存前的完整原始内容，即使文件大小和修改时间未变也能发现中部改写。遇到冲突可以另存副本、重新加载或确认覆盖。确认后目标再次变化会停止保存，保留当前编辑。
* **工控编码**：UTF-8 / UTF-16、GBK / GB18030 / Big5 / Shift-JIS、EUC-JP / KR、KOI8-R / U 自动识别与切换，编码和行尾在保存、导出时保持一致。设备与 ECU 导出的老编码日志不用先转码。
* **直接分析编辑器内容**。将报文粘贴到新文档即可解析和导出。逐行脚本、解析插件和 CAN 文本源会读取启动时的草稿或未保存内容。只读日志还在建索引时，也可以扫描全文。
* **文件对比**。`Ctrl+Alt+D`、标签右键或命令面板打开。左、右侧可分别选文档、打开文件或限定原始行范围。已修改的文件默认对照当前磁盘内容，按标签所选编码读取。支持只看差异、忽略大小写和空白变化、用 `F3` / `Shift+F3` 切换差异、双击回到原文，并复制或导出统一差异文件。按空格勾选一处或多处差异，点“合并”选择更新哪一侧。可一次撤销，不会自动保存。
* **日志直接转表格**。在工控工具打开“日志和插件解析为表格”，自动识别 JSON Lines、logfmt 和常规时间级别日志。用“选列与范围”选择嵌套字段和原始行号区间，点“未识别”核对坏行。支持未保存文本和只读大文件。每批最多 20 万行、64 MiB 单元格文本，复制和“导出本批”沿用表格的筛选、排序和勾选。
* **全量导出日志字段**。五种内置日志解析方式都可直接点“全量导出”，按原始行号跨批次写出完整值。可选列和范围，输出 CSV、TSV 或 JSONL。默认跳过并报告异常，也可遇错即停或单独导出未识别行。命令行可用 `lumelog fields`。
* **试跑 CAN 正则**。在工控工具或 `Ctrl+Shift+P` 打开「CAN 正则试跑与规则」，选择内置示例或输入自己的表达式。可从文档开头、当前行或手填样本预览最多 12 行，核对通道、时间、ID、帧类型、数据和跳过原因。「应用到面板」只设置当前文档的报文源，「应用并解析全文」立即解析。周期和信号越界检查里也能试跑，确认后只填入正则。点「保存规则」才会将规则写入本机，样本不保存。
* **自定义日志拆列**。在工控工具或 `Ctrl+Shift+P` 中选“自定义正则解析为表格”。写一个命名组就能生成一列，例如 `ECU(?<id>[0-9]+)\s+RPM:(?<rpm>[0-9.]+)`。用当前行、文档开头、内置示例或手填样本试跑，再选列和范围。仅点“保存规则”才会把名称、正则和大小写设置写到本机，样本不保存。
* **插件结果表格**。在工控工具里打开“插件解析为表格”，按列、数值、空值或正则筛选。点表头排序，Shift 点表头按文本排。勾选后可复制、提取到新文档或按当前顺序分批导出 CSV、TSV、JSONL，点击数据行返回源日志。
* **脚本管理器**。命令面板选“脚本…”，直接编辑或从去空行、筛告警、连续去重、加行号、提取 JSONL 等模板开始。`Ctrl+S` 保存，`Ctrl+Shift+S` 另存为 UTF-8 副本，`Ctrl+Enter` 运行并导出。遇到同名或磁盘版本变化会保留原文件。
  先按 `Ctrl+Shift+Enter` 试跑文件开头或选中行，原文与输出并排显示。点行号回到原文，或把预览结果复制、提取到新文档。
* **CAN 与测量数据**：DBC 导入与信号解码，candump / ASC / 正则 / CAN FD / BLF 报文源，MF4（MDF4）测量数据的表格与波形视图，报文过滤及 CSV / JSONL 导出。
* **本地图片转文字**可从工控工具或命令面板打开。Windows 使用系统 OCR，macOS 10.15 起可用 Vision，自动模式在系统引擎不可用或未识别出文字时尝试本机的 PP-ONNX 离线组件。点击原图定位识别格，核对低置信度和类型异常，勾选行列后复制，或新建 TSV、CSV、对齐文本和普通文本文档。
* **检索与导出**：行过滤与高亮、时序筛选、目录级「在文件中查找」、替换预览、筛选片段导出、CSV / TSV 分隔表格视图。
* **编辑体验**：CodeMirror 6 语法高亮（数十种语言）、正则查找替换、行操作与格式化、书签、宏录制与自定义快捷键、命令面板（`Ctrl+Shift+P`）。
  右键「行操作」或从命令面板执行排序、去重、反转等。单光标处理整篇，多个光标或选区只处理触及的行。连续行一起处理，隔开的片段各自排序或去重。书签跟随原文，末尾换行保留，Ctrl+Z 一次撤销所有片段。
  大范围行操作在本机后台运行，点「停止」或按 Esc 即可取消。切换文档、更改选区或继续编辑会停止任务。录制和播放宏时按顺序同步执行。
  「全部行操作」可搜索 19 种操作。自然排序会把「设备2」放在「设备10」前。数值排序精确比较整行十进制数和科学计数法，保留标题、空行等非数值行的位置。清理重复告警可用「连续行去重」，也可只保留重复行或只出现一次的行。
  想先核对改动时，打开「行操作预览」。选择「差异位置」比较同一位置前后的文字，选「移除或合并」查看实际删除的原行或合并去向。点原行号返回原文。可生成全文副本（UTF-8，最多 16 MiB），也可应用到原文并单步撤销。
  右侧概览条显示非空行密度和当前视口，点击或拖动即可跳行。超过 50 万行时仍可通过视口框定位。需要更多编辑空间时，在命令面板选「切换概览条」。
* **Git 与扩展能力**：Git 状态 / 提交 / 分支 / 远端 / 冲突面板、QuickJS 逐行脚本、WASM 解析插件。
  右侧「文档信息 → Git」支持按路径和状态筛选，每页 60 项。部分暂存的文件可分别查看已暂存、未暂存和相对 HEAD 的总差异。点提交再点文件，可核对这次提交与第一父提交的差异，返回时保留文件列表页码。「复制预览」只复制预览中的补丁文本。二进制内容及超过 4 MiB 的版本会跳过，预览最多 4,000 行或 512 KiB，遇到超过 32 KiB 的行时提前停止。
  取消暂存只恢复所选文件的暂存版本，磁盘内容不变。文件名中的方括号等符号按原样处理。部分暂存时，行内还原按钮「仅丢弃未暂存改动」会将磁盘文件恢复为暂存版本。如果已暂存删除又重建了同名文件，确认后会删除重建的文件。
  右键「丢弃此文件的全部改动」可同时放弃暂存和未暂存改动，恢复 HEAD 版本。HEAD 中没有的新文件会从磁盘和暂存区移除。确认框列出影响和磁盘大小。确认前后需读取文件核对内容，大日志可能耗时。发现文件、分支或暂存区变化时，请刷新后重新核对。
  合并遇到冲突时，按「冲突」筛选。点击文件名直接比较两侧，或切换到「共同版本 → 本地」「共同版本 → 对方」。预览区、行内按钮或右键菜单可选本地（ours，阶段 2）或对方（theirs，阶段 3）。某一侧没有文件时，选择该侧表示删除。确认前核对文件大小、版本和是否会覆盖手工修改。变基时请按 Git 的阶段号辨别两侧。
  要手工合并，在冲突预览里点「打开文件」，编辑器会尝试定位到第一个冲突标记。编辑并保存后，点「标记为已解决」或用右键菜单暂存磁盘结果。若已手工删除文件，会另行确认保留删除。未保存的编辑和常见起止标记会阻止操作。请自行核对合并内容和残留的等号分隔行。
  **提交范围**由提交框上方的选项决定。有暂存内容时默认只提交暂存区，保留后续改动。没有暂存内容时使用「暂存并提交全部」，包含仓库中未被忽略的未跟踪文件。筛选不缩小提交范围。提交前请先保存需要纳入的编辑，核对范围后点击按钮或按 Ctrl+Enter。
  在当前会话里，提交信息按仓库、分支分别保留。分离 HEAD 时按提交保留，合并时按父提交组合保留。合并框优先填入 Git 的合并标题，显示来源和暂存范围。解决冲突、刷新或切换文件后可继续写。成功提交后清空对应草稿。
  点「中止合并」先核对删除、恢复 HEAD 和仅还原暂存区三类文件。可按路径或操作筛选，确认仍作用于整份清单。按冲突及合并来源改过的路径判断范围，其他路径的修改会保留。**恢复或删除会丢失同一路径上的手工修改，包括重新暂存的内容**。仅还原暂存区时会保留磁盘文件。
  点 Git 标题可收起整个小节。收起小节或隐藏文档信息栏后，切换文件不会再触发仓库扫描。展开后点「最近提交」查当前路径沿第一父提交的最近改动，再点提交摘要看这次差异。重命名前的路径需要单独查找。
* **文档查看与恢复**：xlsx / docx / pdf 查看、崩溃恢复、外部修改监听、会话恢复、`.log` 文件关联与单实例启动。
* **AI 助手（可选）**：默认关闭，要在设置里显式启用并填写自有接口与 Key 才会联网。Key 明文保存在本机 `config.toml`，不随仓库分发。
  解释选中行、归纳错误和总结查询时，先在本机准备样例，再打开可编辑的发送预览。可核对目标主机、模型、系统指令和附带的历史，删改正文或取消。普通对话仍按 Enter 直接发送。文件片段最多 200 行，本轮含提示和补充要求最多 40000 个 UTF-16 码元。
  切换接口地址时请填写对应的 Key，或勾选清除旧 Key。应用不自动跟随重定向，请直接填写最终接口地址。无需在地址中填写账号、密码或查询参数。切换接口或停用后，往后的请求不会自动附带此前对话。
* **界面**：浅色 / 暗黑 / Dracula 主题（可跟随系统）、三栏布局、文档信息栏、中文右键菜单。macOS 使用系统原生菜单栏与 Overlay 标题栏，Windows / Linux 使用自绘标题栏。
  文档信息栏显示编辑区的当前行数、文本长度、行尾和未保存状态。只读日志会显示已索引的行数。「复制属性」复制文件路径、磁盘字节数等信息，便于记录问题。未提交的标签输入在切换文档后仍保留，关闭该文档时清除。

### 快速开始

**安装**：打包目标配在 `app/src-tauri/tauri.conf.json`，覆盖 nsis / dmg / deb / rpm / appimage。

**下载 v0.1.0**：全部安装包托管在 [Gitee Releases](https://gitee.com/hackerSnail/log-lume/releases/tag/v0.1.0)，点击即下、无需登录。

| 平台 | 安装包 | 下载 |
| --- | --- | --- |
| Windows 10+ (x64) | NSIS 安装程序 | [LogLume_0.1.0_x64-setup.exe](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_x64-setup.exe) |
| macOS · Intel (x64) | DMG 镜像 | [LogLume_0.1.0_x64.dmg](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_x64.dmg) |
| macOS · Apple Silicon (arm64) | DMG 镜像 | [LogLume_0.1.0_aarch64.dmg](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_aarch64.dmg) |
| Linux · Debian (amd64) | DEB 包 | [LogLume_0.1.0_amd64.deb](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_amd64.deb) |
| Linux · RPM (x86_64) | RPM 包 | [LogLume-0.1.0-1.x86_64.rpm](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-0.1.0-1.x86_64.rpm) |
| Linux · 通用 (amd64) | AppImage | [LogLume_0.1.0_amd64.AppImage](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_amd64.AppImage) |
| HarmonyOS · arm64 | Stage HAP | [LogLume-Harmony-arm64.hap](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-Harmony-arm64.hap) |
| HarmonyOS · x86_64 | Stage HAP | [LogLume-Harmony-x86_64.hap](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-Harmony-x86_64.hap) |

Windows 双击 `.exe` 安装；macOS 打开 `.dmg` 拖入 Applications；Linux `.deb` 用 `sudo apt install ./xxx.deb`、`.rpm` 用 `sudo dnf install ./xxx.rpm`、AppImage 加执行权限后运行。Windows 需要 10 及以上，这是 Tauri v2 与 WebView2 运行时的最低要求。Linux 需要装好 WebKit2GTK 等 Tauri v2 平台前置依赖；macOS 需要 Xcode Command Line Tools。

没有打开的文档时，可以从起始页新建、打开或拖入文件，直接使用目录查找、表格和图片转文字。按 `Ctrl+P` 快速打开，输入文件名或目录片段，多个关键词用空格分隔。方向键选择，Enter 打开，Esc 依次清除筛选和关闭。右键或按 Shift+F10 复制路径、在文件夹中显示或移除记录。最多保留 20 条最近记录，另可固定 20 个路径。清空记录会保留固定项，文件本身不受影响。

启动时优先打开命令行或文件关联指定的文件。没有指定文件时，先显示上次使用的文档。其余文件在后台按原标签位置恢复，期间手动切换、编辑或新建的标签会保持在前台。重新打开和启动恢复会记住编辑器光标、只读视图顶部的原始行号、手动编码和语法。窗口内可重开最近关闭的 20 个文件，清空历史后失效。重开读取磁盘内容，未命名草稿和明确丢弃的改动不在其中。

打开后用 `Ctrl+O` 选日志文件，`Ctrl+Shift+F` 做行过滤与高亮，按 `Ctrl+G` 或点击状态栏的行号跳到指定位置，`Ctrl+Shift+P` 搜命令。导入 DBC 后在报文面板看信号解码结果，MF4 文件有独立的表格与波形视图。

只读日志可用 `Ctrl+G` 输入 `2:85196813`，直接定位第 2 行第 85,196,813 列。列号从 1 开始，按 UTF-16 单元计。超过 4,096 列的目标会打开完整行查看器，目录查找也能直接跳到对应页。整行查找区分大小写，按字面匹配，跨页结果只计一次并高亮起始页内的部分。查找词最多 8,192 个 UTF-8 字节，支持最多 131,072 个有命中的页。

**重载自定义高亮**。用 `Ctrl+Shift+P` 打开“语法插件加载报告”，复制本机插件目录。添加或修改 JSON 后执行“重载语法插件”，已打开文档会同步更新。自动模式显示识别结果。手选插件暂时不可用时先按纯文本显示，修复后重载可恢复。

**在一批日志里定位故障码**时，按 `Ctrl+Shift+H` 选择目录，填入 `DTC-P6104`。在「包含」中填 `*.log;*.txt`，「排除」中填 `backup;*_bak.*`。按 `Enter` 后可在结果中按路径或预览文字二次筛选。单击或按 `Enter` 打开原文，`F4` / `Shift+F4` 前后跳转。再次打开面板可回到清单，复制或新建文档。清单含路径、行列和命中附近的预览，长行可能省略部分内容。

目录查找读取磁盘，已打开文档的未保存内容会保留。默认递归并自动识别编码，不限制单个文件的大小，最多列出 10,000 条命中行。可改为 50,000 条或只计数。二进制文件、解码异常和读取失败会单独统计。正则查找跳过超过 200 MiB 的单行，字面查找可继续匹配这些行。

**排查故障上下文**时，按 `Ctrl+Shift+F` 打开行查询，选「错误与异常」预设，或添加多条包含、排除条件。按 `Enter` 应用，`F3` / `Shift+F3` 在直接命中间跳转。行号与时间可同时限定，时分秒支持跨午夜。前后文自动合并，仍受排除条件和范围约束。只读日志可切换「只看结果」，普通编辑器会在原文中标记。各标签保留独立条件，可将常用条件命名保存到本机。

复制和提取会带上上下文，最多 16 MiB 和 10 万个分散区间。更大范围可直接按当前条件导出。磁盘查询保留原始编码和换行。新建文档、未保存的改动和含单独回车的编辑器文本按当前内容查询，导出为 UTF-8。文字高亮最多 5 万处，仍可遍历和导出全部命中。

**离线错误汇总**可从「工控工具」或命令面板打开，按中英文关键词识别告警、错误和致命候选。默认忽略行首时间，也可按整行或合并变动字段分组。行查询完成后点「错误汇总」，只统计直接命中的行，不计前后文。点击分组或按 `Enter` 定位首次，`Shift+Enter` 定位末次，也可选择中间示例。按级别、示例文字或首末时间筛选后，可复制为 TSV、提取到新文档或按显示顺序导出 CSV。计数包括超限未分组的候选，导出只包含列表中的组。结果用于初筛，请回看原文确认。

**查看分隔符表格**可从「工控工具」打开，或在命令面板中搜索「分隔符表格」。程序会读取当前文档，包括尚未保存的编辑。可指定分隔符、表头和要跳过的说明行。点击列头依次切换升序、降序和文件原序，按住 `Alt` 点击可按文本排序，拖动列边缘可调整宽度。筛选中留空列号会搜索所有列，多个条件需要同时满足。

方向键移动，`Shift` 扩选，点击原行号选整行，`Ctrl+A` 选中全部结果，`Ctrl+C` 复制单元格原值或选区 TSV。双击或按 `Enter` 定位到原文。斜纹表示该行缺少这一列。长单元格仅预览开头，提取仍读取完整值。在「提取 / 导出」选择全部结果或选区，填入 `3,1,5-8` 等列号即可重排列，再复制、新建文档或导出 UTF-8 CSV / TSV。复制和新建文档限 16 MiB。清空表格可释放索引。

在「工控工具 → CAN 周期检查」中直接扫描当前日志、未保存草稿或单独选择的 BLF，无需先解码到面板。以 10 ms 周期、允许偏差 1 ms 为例，填下限 `9`、上限 `11`，ID 填 `0x123` 或 `0x120..0x12F`。限值含两端，可保留三位小数。两项留空时仍检查缺失时间戳和时间倒退。支持按原文行号或 BLF 帧序号限定范围，点「使用选区」可带入文本选区的起止行。

分组汇总和明细以微秒显示，按通道、ID、标准 / 扩展及帧类型分别计算。为保持相邻关系，面板的字节、信号、消息名和时间筛选不参与检查。点异常次数查该组，点前后行号定位原文，「返回周期报告」恢复当前页。BLF 只显示帧序号。输入页码按回车或用 Page Up / Page Down 翻页，「复制本页」复制含表头的制表符文本，「导出 CSV」保存当前排序和筛选下的全部页。

**检查整份 DBC 的信号越界**。在「工控工具 → CAN 信号越界检查」或报文面板点「越界检查」，没有 DBC 时先选择文件。直接扫描当前文档、草稿或 BLF，支持选区、行号或帧号范围。点「清空条件」可去掉面板带入的 ID、格式、通道及信号条件。留空上下限时使用 DBC 的有效范围，等值占位会跳过。只查一个信号时可自定义单侧或双侧限值，未填的一侧不限。ID 用 `0x123` 表示十六进制，信号定义序号从 1 开始。

例如要求至少 4 帧连续越界、跨度达到 30 ms、相邻间隔不超过 15 ms，分别填 `4`、`30`、`15`。恢复正常、方向变化或缺读数都会断段。填最大间隔时，缺时间或时间倒退也会断段。填最短跨度后只保留时间有效的段。检查统计会分开列出短帧、未激活、选择器异常和非有限读数。

在汇总搜索 `CAN0 0x123 #2` 后按回车，点越界计数看明细，或点信号名单独复查。明细可按方向和时间状态过滤，点首行、峰值行或末行定位原文，再点「返回越界报告」继续浏览。BLF 显示解码帧号。复制包含本页表头，CSV 按当前筛选和顺序导出所有页。跨度、时间戳用微秒，峰值原始整数保留完整位数。

要逐帧查看数据，在「工控工具」中解析日志，点「ID 统计」查看同通道、同 ID、同格式和帧类型的数量、平均/最小/最大间隔和时间倒退次数。点一组查看明细，再点「返回统计」恢复原筛选。「复制统计」可直接粘贴到表格。明细表里用 ↑/↓ 选帧、空格展开与同组上一帧的字节差异、回车定位源行。可按通道、帧类型和连续字节（如 `DE AD`）等条件筛选后导出 CSV 或 JSONL。

**对照两帧**。在报文明细表中选中数据帧按 `P` 固定为 A，选另一帧按 `C` 对照。没有固定基准时，`C` 使用筛选后同组的上一帧。也可以右击数据帧选择。切换筛选会保留基准，切换文件或重新解析会清除。对照窗口可交换 A / B、查看时间差、异或掩码、翻转位、缺失字节，勾选「仅差异」后复制 TSV。匹配同一 DBC 定义的同格式 ID 可进入「信号对照」，以 A 为基准离线试算 B。

**查 DBC 定义和告警**。从「工控工具 → DBC 浏览器与导入告警」或 `Ctrl+Shift+P` 打开。已导入时也可以点报文面板上的 DBC 文件名。双击报文查看信号，或在「信号」里跨报文搜索，例如 `0x123 rpm`。可按复用、浮点、枚举或超出声明长度分类。详情显示比例、偏移、单位、收发节点和字节位图。格内数字从原始值最低位 0 起，深色格标出 DBC 起始位。

右击已解码的报文行或 ID 统计行可直接查看 DBC 报文定义。展开报文，右击信号可跳到它在 DBC 中的声明，适用于多个复用分支共用信号名称的情况。趋势图选择物理信号后，展开「越界检查」查看声明行号和范围。点「填入 DBC 限值」只替换上下限，再点「检查」。相同的上下限可能是占位值，请先核对。

**离线试解码**。在 DBC 浏览器选报文或信号，点「离线试算」。从已解码的数据帧进入会带入原载荷，也可以手动粘贴 `010AFF`、`01 0A FF` 或 `0x01,0x0A,0xFF`。按 0–64 个字节的实际长度计算，短帧不自动补零。选中信号会标出对应字节，悬停查看二进制值和位掩码。用名称、单位或 `#65` 搜索，按已解码、复用未激活或载荷不足筛选。双击或按 Enter 查看定义，再打开试算可继续上次输入。

点任一字节或「逐位对照」，从位 7 到位 0 查看二进制数。下标是所选信号的原始值位号。用方向键移动，空格翻转，按 0 或 1 赋值。默认和原帧或本次打开时的载荷比较，也可以「设为基准」。变化处有圆点标记。可逐处跳转、还原单字节、恢复整个基准，或复制带异或掩码和 DBC 位号的差异表。新增和缺少的字节单列，不假定其值为零。

点「信号对照」查看与同一基准相比有哪些读数变化。每个信号上方是基准，下方是当前值。下拉菜单可看全部，或只看值变化、新增读数、缺失读数和未解码原因类别变化。比较使用原始位，可区分大整数、浮点正负零和不同的 NaN。两边都未激活的分支不会仅因选择器数值变动而列入变化。多页时可「复制全部匹配」为 TSV，包含每个信号前后的读数、位模式和载荷，最多 16 MiB。

选中已解码信号，点「修改信号…」，输入目标物理值、十进制原始值或十六进制位模式。按 Enter 预览回读值、变化字节和受影响的复用或重叠信号。也可点「选枚举」按代码或文字搜索，点击某行预览。无法精确表示的代码会标出并禁用。快捷按钮随输入方式切换，可试算有效的声明上下限、整数极值、浮点正负零或全 0 / 全 1 位模式。整数信号按最接近的原始值编码。超出 DBC 声明范围会提示，超出实际位宽会阻止应用。确认后点「应用到试算」。载荷框支持 Ctrl+Z 撤销、Ctrl+Y 或 Ctrl+Shift+Z 重做。

可复制 HEX、无时间戳的 candump 数据帧或当前页信号表。64 位整数请看原始值，物理值按双精度计算。试算只在本机内存中进行，关闭 DBC 浏览器会清空各报文的试算输入。不会修改文件或向设备发送报文。

点「结构检查」检查导入快照，按重复 ID 与名称、长度与位冲突、复用条件或数值与枚举筛选。可组合搜索 `0x123 Speed overlap`。重叠位图用 **DBC 位号** 标出两个信号各自和共同占用的位。点任一行号打开对应声明，点「查看定义」可检查完整信号，再回到原检查条目。「复制检查结果」复制全部匹配页为 TSV，最多 16 MiB。检查只读，跳过的声明请另看「导入告警」。

选择信号或枚举筛选报文时，会一起填入该信号在报文中的定义序号（从 1 开始）。比如 `Speed m0` 和 `Speed m1` 共用名称，选 `m1` 后，「有此信号」只保留解码出该定义的帧。「缺少信号」也会找出只解码出 `m0` 的帧。清空「定义序号」即可查所有同名分支，任一同名读数满足比较即可命中。报文详情中右击信号和导出 CSV、JSONL 遵循同一条件。改动 ID、ID 格式、报文名、信号名或重载 DBC 时会清空序号。

导入时，ID 的第 29 或 30 位被置位的报文会跳过，最高位 31 仍表示扩展帧。`VAL_` 必须能通过完整 DBC ID 和信号名唯一确定目标。多处声明可合并，同一个原始值有冲突标签时保留读数并省略该值的标签。未知或有歧义的目标在「告警」里给出行号。命令行 `dbc` 默认按严格模式报告错误，`--lenient` 可查看宽容导入的统计。

点行号打开 DBC 并按导入时的行号定位。在 BLF 视图打开原文将离开当前 BLF。点枚举值复制完整整数，点「筛选」按该代码替换当前报文条件。告警可搜索和跨页复制。修好并保存文件后点「重新载入」。成功换库会清空旧的报文结果，需要重新解析。导入失败或没有可用报文时保留旧库。移除 DBC 不删除文件。

**查看 CAN 趋势**。在报文或 ID 统计表中选一行，按 `T` 或点击「趋势图」。也可右击信号或直接点击展开区的字节。图中只含打开时已通过筛选的同组帧。可查看 DBC 物理值、字节、DLC 和相邻可见帧的间隔。时间缺失、倒退或全部相同时用组内序号，缺值处断线。

拖动选区或滚轮缩放，`0` 回到全组。点最高、最低或缺值定位读数。单击图后用方向键逐帧查看，按住 `Shift` 每次移动 10 帧，空格设置或清除参考帧。「复制读数」可将参考和当前帧一起粘贴到表格。双击或按 `Enter` 定位原文，BLF 在报文面板选中对应帧。

**同步对照两个读数**。在「对照」选择同组的另一信号、字节、DLC 或帧间隔。两图各自计算纵轴、均值、极值和缺值。可在任一图上拖选、滚轮缩放、逐帧移动或设置参考，底部同时显示两列读数及各自的参考差值。越界检查只用主读数，两图一起标出所选越界段。点 ⇄ 交换主次并清除旧限值，选「无」返回单图。复制和区间导出按原始帧并排列出两组数据。

**检查计数器连续性**。在趋势图把 DBC 整数信号或字节选为主读数，点「计数检查」。DBC 使用缩放前的原始整数，并按声明位宽预填范围。字节可选高 4 位、低 4 位或自定位段，位 0 为最低位。比如循环计数 0 至 14，起始值填 `0`、模数填 `15`，步长填 `1`，读到 15 会标为超出范围。递减计数可填 `-1`。

只按打开趋势图时已筛选的同组帧检查。缺值和超范围会断开。设置最大间隔后，超时、时间缺失或倒退也会断开。正常回绕、重复、跳号分别统计。仅步长为 ±1 时显示单圈跳过的值数，复位、筛选和多次回绕都会影响判断，不能据此确定丢帧数。选中一条结果可对照前后两帧、放大附近或直达源帧。可复制本页或按趋势图底部格式导出全部匹配项。用表格软件打开时请把长整数列按文本导入，以免自动舍入。

**查找越界段**。在趋势图点「越界检查」，填下限、上限或两者，再检查全组或当前区间。等于界限算正常，缺值或越界方向改变会断段。按序号、前后段或「最长段」定位，可放大该段，跳到起点、极值或终点，再回到原文或 BLF。首末跨度只计算段内首末帧的时间差，段内时间缺失或倒退会标为不可用。缩放后保留上次检查范围，点「检查」可重算。可复制单段，或按底部格式导出所有符合条件的越界段。

**给越界段排序**。点「越界段列表」，按方向、时间是否有效筛选，点表头或用排序框查看超限幅度最大、跨度最长或连续帧数最多的段。超限幅度取极值到对应界限的距离。按跨度排序时，时长不可用的段始终在末尾。用 ↑ ↓、`PageUp` / `PageDown`、`Home` / `End` 选择，双击或按 `Enter` 回到图中查看极值，也可直接定位极值行或 BLF 帧。复制当前页或按列表顺序导出全部匹配段，保留原段号并附超限幅度。

**排除短时尖峰和停采间隔**。例如检查 10 ms 周期报文，可填「至少连续」`4` 帧、「最短跨度」`30` ms、「最大间隔」`15` ms。只要相邻组内帧间隔超过 15 ms、缺少时间或时间倒退，就先断段，再保留同时满足帧数和跨度的段。各项可单独留空，等于条件仍保留。填写最短跨度（含 `0`）会排除时长不可用的段。结果显示排除数量，复制和导出会附上所设条件。

「导出区间」逐帧保存当前横轴范围内的读数，选择 CSV 或 TSV。图上挤在同一像素的帧都会写入。缺值行的「值」留空，「状态」说明原因。DBC 信号另附定义序号、原始值、浮点原始位和枚举。设置参考帧后，即使参考点在区间外，也会写出相对它的时间差和读数差。停止导出不覆盖已有文件。

**从源码运行**：需要 Rust 1.89+ 与 Node.js 20+（开发环境实测 Node 24 / npm 11）。

```bash
git clone https://github.com/HackerSnail/LogLume.git
cd LogLume
cd app/frontend && npm ci && cd ../..

# frontend 与 src-tauri 是同级目录，要从仓库根调 tauri；
# 直接在 app/frontend 里执行 tauri dev 会找不到 tauri.conf.json
ROOT="$PWD"
./app/frontend/node_modules/.bin/tauri dev \
  --config "{\"build\":{\"beforeDevCommand\":\"npm --prefix $ROOT/app/frontend run dev\"}}"
```

开发服务器在 `http://localhost:1520`，首次编译 Rust 依赖要几分钟。只看界面、不需要 Tauri IPC 时，可以在 `app/frontend` 下执行 `npm run dev` 用浏览器打开，此时文件选择、Git 等原生能力会提示不可用。

**构建与测试**：

```bash
cd app/frontend
npm run build      # tsc --noEmit && vite build
npm test           # vitest run

cd ../..
cargo test --workspace
```

桌面安装包用 Tauri CLI 的 `tauri build` 从仓库根目录执行。

### 从截图提取数据

用 `Ctrl+Shift+P` 搜索“图片转文字”，选择 PNG、JPEG、BMP、WebP 或 TIFF。默认先用系统引擎。已安装签名离线组件时，可以在预览中切换到 PP-ONNX 重新识别。图片留在本机。

例如从 CAN 报文截图取信号名与数据，先点“清空列”，再勾选对应的两列。如果顶部是窗口标题和表头，将起始行设为 3。点击“下一处疑点”核对原图，红色代表格式异常，黄色代表较低置信度。可以直接改值或还原此格。选择 TSV 后点击“复制”可粘贴到电子表格，`Ctrl+Enter` 会把结果放入可编辑的新文档，`Ctrl+S` 再指定文件名。识别无法保证准确，尤其要核对 `O/0`、`I/1` 与十六进制数据长度。

### 在命令行排查日志

在仓库根目录运行 `cargo build -p lumelog-core -p lumelog-can --bins`，然后在 `target/debug` 下使用两个命令。加 `--help` 查看参数。

```bash
lumelog open --file bench.log --tail 20
lumelog search --file bench.log --pattern "传感器异常" --max 10
lumelog search --file ecu.log --encoding utf16le --regex --pattern "故障码=[0-9]+" --max 0
lumelog find --dir logs --pattern "DTC-P6104" --include "*.log;*.txt" --exclude "backup;*_bak.*" --word
lumelog filter --file bench.log --include ERROR --include WARN --any --exclude DEBUG --context 3 --out faults.log
lumelog filter --file ecu.log --time-format clock --since 23:59:59.900 --until 00:00:00.100
lumelog watch --file ecu.log --tail 1000 --min-level warn
lumelog watch --file ecu.log --wait --pattern "bus[-_ ]?off|通信超时" --regex --ignore-case --max 1 --timeout-ms 60000 --check
lumelog watch --file ecu.log --once --min-level error --check
lumelog issues --file ecu.log --group fold --top 20 --exclude DEBUG --out issues.csv
lumelog issues --file ecu.log --min-level error --time-format clock --since 23:59:50 --until 00:00:20 --top 0
lumelog fields --file events.jsonl --input jsonl --head 5
lumelog fields --file events.jsonl --input jsonl --errors-only --out rejected.jsonl
lumelog fields --file events.jsonl --field level --field ecu.rpm --field msg --out events.tsv
lumelog fields --file bench.log --input logfmt --include WARN --strict --out warnings.jsonl
lumelog fields --file bench.log --input regex --pattern "ECU(?<id>[0-9]+) +RPM:(?<rpm>[0-9.]+)" --head 3 --out rpm.tsv
lumelog diff --file before.log --against after.log --head 10 --out changes.diff
lumelog diff --file a.log --against b.log --left-range 21:200 --right-range 35:214 --ignore-space --check
lumelog table --file sensors.csv --head 5
lumelog table --file sensors.csv --where "2:equals:CAN1" --where "4:ge:90" --sort 4 --desc --columns 1,4,5 --line-numbers --out hot.tsv
lumelog-can decode --log bus.log --format candump --out csv --limit 100 > sample.csv
lumelog-can decode --log bench.blf --format blf --dbc bench.dbc --out jsonl > frames.jsonl
lumelog-can decode --log - --format candump --limit 0 < bus.log
lumelog-can timing --log custom.log --format regex --regex "^(?<ts_us>[0-9]+) (?<channel>can[0-9]+) (?<extended>STD|EXT) (?<kind>[a-zA-Z]+) (?<id>[0-9A-Fa-f]+)#(?<data>.*)$" --min-us 10000 --max-us 10000 --check
lumelog-can dbc --file engine.dbc --check
lumelog-can dbc --file engine.dbc --check --limit 200 --out csv > dbc-issues.csv
lumelog-can timing --log bus.log --format candump --id 0x123 --channel 0 --min-us 9000 --max-us 11000 --events 10 --check
lumelog-can timing --log bench.blf --format blf --out csv > periods.csv
lumelog-can timing --log bus.asc --format asc --max-us 11000 --events all --out csv > gaps.csv
lumelog-can limits --log bus.log --format candump --dbc engine.dbc --events 10 --check
lumelog-can limits --log bench.blf --format blf --dbc engine.dbc --min-frames 4 --min-span-us 30000 --max-gap-us 15000 --events all --out csv > runs.csv
lumelog-can limits --log bus.asc --format asc --dbc engine.dbc --id 0x123 --id-format standard --signal EngineSpeed --upper 6000 --first 20 --last 90000
```

`diff` 按行比较两份文本，`--encoding` 和 `--against-encoding` 可分别指定编码。两侧范围从 1 开始，含结束行，`20:` 表示从第 20 行到末尾，`20` 只取一行。默认输出 JSON 统计，`--head N` 在统计前列出前 N 处的起始行和行数。行数为 0 时，行号指插入位置。`--check` 在存在差异时以 3 退出。

CRLF 和 LF 视为相同，末行有没有换行仍会比较。`--ignore-case` 按小写比较，`--ignore-space` 忽略首尾空白并合并连续空白。`ignored` 是按规则视为相同的行数，已包含在 `unchanged` 内。`--out` 导出 UTF-8 / LF 统一差异，默认上下文 3 行，可用 `--context N` 调整。差异文件只包含选定范围和规则下的改动，旧编码及 CRLF 原件需先转换再应用。每侧限 100 万行、64 MiB 解码文本。`coarse` 为真表示部分差异过于密集，已整段列出，可缩小范围再比。

`search` 按文档编码分块匹配，支持 UTF-16 大小端和 GBK 等编码的中文正则。输出行号和行内原文件字节偏移从 0 开始，长度按源文件字节计算。`--max 0` 只计数，`--pattern=-ERR` 可查以短横线开头的内容。跨窗口正则保留 64 KiB 解码文本，超过这个跨度的跨块匹配可能遗漏。

`find` 递归搜索目录中的磁盘文件，各文件独立识别编码，也可用 `--encoding` 指定。`--include` 和 `--exclude` 是文件名或相对路径通配符，忽略大小写，可重复或以分号分隔。`*`、`?` 不跨目录，`**/` 匹配零层或多层目录。`--no-recursive` 只查当前层，`--hidden-dirs` 包含点目录。始终略过 `.git`、`target`、`node_modules` 和目录内的链接。`--max-mib N` 可限制单个文件的大小。

每行只报告首次命中，JSONL 提供相对路径、绝对路径、从 1 开始的行和列、上下文与编码。列和长度按 UTF-16 单元计，`mark` 为预览中从 0 开始、右端不含的高亮范围。默认最多 10,000 行，`truncated` 为真时扫描提前结束。`--max 0` 仅统计全部命中行。最后一条汇总跳过的二进制文件、超限文件和解码异常。读取失败或正则遇到超过 200 MiB 的行时继续搜索其他记录，打印诊断并以状态码 1 退出。字面查找可分块搜索超长行。

`watch` 持续输出 JSONL，默认从新写完的行中查找错误及以上级别。可用 `--pattern` 指定文字，配合 `--regex`、`--word`、`--ignore-case`。用 `--tail N` 从最后 N 条记录开始，`--from-line N` 指定起始行，`--all` 从第一行开始。`--wait` 等待后的首次读取也遵循这些范围。`--once` 只检查一次并包含无换行的末条。支持文件出现后再开始、截断和同路径轮转。脚本可用 `--max`、`--idle-ms`、`--timeout-ms` 结束监控，`--check` 在发现命中时返回 3。详见[命令行日志监控](docs/log-watch.md)。

`issues` 在本地按关键词查找可能的告警、错误和致命故障，每行最多计一次。JSONL 默认列出最常见的 50 组和一条总计，附首末行、原文样例与时间。`--group message` 忽略常见行首时间戳和首尾空白，`exact` 按原行内容分组，`fold` 额外合并序号、线程、请求和耗时等字段的变化。`--min-level error` 只看错误及以上，`--top 0` 只计数。可复用 `filter` 的包含、排除、时间与行号条件，`--out` 将列出的组写入 CSV。关键词可能误报或漏报，请结合原文核对。单条记录限 200 MiB，超过 16 KiB 的记录或超出 20,000 组、16 MiB 分组键预算的新组会计入 `ungrouped`，总计仍包含这些命中。

`fields` 可逐行识别 JSON 对象、logfmt 键值对和行首带时间或级别的文本，也可用 `--input` 固定格式。默认只列字段和统计，`--head` 加印样例，`--out` 导出全部解析结果并保留原始行号。重复 `--field` 可指定字段和顺序。嵌套 JSON 用点号分层，键名中的点写作 `\.`，反斜杠写作 `\\`。数组保留为单个值，长编号及小数按原文转成字符串。logfmt 支持双引号、JSON 转义及 `@prefix` 前缀。可复用行查询的筛选和时间范围。

自定义格式可用 `--pattern`，可省略 `--input regex`。例如 `ECU07 RPM:0012.50` 按上例拆成 `id=07`、`rpm=0012.50`。按 Rust 正则语法写命名捕获组 `(?<字段名>...)`，不支持前后断言或反向引用。匹配原行时保留首尾空白，每行取第一次匹配，可用 `^` 和 `$` 约束整行。未匹配或首次匹配为空按异常行计，可选组未参与时该列留空。`--ignore-case` 同时作用于拆列和原文筛选。表达式限一行、8192 字节、256 个捕获组，单行捕获值合计不超过 16 MiB。

用 `--errors-only` 单独查看或导出未识别记录。`--head` 此时预览异常行，`--out` 写出原行号、原因 `reason` 和解码后的原文 `text`。解码错误的字节以替换字符显示，空白行跳过。`--field reason` 可仅输出原因。与 `--strict` 互斥。汇总中的 `parsed` 和 `malformed` 始终分别统计解析成功和失败行，`rows` 为当前模式选中的行数。空结果不会替换目标文件。

CSV 和 TSV 自动发现全文字段，使用正则、显式选列或导出 JSONL 时只需扫描一遍。CSV 和 TSV 用 UTF-8 BOM，并保护可能被当作公式的文本。JSONL 每行包含 `line` 和 `fields`，缺失的键省略。空行另计，格式和编码异常默认跳过并报告首行，`--strict` 遇错立即停止。单行限 16 MiB、256 个字段，单个字段名或路径限 256 字节。总字段超过 256 个时可选列或导出 JSONL。

`filter` 按行查找。`--include`、`--include-regex` 可以重复，默认要求全部命中，`--any` 改为任一命中。`--exclude`、`--exclude-regex`、从 1 开始的 `--from-line` / `--to-line` 和时间范围也会约束上下文。`--context N` 取前后各 N 行，也可以分别给 `--before` 和 `--after`。重叠只取一次。

`--time-format` 支持 `iso`、`clock`（时分秒，允许跨午夜）、`epoch_s`、`epoch_ms`。默认取第一个对应格式的时间，可用 `--time-pattern "time=(?<ts>[0-9]+)"` 指定来源。`--since` 和 `--until` 包含两端。`--keep-untimed` 同时保留没有可解析时间的行。

默认只输出 JSON 计数，`matched` 是直接命中行数，`selected` 包括上下文。加 `--out` 后按原始字节和换行导出，非空结果保留文件 BOM。替换已有目标另加 `--overwrite`，禁止覆盖源文件和硬链接。字面条件支持分块扫描超长行，正则和时间条件要求单条记录不超过 200 MiB。

`table` 自动识别逗号、Tab、分号、竖线和 `sep=` 指示行，也可用 `--delimiter` 指定单个字符。可先 `--skip N` 跳过说明行，默认首条记录是表头，无表头时加 `--no-header`。报告包含数据记录数、列数、跨行记录、列数异常和解码异常。`--head N` 在统计前显示前 N 条命中，附从 1 开始的原始行号。

`--where "列号:操作:值"` 可重复，所有条件须同时满足。列号从 1 开始，`*` 表示任意列。支持 `contains`、`excludes`、`equals`、`regex`、`not-regex`、`empty`、`nonempty`，以及数值比较 `lt/le/gt/ge/eq`。空值判断省略末尾的值。自动排序保留长整数精度，同值按原始行号排列，空值置后。用 `--text-sort` 按文本排序。`--columns 3,1` 可选列并重排，`--out` 导出所有匹配记录，按扩展名选择 CSV 或 TSV，可用 `--format` 指定。输出为 UTF-8 和 CRLF，`--no-bom` 去掉 BOM。已有文件需另加 `--overwrite`。单条记录限 16 MiB、4,096 列，排序键预算为 256 MiB。

`--tail` 按文件编码读取最后几行，保留实际空行。CAN 命令逐行读取 UTF-8 文件或标准输入，默认预览 20 帧。指定 `--out jsonl` 或 `--out csv` 后默认输出全部帧，也可以用 `--limit` 限制输出。设为 0 时只做统计，CSV 仍保留表头。统计始终覆盖整份输入，写在 JSONL 最后一行或 CSV 的标准错误流中。

上面的 `custom.log` 示例适用于 `10000 can0 STD classic 123#AA55`。在报文面板选择「正则」，粘贴 `--regex` 后引号内的内容，即可解析、导出或检查周期。「识别选中」也可读取编辑器当前行或只读日志的单个选中行。单行快查最多 65,536 个 UTF-16 单元，只读行还须能在一个 64 KiB 原始字节页内读取。

每行取第一次匹配。`id` 和 `data` 必填，均按十六进制读，ID 可带 `0x`。时间组最多一个，分别为 `ts`（秒）、`ts_ms`、`ts_us` 和 `ts_ns`，内部统一为双精度秒。缺失或无效的时间保留该帧并打断组内间隔。`channel` 接受 0–255、`canN` 或 `vcanN`，默认 0。`extended` 可填 `STD/EXT` 或 `0/1`，省略时按 ID 是否大于 `0x7FF` 判断。

`kind` 可取 `classic`、`fd`、`remote`（也可用 `rtr`）或 `error`。`fd`、`brs`、`esi` 可用 `0/1` 或 `false/true`。未指定类型时，超过 8 字节或置位 BRS、ESI 会推断为 FD。远程请求和错误帧应捕获空数据，只有远程请求读取 `dlc`（0–8）。标记冲突和无效载荷计入跳过。原有规则若将这些命名组用于无关字段，请改名。

`lumelog-can dbc --file engine.dbc --check` 检查支持的 DBC 子集。输入采用 UTF-8，`--file -` 可从标准输入读取。检查重复 ID 或同一分支内重名、载荷长度与位重叠、复用选择器、不可达分支和枚举、声明上下限与零比例。互斥的不同分支可以共用位和名称。位冲突为每个信号列出一个冲突位和另一条声明的行号。对枚举列出不可达代码总数和第一个示例。检查不改变解码结果。

默认输出 JSONL，末行汇总。`--out csv` 把汇总写到标准错误。行号和报文内的信号序号从 1 开始。`--limit N` 只限制明细行数，设为 0 可只看总数。检查无问题返回 0，读取或写入失败返回 1，参数错误返回 2，发现导入或结构问题、没有有效报文返回 3。未加 `--check` 时仍输出原有统计。

`lumelog-can limits` 单遍检查整份 DBC 中声明下限小于上限的信号。日志可用 candump、ASC、正则或 BLF。DBC 文件使用 UTF-8，默认遇到语法错误停止，`--lenient` 跳过有问题的声明并报告数量。按通道、ID、格式、普通 CAN / CAN FD 与信号定义分组，最多 10 万组。可用 `--first`、`--last` 限制原始行号或 BLF 帧号，`--signal` 精确匹配信号名，`--signal-index` 按单个 `--id` 中从 1 开始的定义序号选择。`--lower` / `--upper` 要求唯一信号，覆盖两端，未填的一侧不限。

读数等于界限时正常。缺值、方向变化和可选的 `--max-gap-us` 会断段。`--min-frames`、`--min-span-us` 同时生效，最短跨度即使填 0 也需要有效时间。`--events N|all` 按结段顺序输出，含起点、极值、终点、精确原始值、超限幅度和跨度，末段在文件结束时结算。默认 JSONL 附汇总和总计，CSV 默认只输出汇总，带 `--events` 时只写明细。`--check` 在存在保留段、短帧、无效复用选择器、非有限读数或没有任何有效读数时返回 3。未激活的分支单独统计。预览条数不影响检查。

`lumelog-can timing` 按通道、ID、标准 / 扩展和帧类型单遍统计。可用 `--id`（十进制或 `0x`）、`--channel`、`--id-format standard|extended` 和 `--kind classic|fd|remote|error` 限定范围。时间戳先四舍五入到微秒。只计算同组相邻且时间不倒退的有效间隔，列出最小、最大间隔的前后行号。没有时间戳会打断相邻关系。

`--min-us` 和 `--max-us` 含边界。缺时间戳、时间倒退和越界均计为异常。`--events N` 预览前 N 条异常，`--events all` 输出全部，均扫描完整输入。默认 JSONL 在明细后输出分组与总计。`--out csv` 默认只输出分组，带 `--events` 时只输出异常明细，总计写到标准错误。批处理加 `--check`，存在异常或所选范围没有任何有效间隔时退出码为 3。零间隔和 DLC 变化单独统计，零间隔仅在下限大于 0 时算过短。

桌面报文面板的“更多筛选”可按物理值、原始整数（如 `0xFFFFFFFFFFFFFFFF`）、枚举文本或信号有无筛选。也可展开帧后右键信号，直接查看同组中原始值或枚举相同的帧。

「更多筛选 → 枚举代码」只比较已在 `VAL_` 定义的整数，便于区分文字相同的不同状态。浮点信号按缩放前的数值匹配，正负零都对应代码 0。「原始值」仍可精确比较 IEEE 位。「未定义枚举」查找有枚举表却没有对应标签的读数，留空信号名可查全部。短帧未解码、没有枚举表、已定义空文本的信号都不计入。桌面 JSONL 用 `enumMissing: true` 标记未定义，已命中的浮点信号用 `enumCode` 给出完整十进制代码。命令行对应 `enum_missing` 和 `enum_code`。

浮点 DBC 可在信号定义后写 `SIG_VALTYPE_ 291 Voltage : 1;`。`1` 表示 32 位单精度，`2` 表示 64 位双精度，`0` 表示整数。解码时先按字节序还原原始浮点数，再应用比例和偏移。报文详情可复制十六进制原始位。选择「更多筛选 → 物理值无效」可查找 `NaN`、无穷大和缩放溢出，可不填信号名。缺失或未激活的信号用「缺少信号」查找。

浮点信号的 `raw` 是无符号位编码，原始值筛选也按此比较。JSONL 额外提供类型与缩放前的浮点文本，桌面为 `floatType`、`rawFloat`，命令行为 `float_type`、`raw_float`。确定载荷中 NaN 的具体位模式时查看 `raw` 或其精确字符串。非有限物理值在 JSONL 中为 `null`，CSV 留空。

桌面 CAN 宽表 CSV 按 DBC 声明顺序输出物理值。`消息名.信号名` 重复时依次追加 `#2`、`#3`，未激活的复用信号和短帧中缺少的字段留空。细小的有效读数会保留六位小数以后的数字。需要原始位、帧标记或枚举时请选择 JSONL。

CAN JSONL 的 `raw` 保留完整 64 位整数。若用 JavaScript 读取，超出安全整数范围时请取命令行的 `raw_exact` 或桌面导出的 `rawExact`。命令行另给出命中的 `enum_text`。物理值按双精度计算，溢出时 JSON 为 `null`，桌面 CSV 对应单元格留空。

### 快捷键

macOS 上 `Ctrl` 对应 `⌘`（`app/frontend/src/keymap.ts` 里 Ctrl 同时匹配 Cmd）。下表列出默认快捷键。打开 BLF、MF4、查看文档、CAN 趋势图、导出报文 CSV / JSONL、分隔符表格和离线错误汇总等动作可在「快捷键设置」中分配按键，也可从命令面板运行。

在「快捷键设置」里，用空格分隔多个关键词搜索动作、宏、按键或配置名。点「按键查找」再按组合键可查哪个动作或宏在用这个键。可只看已绑定、未绑定、与默认不同或宏。点「录制」修改一项，按 Esc 依次退出录制、清空筛选、关闭设置。恢复全部动作默认键需要确认，会包含筛选隐藏的动作，保留宏的按键。

| 键位 | 作用 |
| --- | --- |
| `Ctrl+N` | 新建未命名文档，也可点标签栏的 `+` 或双击空白处 |
| `Ctrl+O` | 打开一个或多个文件，重复打开会回到已有标签 |
| `Ctrl+P` | 快速打开，在已打开的标签、固定项和最近文件中按名称或路径查找 |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | 按标签顺序循环切换 |
| `Ctrl+Shift+T` | 重新打开刚关闭的磁盘文件，恢复原标签位置与行列 |
| `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` | 向左或向右移动当前标签，也可以拖动排序 |
| `Ctrl+S` | 保存，未命名文档首次保存时选择路径 |
| `Ctrl+Alt+S` | 按标签顺序保存全部修改，遇到取消或错误时停止 |
| `Ctrl+W` | 关闭当前标签，有修改时可选择保存、不保存或取消 |
| `Ctrl+Shift+S` | 另存为并切换到新路径，保留所选编码和书签 |
| `Ctrl+F` / `F3` / `Shift+F3` | 查找 / 下一处 / 上一处。行查询也可按命中行跳转 |
| `Ctrl+Alt+←` / `Ctrl+Alt+→` | 后退 / 前进，可跨标签返回查找选区和原始日志行 |
| `Ctrl+Shift+Backspace` | 回到上次编辑位置 |
| `Ctrl+H` | 预览全文、多选区或多个文档的替换。各文档可单独撤销，单篇可生成副本 |
| `Ctrl+Shift+F` | 行过滤 / 高亮命中… |
| `Ctrl+Shift+H` | 在文件中查找… |
| `F4` / `Shift+F4` | 下一处 / 上一处文件查找结果 |
| `Ctrl+F2` / `F2` / `Shift+F2` | 切换书签 / 下一个 / 上一个 |
| `Ctrl+Shift+F2` | 查看书签、批量标记查询命中、提取或导出 |
| `Ctrl+G` | 跳到原行号、`+20` / `-5`、`50%` 或 `末行`，也可用 `行:列` 精确定位 |
| `Ctrl+Shift+O` | 搜索当前文档的函数、类型、标题和配置章节。输入 `#42` 查找第 42 行的符号，`Esc` 停止并关闭 |
| `Ctrl+Shift+P` | 按命令、快捷键或最近文件路径搜索。`Page Up/Down` 翻页，`Ctrl+Home/End` 跳首尾 |

### 技术栈

| 层 | 技术 |
| --- | --- |
| 文档 / 解析内核 | Rust（workspace，edition 2021，MSRV 1.89） |
| 桌面外壳 | Tauri v2（`tauri-plugin-dialog` / `single-instance`） |
| 前端 | Vite 6 + TypeScript 5 + CodeMirror 6 |
| 测试 | Vitest 2 + `cargo test` |

### 目录结构

```
Cargo.toml                 # workspace: lumelog-core / lumelog-can / lumelog-app
crates/lumelog-core/       # 纯 Rust 文档引擎：分块解码、行索引、过滤、导出
crates/lumelog-can/        # DBC / CAN 报文解析与 golden 对拍数据
app/src-tauri/             # Tauri IPC 命令、Git / MF4 / 脚本 / 插件、macOS 原生菜单
  tauri.conf.json          # 主窗口与打包配置
  tauri.macos.conf.json    # macOS 覆盖：原生装饰 + Overlay 标题栏
app/frontend/              # Vite + TypeScript 界面（src/main.ts 为入口）
docs/                      # 功能清单、规格、计划、评审与测试清单
CHANGELOG.md               # 每次提交的改动与验证记录
```

### 配置

用户配置位于应用配置目录的 `config.toml`，包含 `[keymap]` 快捷键覆盖、`recovery_enabled` 崩溃恢复开关，以及可选的 `[ai]` 段（启用状态、接口地址、模型、Key）。不要把含 Key 的配置文件提交到仓库。

### 贡献指南

1. 提交前在根目录 `CHANGELOG.md` 最上方追加条目，按时间倒序排列，写清改了哪些文件、为什么、验证命令与结果。这是 [docs/agent.md](docs/agent.md) 里的项目约定。
2. 保证 `npx tsc --noEmit`、`npm test`、`cargo test --workspace` 通过；涉及界面交互时补人工冒烟记录。

Issue 和 PR 都欢迎，功能建议也可以直接提。

### 许可证

[Apache License 2.0](LICENSE)。

---

## English

### Overview

VS Code does everything, but it starts slow and uses a lot of memory; opening a GB-scale log can push it over the edge. Notepad++ runs only on Windows, and large files, GBK logs and CAN messages all need plugins. Sublime Text is closed source and has no DBC / MF4 decoding. Notepad-- is another lightweight alternative, but large-file performance and industrial coverage still lag. LogLume (Chinese name: 澄章) works on both sides: a tool for bench, HIL and embedded-debugging logs, with chunked decoding, GBK / GB2312 and other legacy encodings, DBC signal decoding and MF4 measurement data; and an everyday text editor with encoding switching, regex find & replace, macros, syntax highlighting and a Git panel.

**Who it's for**: engineers in embedded systems, commercial-vehicle powertrain control and HIL automation who open multi-GB continuous logs, read device output in GBK / GB2312 and inspect CAN signals decoded from DBC files; and developers who edit code and config files with the same encoding, regex, macro, highlighting and Git tools. If you want a plugin ecosystem or full IDE features, VS Code is a better fit.

The full feature list is in [docs/features.md](docs/features.md), design notes in [docs/specs](docs/specs), the test checklist in [docs/test-checklist.md](docs/test-checklist.md), and project conventions in [docs/agent.md](docs/agent.md).

### Highlights

* **Live log monitoring** opens one or more files in a read-only tail view, including small and empty logs. Choose “打开并监控日志…” from the industrial tools menu, or right-click an existing tab to start monitoring. Scroll up to pause. Click the new line count to jump to the first change, including an unfinished final line. Press End or click “回到底部” to resume. Monitoring checks for growth even while a writer keeps the file open and retries automatically during rotation or temporary access failures. Ending monitoring reopens files up to 200 MiB in the editor.
* **Live log alerts** track keywords, regular expressions or severity levels independently per tab. Start with new lines, the last 1,000 records or the whole file. Click a match to pause scrolling and jump to the source, or copy and export the latest 200 matches as TSV. Choose “预设…” to save frequently used conditions locally or try the timeout, CAN bus-off and reset examples. Enable “随会话恢复” on a monitored tab to restart its preset when the tab is restored.
* **Extract alert records** with “提取命中…” in the alerts panel. Check recent hits, include surrounding lines, copy with original line numbers, open a draft, export with original encoding or bookmark the matching rows. The selection stays fixed while the log grows.
* **Monitor overview** (“日志监控总览…”) shows alerts, paused updates and read errors across files. Search by path, rule or latest hit and jump to the original line. Pause or resume selected logs or start a shared alert preset on them. Freeze the view while monitoring continues, copy the filtered summary or export previews from multiple logs.
* **Huge logs** can exceed 4 GiB. Files above 200 MiB open read-only with a compact background index and a virtualized view. Unusually long records are marked when the viewer shows only a prefix. The scrollbar and `End` reach the final row even beyond browser layout limits.
* **Find and edit text.** In an editable tab, press `Ctrl+F`, paste multiline text or limit the search to your selections. Use `Enter` or `F3` to move forward, hold `Shift` to go back, or enter a match number. Select up to 5,000 matches for simultaneous edits. Expand the arrow to replace one match or carry the search and scope into review with `Ctrl+H`. Press `Enter` to start searching large documents. You can stop the search at any time.
* **Search across tabs.** Press `Ctrl+Shift+H` and choose all open documents, unsaved tabs or monitored logs. Search includes draft text and unsaved edits, and uses the encoding selected in each tab. `F4` and `Shift+F4` move between valid results even when several tabs have the same file name.
* **Change only the matching lines.** Search open or unsaved tabs and narrow the results by path or preview text. Choose Replace in result lines. You can enter a different search term. The review finds all matches on each listed, editable line and skips stale results.
* **Bookmark matching lines.** In tab search results, open Result line bookmarks to review existing and missing marks by document. Add missing bookmarks or remove them only from the filtered lines. Monitored logs are supported.
* **Extract full lines.** In tab search results, select Extract original text, choose documents and set context lines. Include line numbers or document headings, then copy, create a draft or save UTF-8 text. Copy and draft creation are limited to 16 MiB combined. Use Save text for larger results. Monitored logs use the original search boundary, excluding later appends.
* **Browse and extract matches.** In the editor find bar, press `Alt+Enter` for the results list. Navigate with the arrow keys, check rows with Space and extend with Shift. Copy, create a draft or export the exact matches, their source lines once each, or TSV with line and column numbers. Toolbar actions use checked hits or all hits when none are checked. You can also bookmark the matching lines.
* **Extract regex groups.** Search for `ECU(?<id>\d+) RPM:(\d+)` in regex mode, choose 捕获组模板 and enter `$<id>\t$2` to extract the ID and speed. Press `Enter` to preview up to three values. Check 去重 to keep the first occurrence of each exact value. The source remains unchanged.
* **Find in a read-only log.** Press `Ctrl+F`, enter a pattern and press `Enter`. Toggle case sensitivity, whole words or line-based regular expressions. Use `Enter` or `F3` to move between occurrences, and hold `Shift` to go back. Browse nearby hits while counting continues or type a match number once the count is ready. In a filtered view, Find starts with visible rows only. Press `Esc` to return to the log.
* **Return to a previous location.** Use `Ctrl+Alt+←` to go back and `Ctrl+Alt+→` to go forward across tabs. `Ctrl+Shift+Backspace` returns to the last edit. Right-click and choose 位置导航 → 跳转历史 to find a stop by file name, line or column. This window's history includes editable tabs and read-only logs.
* **Bookmark important lines.** Click the bookmark gutter or press `Ctrl+F2` in the editor or a read-only log. Use `F2` and `Shift+F2` to cycle through visible bookmarks. Up to 2,000 lines per file are stored locally. Bookmarks added during edits are persisted when you save.
* **Collect bookmarked excerpts.** Press `Ctrl+Shift+F2` to filter previews, jump to a line such as `#15`, or bookmark direct query matches. Check rows and add context to copy, extract or export merged ranges. Read-only exports preserve the original bytes. Editor exports include unsaved edits in UTF-8.
* **Check JSON and JSON Lines.** Choose 格式化 on the context menu or search for `JSON` with `Ctrl+Shift+P`. Formatting and minification preserve number spelling, duplicate keys, key order and string escapes. Check an entire document or multiple selections. For JSON Lines, process each nonblank line independently. Navigate errors or copy their locations. A failed check leaves all records unchanged.
* **Format or check XML.** Search for `XML` in the command palette. Format the whole document or multiple selections. Declarations, attribute spelling, comments, CDATA, mixed text and `xml:space` are preserved. Navigate errors without changing the document. External entities are never loaded.
* **Format SQL.** Search for `SQL` in the command palette to format a document or selected statements. Line comments stay on their own lines. Quoted text and named parameters keep their spelling. Incomplete quotes, block comments or parentheses are flagged. This is a lexical formatter and never runs SQL.
* **Review replacements.** Use `Ctrl+H`, enter a search and replacement, then press `Ctrl+Enter` to preview. Multi-range selections, multiline text and regex groups are supported. Toggle changes with Space. To prefix every line, search for `^` and enable regex, multiline anchors and zero-width matches.
* **Edit several tabs together.** Choose multiple documents in `Ctrl+H`, or run the multi-document replace command. Select editable tabs or limit the review to unsaved work. Check edits by file or by match, then verify full paths and counts. Each tab has its own undo step. The palette can also undo or redo the last batch and shows which tabs will be skipped. Files change on disk only when you save.
* **Inspect and extract records.** Click the long-line badge, double-click a line number or press `Enter` to page through a record. `Ctrl+F` searches the current page. Check 「整行」 and press `Enter` to search across all pages. Use `Shift+Enter` for the previous match and `Ctrl+G` for a specific column. Move with the arrow keys, `Page Up/Down` or `Home/End`. Hold `Shift` while moving or clicking to extend the selection. `Esc` clears it and `Ctrl+A` selects the current view. Copy with `Ctrl+C` or include source line numbers with `Ctrl+Shift+C`. Right-click to create a draft or stream complete records in the original encoding. Hidden rows stay excluded.
* **Protect external edits.** Change notifications are grouped per file. When the app detects a change, it refreshes clean documents. With unsaved edits, choose “对比磁盘…” in the notification or save prompt to review the current file and merge selected changes into the editor. Before saving an editable file, the app checks the entire original byte stream for changes, including edits that preserve size and modification time. Save a copy, reload, or confirm an overwrite. If the destination changes again during confirmation, the app stops the save and keeps your edits.
* **Industrial encodings**: auto-detect and switch between UTF-8 / UTF-16, GBK / GB18030 / Big5 / Shift-JIS, EUC-JP / KR and KOI8-R / U. Encoding and line endings survive save and export, so logs from devices and ECUs need no pre-conversion.
* **Analyze the current buffer.** Paste frames into a new document to decode or export them. CAN text sources, line scripts and parser plugins use your unsaved text at launch. They can also read a whole log while the display index is still being built.
* **Compare files.** Use `Ctrl+Alt+D`, the tab menu or the command palette. Pick two tabs, open another file, or compare specific line ranges. A modified file shows the current disk contents on the left using the tab’s selected encoding. Show only changes, ignore case or spacing, navigate with `F3` / `Shift+F3`, double-click to return to the source, and copy or export a unified diff. Press Space to select change blocks and choose an editable side to update. A merge is one undo step and leaves the files on disk untouched.
* **Turn logs into a table.** Open “日志和插件解析为表格” under 工控工具 to recognise JSON Lines, logfmt and timestamped logs. Choose nested fields and a source range, or inspect unrecognised rows. Drafts and large read-only logs are supported. Each page holds up to 200,000 rows and 64 MiB of cell text. Copy and 导出本批 follow the filters, order and checked rows of the current page.
* **Export full log fields.** Choose 全量导出 with any of the five built-in log formats to stream complete values and source line numbers across pages. Select a range, columns and CSV, TSV or JSONL output. Skip malformed lines with a report, stop at the first error or save rejected lines separately. The CLI equivalent is `lumelog fields`.
* **Try a CAN regex.** Search for CAN 正则试跑与规则 with `Ctrl+Shift+P`. Choose an example or enter a pattern. Preview up to 12 lines from the start, the current line or a pasted sample. Inspect the channel, time, ID, frame kind, data and reasons for skipped rows. Apply a source to this tab or start decoding the full file. From the timing dialog, applying a rule only fills its regex field. Only explicitly saved rules persist locally. Samples are discarded.
* **Parse a custom log layout.** Search for 自定义正则解析为表格 with `Ctrl+Shift+P`. Try named groups such as `ECU(?<id>[0-9]+)\s+RPM:(?<rpm>[0-9.]+)` on up to 12 lines from the start or cursor, a built-in example or your own sample. Choose columns and a range to process the document. Saving a rule stores only the name, regex and case setting locally. Samples are discarded.
* **Work with plugin results.** Filter parsed rows by field, numeric value, missing data or regex. Click a heading to sort or Shift-click for text order. Copy checked rows as TSV, extract them to a draft, or stream them to CSV, TSV or JSONL in the displayed order. Click a row to revisit the source log.
* **Script manager.** Open “脚本…” in the command palette to edit a scratch script, filter the library or start from a template for warnings, whitespace, consecutive duplicates, source numbers or JSONL messages. Use `Ctrl+S` to save, `Ctrl+Shift+S` to create a UTF-8 copy and `Ctrl+Enter` to run and export. Name collisions and external edits are checked before replacing a script.
  Press `Ctrl+Shift+Enter` to compare a sample from the start or the selected lines against the script output. Follow a source line or copy the preview into a new draft.
* **CAN and measurement data**: DBC import and signal decoding; candump / ASC / regex / CAN FD / BLF message sources; MF4 (MDF4) tables and waveform views; message filtering and CSV / JSONL export.
* **Offline OCR** uses the Windows OCR engine or Apple Vision on macOS 10.15 and later. Auto mode tries the local PP-ONNX component if system recognition fails or finds no text. Review recognized cells alongside the source image, flag suspicious numeric values, and extract selected rows and columns as TSV, CSV or text.
* **Search and export**: line filtering and highlighting, time-range filtering, directory-level Find in Files, replace preview, filtered-snippet export, and CSV / TSV delimited table views.
* **Editing**: CodeMirror 6 highlighting for dozens of languages, regex find & replace, line operations and formatters, bookmarks, macro recording with custom shortcuts, and a command palette (`Ctrl+Shift+P`).
  Use the line operations menu or command palette to sort, deduplicate or reverse lines. A single caret targets the whole document. Multiple carets or selections target only the touched lines, with each contiguous block processed separately. Bookmarks follow their rows, the final line break stays in place and one undo restores all blocks.
* **Git and extensions**: Git status / commit / branch / remote / conflict panels, QuickJS per-line scripts, and WASM parser plugins.
  Filter changed paths by name or status in the Git inspector, 60 per page. For partially staged files, compare staged changes, later edits or the combined diff against HEAD. Select a commit and a file to compare it with the first parent, then return to the same file page. Copy Preview copies the displayed patch text. The preview skips binary content and versions over 4 MiB. It stops at 4,000 lines, 512 KiB or a line over 32 KiB.
  Unstage restores only the selected index entry and keeps the working copy intact. Brackets in file names are literal. On partially staged rows the undo button restores the working copy from the index. If you staged a deletion and recreated the file, this removes the new copy.
  To discard both staged and unstaged changes, use the row’s context menu. This restores HEAD on disk and in the index, removing files absent from HEAD. Check the effect and file size in the confirmation dialog. Reading the file before and after confirmation can take time for large logs. Refresh and review again if the file, branch or index changes.
  Filter by conflict to review unmerged files. Click a path to compare the two sides or compare either one to their common base. The preview, row buttons and context menu let you take ours (index stage 2) or theirs (stage 3). Taking a missing side deletes the file. Check the version, size and effect on manual edits before confirming. During a rebase, use the Git stage numbers to identify the two sides.
  To merge by hand, open the file from its conflict preview. The editor jumps to the first recognized marker. Edit and save, then use Mark resolved to stage the on-disk result. A missing file requires confirmation of deletion. Unsaved edits and common opening or closing markers block resolution. Review the result yourself, including any leftover lines of equals signs.
  **Commit scope** defaults to the index when anything is staged. Otherwise the form offers to stage and commit all changes, including untracked files outside ignore rules. Filters only affect the list. Save the edits you intend to include and review the scope before clicking Commit or pressing Ctrl+Enter.
  Commit drafts stay in memory for the session, separately for each repository and branch, detached commit or set of merge parents. The merge form uses Git’s prepared title when available, identifies the source and commits only the reviewed index. Refreshes, file switches and conflict resolutions retain the draft. A successful commit clears it.
  Before aborting a merge, review the list of files to remove, restore from HEAD or unstage. Filters help locate paths. Confirmation applies to the full list. LumeLog identifies conflicts and staged paths changed by an incoming commit and leaves unrelated paths alone. **Removing or restoring a file discards manual edits on that path, including edits you staged again.** Index-only changes leave the working copy intact.
  Collapse Git or hide the inspector to skip repository scans while switching files. Click the current file’s 「最近提交」 button to find its last change along the first-parent history, then click the summary to inspect the patch. The lookup uses the current path and stops at renames.
* **Viewers and recovery**: xlsx / docx / pdf viewing, crash recovery, external-change monitoring, session restore, `.log` file association and single-instance launch.
* **Optional AI assistant**: off by default. It reaches the network only after you enable it in settings and supply your own endpoint and key. The key is stored in plain text in the local `config.toml` and is never shipped with the repo.
  Selection, error and query actions prepare a sample locally. Review the host, model, system prompt and included history, edit the message or cancel before sending. Ordinary chat still sends on Enter. File excerpts are limited to 200 lines and each new scenario request to 40,000 UTF-16 code units including instructions and notes.
  When changing endpoints, enter the new key or explicitly clear the saved one. Enter the final address without credentials, query parameters or fragments. Redirects are disabled. Changing the endpoint or disabling the assistant isolates earlier chat history from subsequent requests.
* **Interface**: light / dark / Dracula themes (system-following optional), three-column layout, document inspector and Chinese context menus. macOS uses the native menu bar and an overlay title bar; Windows / Linux draw their own title bar.

### Quick Start

**Install**: bundle targets are configured in `app/src-tauri/tauri.conf.json` (nsis / dmg / deb / rpm / appimage).

**Download v0.1.0**: all installers are hosted on [Gitee Releases](https://gitee.com/hackerSnail/log-lume/releases/tag/v0.1.0); click to download, no login required.

| Platform | Package | Download |
| --- | --- | --- |
| Windows 10+ (x64) | NSIS installer | [LogLume_0.1.0_x64-setup.exe](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_x64-setup.exe) |
| macOS · Intel (x64) | DMG | [LogLume_0.1.0_x64.dmg](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_x64.dmg) |
| macOS · Apple Silicon (arm64) | DMG | [LogLume_0.1.0_aarch64.dmg](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_aarch64.dmg) |
| Linux · Debian (amd64) | DEB | [LogLume_0.1.0_amd64.deb](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_amd64.deb) |
| Linux · RPM (x86_64) | RPM | [LogLume-0.1.0-1.x86_64.rpm](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-0.1.0-1.x86_64.rpm) |
| Linux · Universal (amd64) | AppImage | [LogLume_0.1.0_amd64.AppImage](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume_0.1.0_amd64.AppImage) |
| HarmonyOS · arm64 | Stage HAP | [LogLume-Harmony-arm64.hap](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-Harmony-arm64.hap) |
| HarmonyOS · x86_64 | Stage HAP | [LogLume-Harmony-x86_64.hap](https://gitee.com/hackerSnail/log-lume/releases/download/v0.1.0/LogLume-Harmony-x86_64.hap) |

Run the Windows `.exe` installer; on macOS open the `.dmg` and drag to Applications; on Linux use `sudo apt install ./xxx.deb`, `sudo dnf install ./xxx.rpm`, or make the AppImage executable and run it. Windows 10 or later is required by Tauri v2 and the WebView2 runtime. Linux needs WebKit2GTK and the other Tauri v2 prerequisites; macOS needs the Xcode Command Line Tools.

With no document open, use the start page to open a file, start a draft, search a folder, inspect a table or transcribe an image. Press `Ctrl+P` to find open tabs, pinned files and recent paths. Separate terms with spaces and use the arrow keys and Enter to open a result. Right-click or press Shift+F10 to copy the path, reveal the file or remove a history entry. Clearing the 20-entry history keeps your pins (up to 20) and never deletes a file.

At startup, files supplied on the command line or through a file association open first. Otherwise the last active document opens first. Other files return to their original tab positions in the background, so you can switch tabs, type or create a draft while the session loads. Reopening a file or restoring a session remembers the caret or first visible source line, along with manual encoding and syntax choices. Reopen uses the current on-disk content. It excludes drafts and discarded edits. The current window keeps up to 20 closed files until you clear history.

Open a log with `Ctrl+O`, filter and highlight lines with `Ctrl+Shift+F`, jump to a position with `Ctrl+G` or by clicking the line number in the status bar, and search commands with `Ctrl+Shift+P`. Import a DBC file to see decoded signals in the message panel; MF4 files get their own table and waveform views.

**Refresh custom highlighting.** Use `Ctrl+Shift+P` to open 语法插件加载报告 and copy the plugin folder. After adding or editing a JSON manifest, run 重载语法插件 to update all open editors. Auto shows the detected mode. If a manually selected plugin goes missing, the editor uses plain text and remembers the choice for the next reload.

In a read-only log, press `Ctrl+G` and enter `2:85196813` to reach column 85,196,813 on line 2. Columns start at 1 and count UTF-16 units. Targets past column 4,096 open the corresponding page in the record viewer, including jumps from directory search. Whole-record search is literal and case-sensitive. A match crossing a page boundary counts once and highlights the portion on the starting page. The limit is 8,192 UTF-8 bytes per pattern and 131,072 pages with hits.

**To locate a fault code across a folder**, press `Ctrl+Shift+H`, choose the directory, and enter `DTC-P6104`. Include `*.log;*.txt` and exclude `backup;*_bak.*`. Press `Enter` to search. Narrow the results by path or preview text, click a hit to open the source, and use `F4` / `Shift+F4` to step through the list. Reopen the panel to copy the list or create a draft. The list contains paths, locations and previews, which can omit parts of long lines.

Directory searches read files on disk and preserve unsaved edits in open tabs. The default is recursive with per-file encoding detection, no file size limit and a 10,000-line result cap. You can raise the cap to 50,000 or choose count-only mode. Binary files, decode issues and read errors are reported separately. Regex search skips lines larger than 200 MiB. Use literal search for those lines.

**To investigate a fault**, open the line query panel with `Ctrl+Shift+F`. Pick a preset or combine include and exclude conditions. Press `Enter` to run and `F3` / `Shift+F3` to visit direct hits. Combine line and time limits, including clock ranges across midnight. Overlapping context is merged and still respects exclusions and bounds. Read-only files can show just the selected rows. Editable files keep the original text visible. Each tab has its own query. Named presets are saved locally.

Copy or extract up to 16 MiB in 100,000 separate ranges, including context. Use export for larger results. Queries on disk preserve the original bytes and line endings. Drafts, modified buffers and editor text normalized from lone carriage returns use the current text and export UTF-8. Text highlights stop at 50,000 spans. Navigation and export still cover every match.

**Summarize warnings and errors locally** via Industrial Tools or the command palette (「离线错误汇总」). After a line query, choose 「错误汇总」 to scan direct matches only, excluding surrounding context. Group by exact text, ignore the leading timestamp (default), or fold changing fields. Filter by severity, example text or first/last timestamp. Press `Enter` or `Shift+Enter` to jump to the first or last occurrence. Copy the filtered list as TSV, extract a draft or export a CSV in display order. Totals include candidates over the grouping limits. Only displayed groups are exported. Keyword matches can miss issues or flag benign messages.

**Inspect delimited data** from Industrial Tools or the command palette (「分隔符表格」). The table includes unsaved edits. Set the delimiter, header and number of introductory lines to skip. Click a column header to cycle through ascending, descending and source order. Hold `Alt` for text order or drag a column edge to resize it. Filters combine with AND. Leave the column number empty to search across cells.

Move with the arrow keys, extend a selection with `Shift`, or click a source line number to select its row. `Ctrl+A` selects all results and `Ctrl+C` copies the cell value or a TSV selection. Double-click or press `Enter` to jump to the original record. Hatching marks missing fields. Extraction uses complete values even when previews are shortened. Use 「提取 / 导出」 to copy, create a draft or export all results or a selection as UTF-8 CSV or TSV. A column list such as `3,1,5-8` sets the output order. Clipboard and draft extraction are limited to 16 MiB. Clear the table to release the index.

Choose **CAN 周期检查** in the industrial tools menu to scan the open log, unsaved editor text, or a separate BLF directly. For a 10 ms period with a 1 ms tolerance, enter `9` and `11` as the inclusive bounds. Limits accept up to three decimal places in milliseconds. Leave them blank to check only for missing and reversed timestamps. Enter `0x123` or `0x120..0x12F` for the ID. You can restrict the scan to selected lines, a line range or BLF frame numbers.

The report shows microseconds and separates each channel, ID, format and frame kind. It ignores payload, signal, message and time filters to keep adjacent frames together. Select a count to inspect anomalies, then either line number to jump to the source. Return to resume on the same page. BLF shows frame numbers only. Enter a page number or use Page Up and Page Down. Copy takes the current page with a tab-separated header. CSV exports every page in the current order and scope.

**Check signal limits across a DBC.** Choose **CAN 信号越界检查** in Industrial Tools or **越界检查** in the CAN panel. Select a DBC if prompted. Scan the current document, an unsaved draft, a selection, a line range or a BLF directly. Clear conditions to remove prefilled filters. Leave both physical bounds blank to use valid DBC ranges. Equal placeholder bounds are skipped. Custom bounds apply to one definition, with any omitted side unrestricted. Use `0x123` for hexadecimal IDs and one-based positions for signal definitions.

For example, enter `4` consecutive frames, `30` ms minimum span and `15` ms maximum gap. In-range or unavailable readings and changes of direction end a run. With a maximum gap, missing or reversed timestamps also split runs. A minimum span requires valid timing. Expand the statistics for short frames, inactive multiplexed signals, invalid selectors and non-finite readings.

Search for `CAN0 0x123 #2` and press Enter. Select a count to inspect runs, or a signal name to recheck it individually. Filter by direction and timestamp status. Jump to the first, peak or last source line and return to the same page. BLF shows decoded frame numbers. Copy includes the current page and headers. CSV exports all filtered pages in the displayed order, preserving timestamps and spans in microseconds and the exact raw integer at the peak.

For frame-by-frame inspection, open ID statistics (「ID 统计」) after decoding a log. Each channel, ID, ID format and frame type has its own count, mean/min/max interval and clock reversal count. Open any group to inspect frames, return to restore the previous filters, or copy the summary into a spreadsheet. In the frame grid, use ↑/↓ to select a frame, Space to compare bytes with the previous visible frame in its group, and Enter to jump to the source. Channel, frame type and contiguous byte filters such as `DE AD` also apply to CSV and JSONL exports.

**Compare two frames.** In the frame grid, press `P` to pin a data frame as A and `C` on a second frame to compare. Without a pin, `C` uses the previous visible frame in the same group. These commands are also in the context menu. The pin survives filter changes and clears on a file switch or reparse. Review timestamps, byte changes, XOR masks and flipped bits, swap A and B or copy just the differences as TSV. Frames with the same ID, ID format and DBC declaration can open 「信号对照」 with A as the reference and B as an editable offline sample.

**Browse DBC definitions** from Industrial Tools, the command palette (「DBC 浏览器与导入告警」), or the DBC filename in the frame panel. Double-click a message to inspect its signals, or search across messages with terms such as `0x123 rpm`. Filters cover multiplexing, enums, floating-point values and signals that extend beyond the declared payload. The byte layout numbers raw bits from the least significant bit at zero and marks the DBC start bit.

Right-click a decoded frame or an ID summary row to open its DBC message. Right-click a signal in an expanded frame to select its exact declaration, even when multiplexed branches share a name. In the trace, select a physical signal and open the limit check to review its DBC source line and range. Click 「填入 DBC 限值」 to replace just the bounds, then run the check. Verify identical bounds before using them as they may be placeholders.

**Try a payload offline.** Select a DBC message or signal and click 「离线试算」. Opening from a decoded data frame brings in its payload. You can also paste `010AFF`, `01 0A FF` or `0x01,0x0A,0xFF`. Decoding uses the actual 0–64 bytes. Select a signal to highlight its bytes and hover to inspect bit masks. Search by name, unit or `#65`, filter for inactive or truncated fields, and press Enter on a result to inspect the declaration. Copy the payload, an untimed candump data frame or the current page as TSV. For 64-bit integers, check the exact raw value alongside the double-precision physical value. The browser retains each payload in memory until closed. It never writes to the source or transmits on a bus.

Click any byte or 「逐位对照」 to inspect bits 7 through 0. Subscripts identify the selected signal's raw bits. Move with the arrow keys, toggle with Space or set a bit with 0 or 1. Compare against the captured or initial payload, or pin the current bytes with 「设为基准」. Jump between changes, restore one byte or the whole reference, and copy a TSV report with XOR masks and DBC bit positions. Missing and added bytes are listed separately.

Click 「信号对照」 to compare signal readings against the same reference. Each row shows the reference above the current value. Filter by changed raw bits, newly available or missing readings, or changes in the reason a signal is unavailable. Exact comparisons distinguish signed zeros and different NaN payloads. Branches that remain inactive are excluded from changes. Copy all matching pages as TSV with both readings, bit patterns and payloads, up to 16 MiB.

Select a decoded signal and click 「修改信号…」 to enter a physical value, a decimal raw value or a hexadecimal bit pattern. Press Enter to preview the decoded result, changed bytes and effects on overlapping or multiplexed signals. Use 「选枚举」 to search by code or label. Codes the field cannot represent exactly are disabled. The shortcuts below the input preview declared limits, integer extrema, signed floating-point zeros or all-zero and all-one bit patterns. Integer signals use the nearest raw code. Exceeding a declared DBC limit produces a warning. Codes that do not fit the field are rejected. Click 「应用到试算」 to update the sample. Use Ctrl+Z to undo and Ctrl+Y or Ctrl+Shift+Z to redo in the payload box.

Open 「结构检查」 for a read-only check of the imported snapshot. Filter by duplicate IDs and names, layout, multiplexing or values, or search for `0x123 Speed overlap`. The overlap diagram shows **DBC bit numbers** and highlights the bits shared by both signals. Follow either source line, or inspect the full definition and return to the same finding. 「复制检查结果」 copies all matching pages as TSV up to 16 MiB. Check 「导入告警」 separately for skipped declarations.

Filtering from a signal, enum or frame detail uses the signal’s one-based position within the message. For example, when `Speed m0` and `Speed m1` share a name, selecting `m1` excludes frames carrying only `m0`. A missing-signal query includes them. Clear the position to compare across all branches. Any matching reading qualifies the frame, including for CSV and JSONL export. Editing the ID, ID format, message or signal name, or reloading the DBC clears that position.

Import skips IDs with reserved bits 29 or 30 set. Bit 31 still marks an extended frame. Each `VAL_` must identify a single signal by its full DBC ID and name. Split tables merge in declaration order. If labels disagree on one value, that reading stays available without a label. The warnings list shows unresolved or ambiguous references with source lines. The `dbc` command is strict by default. Use `--lenient` for a best-effort summary.

Click a line number to open the source at its imported position. Opening it leaves the BLF view. Click an enum integer to copy it exactly or use 「筛选」 to replace frame filters with that code. Search or copy import warnings across pages. Save fixes to disk before choosing 「重新载入」. A successful replacement clears decoded rows for a fresh run. A failed import or one with no usable messages keeps the previous database. Removing a DBC leaves the file intact.

**Plot CAN data** with `T` or 「趋势图」 in the frame grid or ID summary. You can also right-click a signal or click a payload byte. The chart captures the currently filtered frames of that group. Choose a DBC physical value, a byte, DLC or the interval between visible frames. Missing, reversed or constant timestamps switch the horizontal axis to frame numbers. Gaps break the line.

Drag across the chart or use the mouse wheel to zoom. Press `0` to reset. Click the min, max or gap count to inspect the corresponding frame. With focus on the plot, use arrow keys to step by one frame or hold `Shift` for ten. Space toggles a reference for measuring differences. Copy includes the reference and current reading. Double-click or press `Enter` to reveal the source line or select the BLF frame in the grid.

**Compare two readings** by choosing a second signal, byte, DLC or interval from the same group under 「对照」. The plots use separate vertical scales and statistics. Drag, zoom, step or pin in either plot. Both show the same frame with independent differences from the reference. Limits apply to the primary reading and both plots highlight the selected run. Swap the readings with ⇄ to clear the old limits or select 「无」 to return to one plot. Copy and range export keep both readings on the same source row.

**Check a rolling counter.** Select a DBC integer or a byte as the primary reading, then open 「计数检查」. DBC checks use unscaled integers with defaults from the declared bit width. For a byte, select a nibble or a custom field starting at bit 0 (least significant) through 7. A counter cycling from 0 to 14 has a start of 0 and a modulus of 15. Use a step of −1 for descending sequences.

Only frames in the captured filtered group participate. Missing or out-of-range codes break the sequence. An optional maximum gap also breaks it on a timeout, missing timestamp or backwards clock. Review wraps, repeats and jumps separately. For steps of ±1, the skipped code count assumes one cycle. Filters, resets and full cycles can affect the result, so it cannot establish frame loss. Compare adjacent frames, zoom in, jump to the source, copy a page or export every match. Import long integer columns as text in a spreadsheet to avoid rounding.

**Find excursions** with 「越界检查」. Set either or both bounds and scan the full filtered group or the visible interval. Values on the bounds are in range. Missing readings or a change of direction split a run. Jump to a run by number or to the longest timed run, zoom in, and inspect its start, extreme or end in the source. The reported span is the last timestamp minus the first. A missing or reversed timestamp within a run makes its span unavailable. Zooming keeps the original scan until you run it again. Copy one run or export all matching runs as CSV or TSV.

**Rank excursions.** Open 「越界段列表」 and filter by direction or timestamp validity. Click a heading to sort by run number, peak reading, distance past the relevant bound, frame count or duration. Unknown durations always follow known ones when sorting by time. Navigate with the arrow and paging keys, press `Enter` to inspect the peak on the chart, or jump directly to its source line or BLF frame. Copy the current page or export all matching runs in display order with their original numbers and distance past the bound.

**Exclude spikes and gaps in sampling.** For a 10 ms message, try a minimum of 4 frames over at least 30 ms, with a maximum gap of 15 ms. The gap rule splits a run when adjacent timestamps differ by more than 15 ms, go backwards or are missing. The remaining runs must meet both minimums. All three settings are optional and inclusive. A minimum span of zero still requires valid timestamps. The summary counts exclusions and the report includes the criteria you used.

Choose CSV or TSV and 「导出区间」 to export every frame in the displayed range, including frames sharing a screen pixel. Missing values get a blank cell and an explanation. Signal exports include the one-based DBC definition number, raw reading, IEEE bits and enum label. Pin a reference to include time and value differences even when it lies outside the chosen window. Stopping an export leaves an existing file intact.

**Run from source**: Rust 1.89+ and Node.js 20+ (developed on Node 24 / npm 11).

```bash
git clone https://github.com/HackerSnail/LogLume.git
cd LogLume
cd app/frontend && npm ci && cd ../..

# frontend and src-tauri are siblings: run tauri from the repo root;
# calling tauri dev inside app/frontend won't find tauri.conf.json
ROOT="$PWD"
./app/frontend/node_modules/.bin/tauri dev \
  --config "{\"build\":{\"beforeDevCommand\":\"npm --prefix $ROOT/app/frontend run dev\"}}"
```

The dev server runs at `http://localhost:1520`; the first Rust build takes a few minutes. To look at the UI without Tauri IPC, run `npm run dev` in `app/frontend` and open it in a browser — file pickers, Git and other native features will report themselves unavailable.

**Build and test**:

```bash
cd app/frontend
npm run build      # tsc --noEmit && vite build
npm test           # vitest run

cd ../..
cargo test --workspace
```

Desktop packages are built with `tauri build` from the repo root.

### Inspect logs from the command line

Run `cargo build -p lumelog-core -p lumelog-can --bins` at the repository root. Both tools in `target/debug` accept `--help`.

```bash
lumelog open --file bench.log --tail 20
lumelog search --file bench.log --pattern "sensor error" --max 10
lumelog search --file ecu.log --encoding utf16le --regex --pattern "DTC=[0-9]+" --max 0
lumelog find --dir logs --pattern "DTC-P6104" --include "*.log;*.txt" --exclude "backup;*_bak.*" --word
lumelog filter --file bench.log --include ERROR --include WARN --any --exclude DEBUG --context 3 --out faults.log
lumelog filter --file ecu.log --time-format clock --since 23:59:59.900 --until 00:00:00.100
lumelog watch --file ecu.log --tail 1000 --min-level warn
lumelog watch --file ecu.log --wait --pattern "bus[-_ ]?off|通信超时" --regex --ignore-case --max 1 --timeout-ms 60000 --check
lumelog watch --file ecu.log --once --min-level error --check
lumelog issues --file ecu.log --group fold --top 20 --exclude DEBUG --out issues.csv
lumelog issues --file ecu.log --min-level error --time-format clock --since 23:59:50 --until 00:00:20 --top 0
lumelog fields --file events.jsonl --input jsonl --head 5
lumelog fields --file events.jsonl --input jsonl --errors-only --out rejected.jsonl
lumelog fields --file events.jsonl --field level --field ecu.rpm --field msg --out events.tsv
lumelog fields --file bench.log --input logfmt --include WARN --strict --out warnings.jsonl
lumelog fields --file bench.log --input regex --pattern "ECU(?<id>[0-9]+) +RPM:(?<rpm>[0-9.]+)" --head 3 --out rpm.tsv
lumelog diff --file before.log --against after.log --head 10 --out changes.diff
lumelog diff --file a.log --against b.log --left-range 21:200 --right-range 35:214 --ignore-space --check
lumelog table --file sensors.csv --head 5
lumelog table --file sensors.csv --where "2:equals:CAN1" --where "4:ge:90" --sort 4 --desc --columns 1,4,5 --line-numbers --out hot.tsv
lumelog-can decode --log bus.log --format candump --out csv --limit 100 > sample.csv
lumelog-can decode --log bench.blf --format blf --dbc bench.dbc --out jsonl > frames.jsonl
lumelog-can decode --log - --format candump --limit 0 < bus.log
lumelog-can timing --log custom.log --format regex --regex "^(?<ts_us>[0-9]+) (?<channel>can[0-9]+) (?<extended>STD|EXT) (?<kind>[a-zA-Z]+) (?<id>[0-9A-Fa-f]+)#(?<data>.*)$" --min-us 10000 --max-us 10000 --check
lumelog-can dbc --file engine.dbc --check
lumelog-can dbc --file engine.dbc --check --limit 200 --out csv > dbc-issues.csv
lumelog-can timing --log bus.log --format candump --id 0x123 --channel 0 --min-us 9000 --max-us 11000 --events 10 --check
lumelog-can timing --log bench.blf --format blf --out csv > periods.csv
lumelog-can timing --log bus.asc --format asc --max-us 11000 --events all --out csv > gaps.csv
lumelog-can limits --log bus.log --format candump --dbc engine.dbc --events 10 --check
lumelog-can limits --log bench.blf --format blf --dbc engine.dbc --min-frames 4 --min-span-us 30000 --max-gap-us 15000 --events all --out csv > runs.csv
lumelog-can limits --log bus.asc --format asc --dbc engine.dbc --id 0x123 --id-format standard --signal EngineSpeed --upper 6000 --first 20 --last 90000
```

`diff` compares two decoded files. Force the encodings separately with `--encoding` and `--against-encoding`. Ranges are one-based and inclusive. Use `20:` for the rest of a file or `20` for a single line. `--head N` lists the first N change ranges before the JSON totals. A zero count marks an insertion point. `--check` exits with 3 on differences.

LF and CRLF compare equal. A missing final newline still counts. `--ignore-case` compares lowercase text and `--ignore-space` trims and collapses whitespace. The `ignored` count is included in `unchanged`. `--out` writes a unified diff with three context lines by default (`--context N`). The patch describes the selected ranges and excludes ignored edits. Convert legacy or CRLF originals to UTF-8 with LF before applying. Each side is limited to one million lines and 64 MiB of decoded text. If `coarse` is true, some dense changes are shown as whole blocks. Narrow the range for a finer comparison.

`search` matches decoded text in windows, including regexes over UTF-16 and legacy encodings. Line numbers and byte offsets within lines start at zero. Offsets and lengths refer to the original bytes. Use `--max 0` to count only and `--pattern=-ERR` for a leading dash. Regex matches spanning more than the 64 KiB decoded overlap may be missed at a window boundary.

`find` searches files on disk recursively, detecting the encoding of each file unless you specify `--encoding`. Repeat `--include` and `--exclude` or separate masks with a semicolon. Masks match names or root-relative paths case-insensitively. `*` and `?` stay within one component. `**/` matches zero or more directories. Use `--no-recursive` for the top level, `--hidden-dirs` to include dot directories and `--max-mib N` for a per-file size limit. The scanner skips links, `.git`, `target` and `node_modules`.

JSONL reports the first match on each line with both paths, one-based line and column, context and encoding. Columns and lengths use UTF-16 units. `mark` is a zero-based half-open range in the preview. The default cap is 10,000 matching lines. A true `truncated` means scanning stopped early. `--max 0` counts all matching lines. The last object summarizes binary and oversized files and decode errors. Read failures and regex lines over 200 MiB produce diagnostics and exit status 1 after scanning the remaining records. Literal search streams even longer lines.

`watch` streams JSONL and checks newly completed records for errors or fatal events by default. Select a literal with `--pattern` or add `--regex`, `--word` and `--ignore-case`. Start from the last N records with `--tail N`, a specific line with `--from-line N`, or the beginning with `--all`. These ranges apply on the first successful read even after `--wait`. The summary includes `next_line` for processing a stable file in batches. Use `--once` for a single pass that includes an unterminated last line. Use `--wait` to start before the file exists. A rotated log restarts at line one. Set `--max`, `--idle-ms` or `--timeout-ms` to end monitoring. With `--check`, a match returns exit code 3. A read failure or an inconclusive check with no matches returns 1.

`issues` checks for warning, error and fatal keywords locally. Each matching line counts once. JSONL lists the 50 most frequent groups by default, followed by totals. `--group message` ignores common leading timestamps and outer whitespace. Use `exact` for literal grouping or `fold` to merge varying sequence, process, request and duration fields as well. `--min-level error` excludes warnings. `--top 0` counts only. The same inclusion, exclusion, line and time filters apply. `--out` exports listed groups as CSV. Check examples against the source because keywords can miss or misclassify a problem. Records are limited to 200 MiB. Hits over 16 KiB or beyond the 20,000-group or 16 MiB key budget still count and appear in `ungrouped`.

`fields` recognises JSON objects, logfmt key-value pairs and log lines beginning with a timestamp or severity. Use `--input` to require one format. The default output lists keys and totals. Add `--head` for previews or `--out` for all parsed rows with source numbers. Repeat `--field` to select columns in order. Nested object names use dots. Escape literal dots as `\.` and backslashes as `\\`. Arrays stay in one cell. Numbers retain their original spelling as strings. Logfmt supports double quotes, JSON escapes and an optional `@prefix`. Line and time filters apply to the original input.

Use `--pattern` for a custom log layout. It implies `--input regex`. The example splits `ECU07 RPM:0012.50` into `id=07` and `rpm=0012.50`. Use Rust regex syntax with named groups such as `(?<rpm>...)`. Lookaround and backreferences are unsupported. The first match on each original, untrimmed line supplies the fields. Anchor with `^` and `$` for full lines. Missing or zero-width matches count as malformed. Optional groups that did not participate produce empty strings. `--ignore-case` applies to both the parser and text filters. Patterns are limited to one line, 8,192 bytes and 256 capture groups. Captured values together may use up to 16 MiB per line.

Add `--errors-only` to preview or export unrecognised rows. `--head` previews failures and `--out` writes source line numbers, `reason` and decoded `text`. Invalid input bytes appear as replacement characters. Blank lines are skipped. Select `--field reason` to omit the original text. This mode conflicts with `--strict`. The summary reports successes in `parsed`, failures in `malformed` and the number selected by the current mode in `rows`. Empty results never replace an existing file.

CSV and TSV discover keys across the whole input. Regex patterns, explicit columns and JSONL exports take one pass. CSV and TSV include a UTF-8 BOM and protect formula-like text. JSONL rows have `line` and `fields`, omitting absent keys. Blank lines count separately. Malformed and undecodable lines are skipped with the first error reported. Use `--strict` to stop on error. Limits are 16 MiB and 256 fields per record, with 256 bytes per key or path. For more than 256 distinct keys across the log, select columns or export JSONL.

`filter` combines repeated `--include` or `--include-regex` clauses with AND, or OR with `--any`. Exclusions (`--exclude` or `--exclude-regex`), one-based `--from-line` / `--to-line` and time bounds also apply to context. Use `--context N` for both directions or `--before` and `--after` separately. Overlapping context is emitted once.

`--time-format` accepts `iso`, `clock` (including midnight crossings), `epoch_s` and `epoch_ms`. Override the first timestamp of that format with a named capture such as `--time-pattern "time=(?<ts>[0-9]+)"`. `--since` and `--until` are inclusive. Use `--keep-untimed` to keep records with missing or unreadable timestamps.

By default the command prints JSON counts. `matched` counts direct hits and `selected` includes context. Add `--out` to preserve original bytes and line endings, including the original BOM for nonempty results. Existing outputs require `--overwrite`. The source and hard links to it are protected. Literal filters stream long lines. Regex and time filters require individual records of 200 MiB or less.

`table` detects commas, tabs, semicolons, pipes and `sep=` lines. Set `--delimiter` for a custom separator. Use `--skip N` to skip an introduction and `--no-header` if the first record is data. The JSON summary includes record and column counts, multiline rows, uneven widths and decoding errors. `--head N` prints matching rows with their one-based source lines before the summary.

Repeat `--where "column:operator:value"` to require all conditions. Use a one-based column or `*` for any cell. Operators include `contains`, `excludes`, `equals`, `regex`, `not-regex`, `empty`, `nonempty` and numeric `lt/le/gt/ge/eq`. Omit the value for empty checks. Sorting preserves long integer precision and original order for ties, with blanks last. Use `--text-sort` for lexical order. `--columns 3,1` selects and reorders fields. `--out` exports all matches as CSV or TSV by extension or `--format`. Output uses UTF-8 and CRLF. Add `--no-bom` to omit the BOM and `--overwrite` to replace an existing output. Each record can contain up to 4,096 fields and 16 MiB of source bytes. Sort keys are limited to 256 MiB.

`--tail` preserves blank records and uses the file's encoding. The CAN decoder streams UTF-8 files or stdin and previews 20 frames by default. With `--out jsonl` or `--out csv`, it prints all frames unless you set `--limit`. A zero limit skips frame output and keeps the CSV header. Totals cover the entire input and appear on the final JSONL line or on stderr for CSV.

For `10000 can0 STD classic 123#AA55`, use the `custom.log` example above. Paste its pattern into the desktop 正则 field to parse, export or check periods. 识别选中 reads one selection, the editor's current line or one selected read-only record. Quick decoding accepts 65,536 UTF-16 units and requires a read-only row to fit one 64 KiB page.

The first match per line must capture hexadecimal `id` and `data`. Choose at most one of `ts` (seconds), `ts_ms`, `ts_us` or `ts_ns`. Internally time uses double-precision seconds. Missing or invalid time breaks the interval chain without dropping the frame. `channel` accepts 0–255, `canN` or `vcanN` and defaults to 0. Set `extended` to `STD/EXT` or `0/1` to override the default ID threshold of `0x7FF`.

Use `kind` for `classic`, `fd`, `remote` (or `rtr`) and `error`. Flags `fd`, `brs` and `esi` accept `0/1` or `false/true`. With no explicit type, BRS, ESI or more than eight bytes imply FD. Capture empty data for remote requests and error frames. Only remote requests use `dlc` (0–8). Conflicting flags and invalid payloads count as skipped. Rename any unrelated groups using these names in older patterns.

`lumelog-can dbc --file engine.dbc --check` checks the supported DBC subset. Use UTF-8 files or `--file -` for standard input. Checks include duplicate bus IDs and active names, length, bit overlaps, missing or multiple selectors, unreachable branches and enum codes, bad ranges and zero factors. Mutually exclusive branches may reuse bits and names. Each overlap gives one bit and a related declaration line per signal. Unreachable enum reports give a count and the first offending code. Checks leave decoding unchanged.

JSONL ends with totals. `--out csv` sends totals to stderr. Source lines and signal positions are one-based. `--limit N` caps detail rows only, with zero for totals alone. The command exits 0 for a clean check, 1 for I/O errors, 2 for usage errors and 3 for any finding or no usable message. Omitting `--check` preserves the original summary.

`lumelog-can limits` scans candump, ASC, regex or BLF once, checking all DBC signals whose declared lower bound is less than their upper bound. Supply a UTF-8 DBC file. Use `--lenient` to skip and count malformed declarations. A group represents a channel, ID, frame format, classic CAN or CAN FD, and signal definition. The limit is 100,000 groups. Select original lines or BLF frames with `--first` and `--last`. Match an exact `--signal` name or use the one-based `--signal-index` within an `--id`. A custom `--lower` or `--upper` requires a unique definition and replaces both bounds, leaving any omitted side unrestricted.

Bounds are inclusive. Missing readings, a change of direction and the optional `--max-gap-us` split runs. Both `--min-frames` and `--min-span-us` must pass. A minimum span of zero still requires valid timing. `--events N|all` prints completed runs with first, peak and last locations, exact raw peak, excess and duration. Pending runs close at EOF. JSONL includes summaries and totals. CSV reports summaries by default or just the runs with `--events`. `--check` returns 3 for retained runs, short payloads, invalid selectors, non-finite readings or no usable readings. Inactive branches are counted separately. The preview limit never changes the check.

`lumelog-can timing` groups frames by channel, ID, standard or extended format, and frame kind. Narrow a check with `--id` (decimal or `0x`), `--channel`, `--id-format standard|extended` or `--kind classic|fd|remote|error`. Timestamps round to microseconds before subtraction. The shortest and longest periods include both source line numbers. Missing timestamps break the chain, and clock reversals start a new one.

Use inclusive `--min-us` and `--max-us` bounds. Missing timestamps, reversals and out-of-range periods count as issues. `--events N` previews the first N issues and `--events all` prints all of them. Both scan the entire input. JSONL ends with group summaries and totals. `--out csv` prints group summaries by default, or just the events with `--events`. CSV totals go to stderr. `--check` exits with code 3 on any issue or if there are no measurable intervals in the selection. DLC changes and zero intervals are counted separately. A zero interval only fails a positive minimum.

In the desktop CAN panel, expand the filters to match physical measurements, exact integer values such as `0xFFFFFFFFFFFFFFFF`, enum labels or signal presence. Right-click a decoded signal to find matching frames on the same channel with the same ID, format and frame type.

Use `SIG_VALTYPE_ 291 Voltage : 1;` for an IEEE 32-bit float, `2` for a 64-bit double or `0` for an integer. Scaling follows byte-order decoding and numeric interpretation. Frame details include copyable hexadecimal float bits. Choose 物理值无效 under 更多筛选 to find NaN, infinity or scaling overflow. Leave the name blank to check all signals. 缺少信号 finds absent or inactive signals separately.

For floats, `raw` and raw-value comparisons use the unsigned bit pattern. JSONL also provides the type and unscaled value as text in `floatType` and `rawFloat` on desktop, or `float_type` and `raw_float` on the CLI. Use the raw bits for the NaN payload. Non-finite physical values appear as `null` in JSONL and empty cells in CSV.

Use 「枚举代码」 to compare defined `VAL_` integers even when their labels are identical. For floating-point signals this means the unscaled numeric value, with both signed zeros matching code 0. Use 「原始值」 to compare IEEE bits. 「未定义枚举」 finds readings absent from a nonempty table. Leave the signal name blank to check all signals. It excludes missing readings, signals without a table and mapped empty labels. Desktop JSONL marks unmatched values with `enumMissing: true` and provides the exact decimal `enumCode` for mapped floats. CLI fields are `enum_missing` and `enum_code`.

Desktop CAN JSONL includes a zero-based `dbcIndex` when an earlier declaration was skipped, so a signal can be matched to its definition even when names repeat. Otherwise use the signal’s position in the array. Desktop CAN CSV exports use DBC declaration order for physical values. Duplicate `Message.Signal` headings gain `#2`, `#3` and so on. Inactive multiplexed signals and fields missing from a short frame stay empty. Small measurements can use more than six decimal places. Choose JSONL for raw values, frame flags and labels.

CAN JSONL preserves 64-bit integers in `raw`. When reading JSON in JavaScript, use the optional decimal string `raw_exact` (CLI) or `rawExact` (desktop) for values outside the safe integer range. The CLI also includes matching `enum_text` labels. Physical values use double precision. Overflow produces `null` in JSON and an empty field in desktop CSV.

### Keyboard Shortcuts

On macOS `Ctrl` means `⌘` (`app/frontend/src/keymap.ts` matches Ctrl to Cmd). The table lists the default shortcuts. Use Shortcut Settings to bind BLF, MF4 and document opening, CAN charts, CSV and JSONL frame exports, delimited tables and offline issue summaries. These actions are also available in the command palette.

Search shortcuts by action name, macro, key combination or configuration ID. Separate terms with spaces. Click 「按键查找」 and press a shortcut to look up its exact assignment. Filter by assigned, unassigned, changed or macro entries. Press Esc to cancel recording, clear filters, then close. Resetting all actions requires confirmation, includes hidden rows and keeps macro bindings.

| Keys | Action |
| --- | --- |
| `Ctrl+N` | Create an untitled document |
| `Ctrl+O` | Open one or more files. Opening a file again focuses its tab. |
| `Ctrl+P` | Find open tabs, pinned paths and recent files by name or folder. |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Cycle through tabs in either direction. |
| `Ctrl+Shift+T` | Reopen the last closed file in its former slot and return to the saved position. |
| `Ctrl+Shift+PageUp` / `Ctrl+Shift+PageDown` | Move the active tab left or right. You can also drag a tab. |
| `Ctrl+S` | Save |
| `Ctrl+Alt+S` | Save all changes in tab order, stopping on cancellation or error |
| `Ctrl+W` | Close the active document, prompting for unsaved changes |
| `Ctrl+Shift+S` | Save As and follow the new path, retaining encoding and bookmarks |
| `Ctrl+F` / `F3` / `Shift+F3` | Find / next match / previous match. Line queries can also navigate matching lines. |
| `Ctrl+Alt+←` / `Ctrl+Alt+→` | Go back / forward across tabs, search selections and source rows |
| `Ctrl+Shift+Backspace` | Go to the last edit |
| `Ctrl+H` | Preview replacements in a file, selections or multiple tabs. Undo per tab or create a draft for a single document. |
| `Ctrl+Shift+F` | Filter / highlight lines… |
| `Ctrl+Shift+H` | Find in files… |
| `F4` / `Shift+F4` | Next / previous file search result |
| `Ctrl+F2` / `F2` / `Shift+F2` | Toggle a bookmark / next / previous |
| `Ctrl+Shift+F2` | Browse bookmarks, mark query hits, extract or export rows |
| `Ctrl+G` | Jump to an original line number, `+20` / `-5`, `50%` or `end`. Use `line:column` in editable or read-only files. |
| `Ctrl+Shift+O` | Find a function, type, heading or configuration section. Enter `#42` for the declaration on line 42. `Esc` cancels the scan. |
| `Ctrl+Shift+P` | Find a command by name, shortcut or recent path. Use `Page Up/Down` to browse and `Ctrl+Home/End` for the first or last item. |

### Tech Stack

| Layer | Choice |
| --- | --- |
| Document / parsing core | Rust (workspace, edition 2021, MSRV 1.89) |
| Desktop shell | Tauri v2 (`tauri-plugin-dialog` / `single-instance`) |
| Frontend | Vite 6 + TypeScript 5 + CodeMirror 6 |
| Tests | Vitest 2 + `cargo test` |

### Project Layout

```
Cargo.toml                 # workspace: lumelog-core / lumelog-can / lumelog-app
crates/lumelog-core/       # pure Rust document engine: chunked decoding, line index, filtering, export
crates/lumelog-can/        # DBC / CAN parsing and golden comparison data
app/src-tauri/             # Tauri IPC commands, Git / MF4 / scripts / plugins, macOS native menu
  tauri.conf.json          # main window and bundle config
  tauri.macos.conf.json    # macOS override: native decorations + overlay title bar
app/frontend/              # Vite + TypeScript UI (src/main.ts is the entry point)
docs/                      # feature list, specs, plans, reviews and test checklist
CHANGELOG.md               # change and verification record for each commit
```

### Configuration

User settings live in `config.toml` under the app config directory: `[keymap]` shortcut overrides, the `recovery_enabled` crash-recovery switch, and an optional `[ai]` section (enabled flag, endpoint, model, key). Do not commit a config file containing a key.

### Contributing

1. Before committing, add an entry at the top of the root `CHANGELOG.md`, newest first, listing the files changed, why, and the verification commands and results. This is the project convention in [docs/agent.md](docs/agent.md).
2. Make sure `npx tsc --noEmit`, `npm test` and `cargo test --workspace` pass; add a manual smoke-test note for UI changes.

Issues, PRs and feature suggestions are welcome.

### License

[Apache License 2.0](LICENSE).
