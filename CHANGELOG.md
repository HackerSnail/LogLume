# Changelog

按 git log 时间倒序（最新在最上方）。每条写清：改了哪些文件、为什么、验证结果。

## 2026-12-31 — 修复鸿蒙第一阶段界面布局、文档切换与文件安全

**Files:** `app/frontend/src/harmony/{main,editor,document,segments,encoding,styles.css,harmony.test.ts}`、`app/harmony/{build.ps1,tools/no-junction.cjs}`、`app/harmony/entry/src/main/ets/pages/Files.ets`、`docs/specs/2026-12-31-harmonyos-phase1-fix-spec.md`、`docs/specs/2026-12-31-harmonyos-phase1-acceptance-spec.md`、`README.md`。
**Why:** 修正 `el()` 参数顺序导致的自定义元素和样式失效，改为整窗 flex 布局并让状态栏位于底部。切换文档时重置 CodeMirror 撤销历史，设置只读编辑能力，查找后退选择最近命中，单次替换校验当前命中。大文件在接受桥接授权前完成候选首段严格 UTF-8 校验并直接复用已验证首段，非法 UTF-8 BOM 拒绝打开，普通分段保留 U+FEFF。未保存的“不保存”操作在成功切换前不清理草稿，原生保存改用 READ_WRITE 预检，避免 WRITE_ONLY 提前截断外部改动。修正 HAP junction 探针参数并更新过时验收记录和 README 项目约定链接。
**验证:** `npm --prefix app/frontend test -- src/harmony/harmony.test.ts` 14 通过；`NODE_OPTIONS="--localstorage-file=..." npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1` 133 文件 / 1173 通过；`npm --prefix app/frontend run build` 与 `npm --prefix app/frontend run build:harmony` 通过；`powershell app/harmony/build.ps1 -Target 192.168.25.131:5555` 33 个 Hvigor 任务成功、签名安装和 `aa start` 成功。真实 VM 通过 `uitest screenCap/uiInput/dumpLayout` 验证完整布局、草稿重启恢复、未保存提示、选择器取消保留、UTF-8/CRLF 保存 33 字节、10.30 MiB UTF-8 只读分段第 1/42 与第 42/42 段及查找栏。ArkTS 仍有 SDK 对异常处理的潜在警告，不影响构建和运行。

## 2026-12-31 — 新增鸿蒙第一阶段编辑器与 HAP 构建部署链路

**Files:** `app/frontend/{harmony.html,vite.harmony.config.ts,package.json}`、`app/frontend/src/harmony/{bridge,encoding,document,editor,segments,main,styles.css,harmony.test.ts}.ts`、`app/harmony/{AppScope/app.json5,build-profile.json5,build.ps1,hvigorfile.ts,oh-package.json5,.gitignore,entry/build-profile.json5,entry/hvigorfile.ts,entry/oh-package.json5,entry/src/main/module.json5,entry/src/main/ets/entryability/EntryAbility.ets,entry/src/main/ets/pages/{Index,Files}.ets,entry/src/main/resources/base/element/color.json,entry/src/main/resources/base/profile/main_pages.json,AppScope/resources/base/element/string.json,AppScope/resources/base/media/app_icon.png,hvigor/hvigor-config.json5,tools/no-junction.cjs}`、`docs/agent.md`、`docs/claude.md`（删除）、`docs/specs/{2026-12-30-harmonyos-design,2026-12-31-harmonyos-phase1-spec,2026-12-31-harmonyos-phase1-acceptance-spec}.md`。
**Why:** 面向深开鸿 PC 适配独立 Stage HAP（`com.lumelog.harmony`，API 23），复用 CodeMirror 6 与现有语言高亮，不启动 Tauri IPC，只加载随包 rawfile 并通过 `logLumeFiles` 桥接分块读写系统选择器授予的文件。支持 UTF-8 / UTF-8 BOM / UTF-16 / GBK 读取、BOM 与 CRLF/LF/CR 保留、非 UTF-8 强制另存 UTF-8、二进制拒绝、>4 MiB UTF-8 只读分段、未保存保护与草稿恢复。修复草稿恢复被防抖清除修改标记、>4 MiB UTF-8 BOM 首段残留 BOM、内联后残留空 assets 目录；`build.ps1` 在 Windows RedirectionGuard 拦截非提权 junction 时自动改用真实目录副本探测兜底，并沿用 SDK 公共调试证书链完成签名安装。桌面入口、协议与构建保持不变。
**验证:** `npm --prefix app/frontend test -- src/harmony/harmony.test.ts` 13 通过；`NODE_OPTIONS="--localstorage-file=..." npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1` 133 文件 / 1172 通过；`npm --prefix app/frontend run build` 与 `npm --prefix app/frontend run build:harmony` 通过，rawfile 仅含内联 `harmony.html`；`powershell app/harmony/build.ps1 -Target 192.168.25.131:5555` 33 个 hvigor 任务成功，签名、安装与 `aa start` 成功，`hilog` 中 `NWeb` 正常渲染且无 JS 异常。KaihongOS PC 镜像无 `screencap`/`input`，系统选择器人工点击与截图验证受限，待在 VM 桌面补测；DBC/CAN/MF4、宏、Git、OCR、AI 未接入第一阶段界面。

## 2026-12-30 — 编辑器查找结果支持分块导出完整匹配、所在行和 TSV

**Files:** `app/frontend/src/{find-list,find-output,find-output.test,hit-text,main,text-stream,text-stream.test}.ts`、`app/src-tauri/src/{lib,selection/report,selection/report/generated,selection/report/generated/tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 大量匹配或单条超长记录导出时容易超过 16 MiB。完整匹配、所在行和带行列号的 TSV 现在按需分块写入 UTF-8 文件，保留离散勾选、去重和 TSV 公式防护。导出时可查看进度并停止。逐块核对序号和实际字节数，最终确认后再发布，取消、来源失效或写入中断时保留原目标文件。复制、新建文档和捕获组模板导出仍限 16 MiB。
**验证:** `npm --prefix app/frontend test -- src/text-stream.test.ts src/find-output.test.ts src/editor-find.test.ts src/find-capture.test.ts src/find-index.test.ts src/parser-results.test.ts src/find-report.test.ts src/bookmark-view.test.ts src/ipc-doc.test.ts` 97 通过，`npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1` 1159 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked -p lumelog-app --lib selection::report::` 7 通过，`cargo test --locked --workspace` 997 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。覆盖超过 16 MiB 的中文及表情、跨块 TSV、勾选区间、传输顺序和字节数异常、取消、来源失效及硬链接保护。

## 2026-12-30 — 恢复含超长行的会话时避免首次切换标签卡住

**Files:** `app/frontend/src/{editor-navigation,editor-wrap,editor,editor.test,main,navigation.test}.ts`、`docs/features.md`。
**Why:** 隐藏标签立即请求定位会让自动换行按零高度测量，首次可见时横向占位又可能被测成两行，导致整行进入排版。后台先恢复光标，激活时只滚动一次，使用最新映射位置。首次换行测量仅对视口内超长行预留高度，显示后移除，不修改内容或历史。
**验证:** `npm --prefix app/frontend test -- src/navigation.test.ts src/session.test.ts src/tabs.test.ts src/editor.test.ts src/jump.test.ts src/editor-find.test.ts src/findtabs.test.ts src/replace-batch.test.ts src/bookmark-view.test.ts` 140 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1149 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 合成 CRLF 单行 904 万 UTF-16 码元含中文和表情，首次点击后台标签从约 15.3 秒降至 0.063 秒。实测首行、行中、末尾、前台恢复、632 至 1600 像素窗口及切换换行，光标可见且临时高度清除。2040 万码元样本恢复至行中用时 0.11 秒。

## 2026-12-30 — 书签和提醒可分块导出含行号原文，解除编辑器另存的 16 MiB 限制

**Files:** `app/frontend/src/{bookmark-view,bookmark-view.test,find-extract,find-report,find-report.test}.ts`、`README.md`、`docs/features.md`。
**Why:** 从大型日志中选出的片段经常超过剪贴板上限。编辑器按当前未保存内容及换行分块写入，跨区间空行、表情和行号保留。书签和提醒新增含原行号的 UTF-8 导出，只读普通导出仍保留原始字节。取消、窗口关闭或来源失效会中断传输，复制与新建文档超限时提示改用导出。
**验证:** `npm --prefix app/frontend test -- src/find-report.test.ts src/find-extract.test.ts src/bookmark-model.test.ts src/bookmark-view.test.ts src/recordview.test.ts src/findfiles.test.ts src/findtabs.test.ts src/find-result-marks.test.ts src/find-lines.test.ts src/ipc-doc.test.ts` 97 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1145 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测 CRLF 离散书签含超长中文、表情和空行，普通及编号导出 18,088,217 和 18,088,227 字节，逐字节一致。验证 Esc 取消保留旧目标、拒绝覆盖已打开文件、UTF-16 监控按源字节或含行号 UTF-8 导出，检查 440×560 窄窗。

## 2026-12-30 — 跨文档提取原文流式另存，支持超长记录、未保存编辑和混合编码

**Files:** `crates/lumelog-core/src/doc/{selection,selection/text}.rs`、`app/src-tauri/src/{lib,selection,selection/report,selection/report/tests}.rs`、`app/frontend/src/{find-report,find-report.test,find-extract,find-extract-view,findfiles}.ts`、`README.md`、`docs/features.md`。
**Why:** 大段日志或单行超过 16 MiB 时用户仍需要导出原文。磁盘记录分块解码，跨块 CRLF、空行、原行号及未完末行保持一致。编辑器按请求传递小块，单独核对序号、总码元和行数，保留未保存文字。目标暂写同目录，核对来源边界、标签状态及最终确认后再提交。拒绝源文件、其他已打开标签、配置和硬链接，取消、窗口断开、目标改写时丢弃暂存。复制及新建文档仍限 16 MiB。
**验证:** `npm --prefix app/frontend test -- src/find-report.test.ts src/find-extract.test.ts src/find-result-marks.test.ts src/findfiles.test.ts src/find-lines.test.ts src/findtabs.test.ts src/ipc-doc.test.ts src/bookmark-model.test.ts src/bookmark-view.test.ts src/editor-find.test.ts src/save-dialog.test.ts src/monitor-poll.test.ts src/listview-dom.test.ts` 127 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1139 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 994 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-core --lib doc::selection::` 17 通过，`cargo test --locked -p lumelog-app --lib selection::` 10 通过。Windows WebView2 混合 5 标签 9 行另存 17,825,933 字节，与预期逐字节相符。27.5 MiB UTF-16 监控追加后按原边界导出，4 行 31,719,477 字节与预期 SHA-256 一致，覆盖已打开文件被拒，取消保留旧文件。

## 2026-12-30 — 提取跨标签结果完整原文和去重前后文，保留监控查找时的原末行

**Files:** `app/frontend/src/{find-extract,find-extract-view,find-extract.test,findfiles,findtabs,findtabs.test,ipc,main}.ts`、`app/frontend/src/findfiles.css`、`app/src-tauri/src/fif.rs`、`README.md`、`docs/features.md`。
**Why:** 清单预览可能截短长行，监控日志后来补写的内容也可能混进原结果。新增按文档勾选、完整原行号、标题、前后文合并、复制、新建文档和另存 UTF-8 文本。已建索引的磁盘查找返回可校验的读取边界，提取时排除后来追加的字节。编辑器读取未保存的快照。合计限制 16 MiB，取消、超限和来源变化时不发布部分结果。
**验证:** `npm --prefix app/frontend test -- src/find-extract.test.ts src/find-result-marks.test.ts src/findfiles.test.ts src/find-lines.test.ts src/findtabs.test.ts src/ipc-doc.test.ts src/bookmark-model.test.ts src/bookmark-view.test.ts src/editor-find.test.ts src/save-dialog.test.ts src/monitor-poll.test.ts src/listview-dom.test.ts` 123 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1135 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 986 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-app --lib fif::` 6 通过。Windows WebView2 从 5 个标签查到 9 行，带前后文去重为 14 行，10 万字符长行完整，UTF-16 追加后仍保留原末行，GBK 和未保存草稿正确。实际另存 100,431 字节，单行新建文档、436 像素窗口通过。17 MiB 超限不覆盖既有文件，取消提取保留原复制文字。

## 2026-12-30 — 按跨标签查找结果批量添加和移除书签，保留其他行及未保存位置

**Files:** `app/frontend/src/{find-result-marks,find-result-marks.test,findfiles,editor,main,save-dialog}.ts`、`app/frontend/src/findfiles.css`、`README.md`、`docs/features.md`。
**Why:** 筛选后逐行加书签容易漏记，尤其同名路径、只读日志和未保存文档。新增按文件核对的书签窗口，显示已有、缺少、跳过、未保存与超限情况，移除需重新勾选。按实际锚点计入容量，提交前验证原行与书签，失败回退已处理文档。干净文档立即记住书签，编辑中的文档保存时再持久化。确认窗口的键盘循环跳过不可用动作。
**验证:** `npm --prefix app/frontend test -- src/find-result-marks.test.ts src/findfiles.test.ts src/find-lines.test.ts src/findtabs.test.ts src/bookmarks-store.test.ts src/bookmark-view.test.ts src/bookmark-model.test.ts src/editor.test.ts src/editor-find.test.ts src/save-dialog.test.ts src/listview-dom.test.ts src/monitor-poll.test.ts` 140 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1130 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 5 份 9 行批量新增，筛选后选 2 份移除 2 行，保存编辑后核对磁盘路径书签。UTF-16 监控追加时只处理原有完整行，436 像素宽正常。2,001 行文件禁止新增，其他 4 份新增 7 条。缩到 2,000 行后逐项核对本机记录，再整批移除。

## 2026-12-30 — 从跨标签查找转入替换预览，范围锁定到筛选后的有效原文行

**Files:** `app/frontend/src/{find-lines,find-lines.test,findfiles,findfiles.test,findresults,main,replace-batch,replace-batch.test,replace-documents,replace-view}.ts`、`app/frontend/src/replace-view.css`、`README.md`、`docs/features.md`。
**Why:** 从查找结果重开全文替换会误改已排除的行。新增结果行替换，保留筛选与条件，按标签和原行号去重并逐行复查全部匹配，支持换词、逐篇和逐项勾选、原文定位及整批撤销。跳过只读、忙碌和过期标签，提示结果截断、取消与正则语法差异。应用前再检查行号和范围。
**验证:** `npm --prefix app/frontend test -- src/replace-view.test.ts src/replace-batch.test.ts src/replacetools.test.ts src/text-job.test.ts src/editor-find.test.ts src/editor.test.ts src/save-dialog.test.ts src/save-flow.test.ts src/menu-contract.test.ts src/keymap.test.ts src/findtabs.test.ts src/virtualscroll.test.ts src/editorops.test.ts src/editortools.test.ts src/findfiles.test.ts src/find-lines.test.ts` 183 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1124 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 5 标签 9 行，排除监控 2 行后筛到 3 行，命名正则改 4 处，检查其他行不变、过期保护、整批撤销、返回原筛选和 436 像素宽布局。另查到上限 50,000 行时预览约 1.06 秒，替换后保留 10,008 行原词，撤销后新词为 0。

## 2026-12-30 — 批量撤销和重做最近一次多文档替换，跳过独立编辑并保留磁盘版本

**Files:** `app/frontend/src/{editor,replace-effect,replace-batch,replace-batch.test,replace-documents,replace-view,keymap,main}.ts`、`app/frontend/src/replace-view.css`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 替换后逐个标签按撤销容易漏项或撤掉其他编辑。为各文档的历史事件附带独立标记，菜单和命令面板可核对最后一批的可操作清单、路径及跳过原因。只处理下一条历史事件相符的标签，确认后再次预检，部分派发失败时按反方向核验并回退。本批仅记住标识、名称及计数，关闭的编辑器和原文不会被清单占用。
**验证:** `npm --prefix app/frontend test -- src/replace-view.test.ts src/replace-batch.test.ts src/replacetools.test.ts src/text-job.test.ts src/editor-find.test.ts src/editor.test.ts src/save-dialog.test.ts src/save-flow.test.ts src/menu-contract.test.ts src/keymap.test.ts src/findtabs.test.ts src/virtualscroll.test.ts src/editorops.test.ts src/editortools.test.ts` 169 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1117 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 985 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 4 份 6 处替换，一份保存、一份单独撤销、一份追加文字。再批量撤销仅操作 2 份 3 处，重做 3 份 5 处，检查追加文字和磁盘版本均保留。撤销后续输入再对 4 份全部撤销、重做成功。436 像素宽核对清单通过。

## 2026-12-30 — 跨可编辑标签预览并按文件或命中勾选替换，应用前核对完整路径

**Files:** `app/frontend/src/{replace-batch,replace-batch.test,replace-documents,replace-list,replace-view,replace-view.test,replacetools,save-dialog,keymap,main}.ts`、`app/frontend/src/replace-view.css`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 批量修改多个已打开文件或新草稿时，需要看清同名路径、保留局部例外并避免误写磁盘。Ctrl+H 和命令面板可勾选多份可编辑文档，支持仅未保存、逐篇核对、按处排除、返回原文和停止。各篇正则独立查找，共享改动与插入上限。确认后先检查所有文档版本、编辑权限和事务，失败时只回退已核对的本批改动。各标签可单独撤销，不自动保存。
**验证:** `npm --prefix app/frontend test -- src/replace-view.test.ts src/replace-batch.test.ts src/replacetools.test.ts src/text-job.test.ts src/editor-find.test.ts src/editor.test.ts src/save-dialog.test.ts src/save-flow.test.ts src/menu-contract.test.ts src/keymap.test.ts src/findtabs.test.ts src/virtualscroll.test.ts` 130 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1112 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 985 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 实测两份同名文件、GBK、草稿和 UTF-16 监控，6 处中勾选 3 份 4 处，磁盘逐字节未变，逐篇撤销、正则定位、核对取消和 436 像素窗口通过。粘贴事件一次插入 40,001 行，前两份合计 100,001 处时拒绝整批，缩小到 60,002 处后可跳至第 60,000 行并保留勾选，视窗仅 14 条。

## 2026-12-30 — 跨已打开标签查找未保存文字、草稿和监控日志，跳过过期位置

**Files:** `app/frontend/src/{findfiles,findfiles.test,findresults,findtabs,findtabs.test,ipc,ipc-doc.test,keymap,main}.ts`、`findfiles.css`、`app/src-tauri/src/{fif,menu}.rs`、`crates/lumelog-core/src/{fif,fif/tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 磁盘查找看不到未保存文字，还可能打开同名的其他文档。新增已打开文档、仅未保存和监控日志三种范围，逐个采集编辑器或独立只读游标，按标签当前编码查找。只发布单个文档已核验的结果，限制总预览并在额外命中处停止，支持取消、按名称排除、只计数和按标签身份定位。关闭、改写或旧末行补写会标记相应位置过期，F4 自动跳过。
**验证:** `npm --prefix app/frontend test -- src/findfiles.test.ts src/findtabs.test.ts src/ipc-doc.test.ts src/lineinput.test.ts src/navigation.test.ts src/menu-contract.test.ts src/keymap.test.ts src/source-positions.test.ts src/listview-dom.test.ts src/monitor-poll.test.ts src/session.test.ts src/tabs.test.ts src/virtualscroll.test.ts` 138 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1102 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 985 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-core --lib fif::` 18 通过，`cargo test --locked -p lumelog-app --lib fif::` 5 通过。Windows WebView2 实测 5 个标签查到 8 行，含两份同名文件、未保存编辑、草稿、UTF-16 监控与 GBK。F4 跳转、过期保护、切回目录、只计数、单文件大小限制、取消和 436 像素窗口通过。前两份恰好 1000 行命中，追加 82 MiB 文件首行命中后立即标记截断，报告处理量从 82 MB 降到 9.1 KB。完整搜索可定位第 85983233 列。

## 2026-12-30 — 监控脚本解锁后遵守显式起点，支持按原始行号分批检查

**Files:** `crates/lumelog-core/src/bin/{lumelog,lumelog/watch}.rs`、`crates/lumelog-core/tests/cli_watch.rs`、`docs/log-watch.md`、`README.md`。
**Why:** `--wait --tail N` 遇到文件被独占或尚未创建会在首次可读时从第一行开始，导致旧故障误报。区分默认范围与显式指定的范围。增加 `--from-line N`、汇总 `next_line`，支持固定存档分批检查。旧路径轮转后仍从首行检查，未指定范围的等待行为保持不变。补充中英文说明和提醒提取英文入口。
**验证:** `cargo test --locked -p lumelog-core --test cli_watch tail_skips_historical_errors` 修复前第 1 行与预期第 3 行不符，修复后 `cargo test --locked -p lumelog-core --test cli_watch` 17 通过。`cargo test --locked --workspace` 979 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo build --locked --release -p lumelog-core --bin lumelog` 通过，Windows 独占锁释放后只查第 3 行且退出码 0。UTF-8 BOM、UTF-16 和 GBK 各 7074 行，按每批 509 条命中分 5 次执行，各还原 2358 条命中且顺序准确。

## 2026-12-30 — 从实时提醒勾选命中，提取完整原文和前后文并批量添加书签

**Files:** `app/frontend/src/{alert-model,alert-model.test,alert-view,alert-view.test,bookmark-list,bookmark-model,bookmark-view,bookmark-view.test,bookmarks-store,bookmarks-store.test,ipc,main,marked-preview}.ts`、`bookmark-view.css`、`app/src-tauri/src/{monitor_alert,selection}.rs`、`crates/lumelog-core/Cargo.toml`、`crates/lumelog-core/src/doc/{mod,file,source,selection,selection/locate}.rs`、`README.md`、`docs/features.md`。
**Why:** 监控仍在写入时固定上次完成扫描的字节范围，保留未写完的末行，过滤后仅处理勾选的命中，按原行号合并前后文。支持长行分页和定位、原编码流式导出、带行号复制、提取到新文档和书签去重。轮转和重载使旧快照失效。校验来源、首尾样本及不超过 200 MiB 时的整段摘要。排除仅含 BOM 的占位记录。
**验证:** `npm --prefix app/frontend test -- src/bookmark-view.test.ts src/bookmark-model.test.ts src/bookmarks-store.test.ts src/source-positions.test.ts src/listview.test.ts src/virtualscroll.test.ts src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 259 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1093 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 976 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-core --lib doc::selection::` 13 通过，`cargo test --locked -p lumelog-app --lib selection::` 6 通过。Windows WebView2 实测 UTF-16 LE 追加 205 行后仍从原先 4 个命中提取重叠上下文共 8 行，书签 4 条，导出 148142 字节与预期逐字节相同。GBK 原编码、UTF-8 轮转禁用、停止后提取新文档、禁止覆盖源文件、长行第 3 页和 436 像素窗口高亮通过。

## 2026-12-30 — 批量启用提醒预设，保护各标签已有的提醒、草稿和命中历史

**Files:** `app/frontend/src/{monitor-batch,monitor-overview,monitor-overview.test,monitor-report,alert-model,alert-view,alert-view.test,main}.ts`、`monitor-batch.css`、`README.md`、`docs/features.md`。
**Why:** 对多工位日志批量选择已有或内置预设，确认路径、条件和起始范围后统一校验，各自独立统计。只处理仍可用的未配置面板，保留已有提醒、旧命中和未应用条件。预设被改动或用户取消时不执行，默认不保存恢复关联，显式勾选才合并写入。
**验证:** `npm --prefix app/frontend test -- src/source-positions.test.ts src/listview.test.ts src/virtualscroll.test.ts src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 227 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1086 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 9 标签实测含 436 像素窗口。为 4 份日志开启通信超时，仅 1 次条件校验。为另 2 份开启自定义全文关键词，总计命中 11 行。保留已用条件、未应用正则及已停止的 4 行旧预览。重启后仅 4 个勾选项恢复。

## 2026-12-30 — 多日志提醒按读取量分开排队，为小批量实时追加保留处理能力

**Files:** `Cargo.lock`、`app/src-tauri/{Cargo.toml,src/monitor_alert.rs}`、`crates/lumelog-core/src/alerts.rs`、`app/frontend/src/{ipc,main,alert-model,alert-view,alert-view.test,monitor-report,monitor-report.test,monitor-overview}.ts`、`docs/features.md`。
**Why:** 批量恢复全文提醒时，避免大文件同时占用大量工作线程与内存。先获取已索引前缀，再按实际后缀大小分流。长扫描并发 2 份，短任务另有 4 个名额，排队时可取消，保持原始统计范围和先到先服务。界面区分排队和扫描状态。复用现有 Tokio 锁定版本。
**验证:** `cargo test --locked -p lumelog-app --lib monitor_alert::` 7 通过，包括原始 1,000 行范围、追加 1,200 行、取消和顺序检查。`npm --prefix app/frontend test -- src/source-positions.test.ts src/listview.test.ts src/virtualscroll.test.ts src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 223 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1082 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 971 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 实测同时打开 8 份各 14,256,014 字节和 1 份小日志。观察到 2 份扫描、4 份排队，小日志追加约 212 毫秒后显示。停止 1 份、关闭 1 份并向排队日志追加 1,200 行，总计 1,208 次命中，0 异常。

## 2026-12-30 — 监控总览可按筛选范围勾选并批量暂停或恢复跟随

**Files:** `app/frontend/src/{monitor-batch,monitor-overview,monitor-overview.test,main}.ts`、`monitor-batch.css`、`README.md`、`docs/features.md`。
**Why:** 多工位对照时可核对完整路径和更新数，再暂停或恢复选中日志。固定本次候选范围，不自动加入后来命中的日志。后台暂停保留当时末行，保持提醒统计，恢复时同步清理相应更新提示。手动浏览、未完成索引和已变更状态的标签会跳过。
**验证:** `npm --prefix app/frontend test -- src/source-positions.test.ts src/listview.test.ts src/virtualscroll.test.ts src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 221 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1080 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测 436 像素布局、取消和重新勾选、6 份日志中暂停 4 份。各追加 301 行后后台标签仍定位第 602 行，单独恢复 1 份再恢复其余 3 份，手动浏览保留第 197 行，重新打开后每份仍命中 2 行。

## 2026-12-30 — 后台日志追加保留阅读位置，恢复到末尾附近也不自动解除暂停

**Files:** `app/frontend/src/main.ts`、`source-positions.ts`、`source-positions.test.ts`、`docs/features.md`。
**Why:** 后台标签在首次激活之前收到新增行，原来的待恢复位置会被当成过期查找结果清除。按变更类型保留追加前的阅读位置并清除旧查询，绘制前复核活动标签和索引，程序滚动不再误判为用户回到底部。明确继续跟随时丢弃旧定位。
**验证:** `npm --prefix app/frontend test -- src/source-positions.test.ts src/listview.test.ts src/virtualscroll.test.ts src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 219 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1078 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 三标签各 600 行。改前靠近尾部的暂停标签自行跟随，后台两个标签收到追加后都回到首行。改后重开保留暂停，后台追加后分别定位第 290 行与第 210 行，新增一行可定位第 601 行，End 正常恢复跟随。

## 2026-12-30 — 会话优先保存勾选提醒的日志，超限与写入失败时明确提示

**Files:** `app/frontend/src/{session,alert-view}.ts` 及对应测试、`alert-binding.ts`、`main.ts`、`docs/features.md`。
**Why:** 超过 50 份文档后切换活动标签可能挤掉已勾选的预设。保留当前文档，优先安排有效的提醒恢复项，再按标签顺序补齐。位置不足或写入失败时，在标签、总览和面板显示未保存，保存成功自动清除。校验新条件期间的预设删除或改名也会在校验结束后核对。
**验证:** 改前 `npm --prefix app/frontend test -- src/alert-view.test.ts src/session.test.ts` 复现两项失败。`npm --prefix app/frontend test -- src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 196 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1074 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测 52 份日志、50 份提醒和会话上限，挤出一份后总览显示 1 份异常。模拟存储写入失败并恢复后告警消失，移除一份关联再重启，按顺序恢复 49 份带提醒的日志及当前文档。

## 2026-12-30 — 多日志监控总览，筛选异常、跨文件定位和导出命中预览

**Files:** `app/frontend/src/{monitor-report,monitor-overview,alert-view,keymap}.ts` 及对应测试、`monitor-overview.css`、`alert-model.ts`、`main.ts`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 同时监控多份日志时可以按异常、更新和命中情况筛选，快速定位原文。总览只读内存中的状态，可固定当前画面并保持后台监控，刷新时保留所选文件，轮转后拒绝旧预览。复制统计省略条件与日志内容，导出 TSV 携带完整路径，复用表格公式防护和源文件保护。
**验证:** `npm --prefix app/frontend test -- src/monitor-report.test.ts src/monitor-overview.test.ts src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 192 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1070 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 968 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 三标签实测，模拟文件对话框与剪贴板，实际写入并校验跨文件 UTF-8 BOM TSV、阻止覆盖原文、固定画面后台追加、436 像素布局、跨文件定位第 403 行和第 6 行、文件失踪后由 UTF-16 切换 UTF-8 并拒绝旧预览。另运行 `cargo test --locked --release -p lumelog-core --test cli_smoke open_1gb_wall_time -- --ignored --nocapture` 通过，971,234,620 字节、16,777,217 行，打开耗时约 616 毫秒。

## 2026-12-29 — 分段写入 BOM 时修正监控编码，桌面与命令行都不漏首行

**Files:** `crates/lumelog-core/src/{doc/file,encoding/mod,bin/lumelog/watch}.rs`、`crates/lumelog-core/tests/cli_watch.rs`、`app/src-tauri/src/{commands,dto}.rs`、`app/frontend/src/{main,ipc}.ts`、`docs/features.md`、`docs/log-watch.md`。
**Why:** 先写一个字节再补齐 BOM 时，三种编码都曾漏掉第 1 行 ERROR。让核心在初始短样本没有完整行且未指定编码时复核编码，必要时按 UTF-16 重新构建首行索引与校验值。桌面首次写入原地更新，命令行以 encoding_changed 通知并保持代次，明确选择过的编码不变。
**验证:** `cargo test --locked -p lumelog-core --lib append_tests::` 16 通过，`cargo test --locked -p lumelog-core --test cli_watch` 14 通过，`cargo test --locked -p lumelog-app --lib empty_monitor_detects` 1 通过。`npm --prefix app/frontend test -- src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 180 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1058 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 968 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 逐字节写入 UTF-8 BOM、UTF-16 LE、UTF-16 BE，并验证手动 GBK 和无 BOM UTF-16 LE 的奇数尾字节。5 组均准确定位第 1 行第 1 列，暂停时继续读中文次行，未发起文档重载。`cargo build --locked --release -p lumelog-core --bin lumelog` 后分段 BOM 三组各匹配 1 行，无解码异常和文件轮转。

## 2026-12-29 — 命令行持续检查新增日志，按级别或模式输出可供脚本消费的 JSONL 事件

**Files:** `crates/lumelog-core/src/{alerts,bin/lumelog,bin/lumelog/watch}.rs`、`crates/lumelog-core/tests/cli_watch.rs`、`README.md`、`docs/features.md`、`docs/log-watch.md`。
**Why:** 台架脚本需要在故障出现时收到带原始行列号的记录。新增 `lumelog watch`，复用桌面规则，按完整行分批核验输出。可从新增、末尾 N 条或全文开始，单次模式含未换行末条。支持等待文件、暂停后恢复、轮转、匹配上限、空闲与总时限、检查退出码。输出失败立即终止，避免回放半条事件。
**验证:** `cargo test --locked -p lumelog-core --lib alerts::` 9 通过，`cargo test --locked -p lumelog-core --test cli_watch --test cli_smoke` 33 通过、1 忽略。`cargo test --locked --workspace` 964 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `cargo build --locked --release -p lumelog-core --bin lumelog` 通过。Windows 实测独占锁、文件连续失去和恢复、输出断管、240 毫秒时限最后一轮命中返回 3。272 MiB 持续写入第 8,388,609 行第 5,503 列命中。两份超过 4 GiB 的样本各检查末尾 1,000 条，分别命中 3 行与 1 行，原始行号和末行状态正确。

## 2026-12-29 — 按监控标签选择随会话恢复提醒，预设更新时保护正在运行的条件

**Files:** `app/frontend/src/{alert-binding,alert-id,alert-preset-dialog,alert-presets,alert-view,alert-view.test,main,session,session.test,statusbar,statusbar.test,tabs,tabs.test}.ts`、`README.md`、`docs/features.md`。
**Why:** 长期调试多份日志时不必重新配每个工位。只有主动选择的标签才记录预设编号，重开时按该范围重新统计，面板收起且不抢焦点。更名保留关联，停止、更改有效条件、删除或覆盖预设会取消关联。无效规则、丢失的预设和会话写入异常均有反馈。
**验证:** `npm --prefix app/frontend test -- src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts src/session.test.ts` 180 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1058 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 隔离实测 UTF-8 全文与 UTF-16 LE 仅新增标签，重载后在后台分别命中 3 和 1 行，会话不含条件原文和名称。重开关闭的标签恢复命中及更名后的预设，无效规则保留原关联。删除共同的预设后两标签都解除关联且各自继续统计到 4 行。验证预设找不到、强制会话写入失败和重启后无错误关联。

## 2026-12-29 — 本机保存和复用日志提醒预设，内置超时、总线离线和复位示例

**Files:** `app/frontend/src/{alert-model,alert-view,alert-view.test,alert-presets,alert-presets.test,alert-preset-dialog}.ts`、`app/frontend/src/alert-preset-dialog.css`、`README.md`、`docs/features.md`。
**Why:** 不同工位往往共用同一组检索条件。预设窗口可仅填入或应用并重置，支持校验后保存、重命名、确认更新和删除。只在主动保存时持久化命名规则与起始范围。重名、无效正则、存储已变化或容量不足均保留已有数据，损坏的本机预设不影响使用内置示例。
**验证:** `npm --prefix app/frontend test -- src/alert-presets.test.ts src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts` 161 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1051 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 对同一预设跨 UTF-8、UTF-16 LE 标签分别命中 2 和 3 行。实测内置示例、仅填入不重置、无效正则、重名、取消与确认更新、48 字更名、重载页面后应用、删除后继续监控，以及更改存储后拒绝旧窗口删除。436 像素窗口内 2,280 字条件预览可滚动且无整窗横向溢出。

## 2026-12-29 — 实时提醒列表复用未变化行，连续写入时保持阅读位置和键盘选择

**Files:** `app/frontend/src/{alert-model,alert-view,alert-view.test}.ts`。
**Why:** 连续追加 6 条命中会让预览列表重复创建、移除各 1,200 个节点。按稳定命中对象保留已完成的行，只处理新增、过期和补写的记录。保留焦点、滚动锚点和当前原文行。短扫描不重复播报状态，大范围扫描保留进度提示。
**验证:** `npm --prefix app/frontend test -- src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts` 152 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1042 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 使用 MutationObserver 对比同一份 354 条初始命中样本。追加 6 条仅添加、移除各 6 个预览节点，阅读位置偏移 0 像素，状态文案更新由 12 次减至 6 次。回车定位原第 354 行，Home 后回车定位最新第 360 行，清空后补写末行预览正常。

## 2026-12-29 — 补写末行时撤回失效高亮，空日志首写和轮转保留待验证规则

**Files:** `app/frontend/src/{alert-model,alert-model.test,alert-view,alert-view.test,main}.ts`、`docs/features.md`。
**Why:** 实测 `FAULT` 补成 `FAULTY` 后，正则计数已归零，原文仍有错误高亮。现在按原始定位对象核对命中范围与可见片段，失效后只清除本次提醒的标记。停止后旧末行有更新时仍可定位行号。区分空文件首写与轮转，保留校验中的新条件和等待索引期间的实际范围，避免首批记录遗漏。
**验证:** `npm --prefix app/frontend test -- src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts src/recordview.test.ts src/navigation.test.ts` 149 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1039 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测第 61 行与后台第 62 行补写后，命中计数和高亮同步撤回。空日志首写不再提示轮转。停止后补写的末行只定位到行，上方已完成的 ERROR 仍精确高亮，清空后标记消失。

## 2026-12-29 — 按标签跟踪日志实时提醒，复查补写末行并定位或导出命中

**Files:** `crates/lumelog-core/src/{alerts,lib,doc/records,doc/source,fif,fif/matcher}.rs`、`app/src-tauri/src/{lib,menu,monitor_alert}.rs`、`app/frontend/src/{alert-model,alert-model.test,alert-view,alert-view.test,ipc,ipc-doc.test,keymap,keymap.test,main,statusbar,statusbar.test,tabs,tabs.test}.ts`、`app/frontend/src/{alert-view,styles}.css`、`README.md`、`docs/features.md`。
**Why:** 多份台架日志同时写入时，单靠盯着底部容易错过故障。每个监控标签可分别用文字、正则或错误等级检查新增、末尾 1,000 行或全文。流式处理索引已确认的记录，允许写入期间继续追加，复查末行并撤回失效命中。累计行数与最近 200 条预览分开保存，支持暂停定位、清空、停止、重试、复制和导出 TSV。
**验证:** `cargo test --locked -p lumelog-core --lib alerts::` 6 通过，`cargo test --locked -p lumelog-app --lib monitor_alert::` 4 通过。`npm --prefix app/frontend test -- src/alert-model.test.ts src/alert-view.test.ts src/ipc-doc.test.ts src/monitor.test.ts src/monitor-poll.test.ts src/keymap.test.ts src/menu-contract.test.ts src/tabs.test.ts src/statusbar.test.ts src/listview-dom.test.ts` 126 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1032 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 948 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离实测两份 UTF-8 与 UTF-16 LE 日志，各自统计 243 和 2 行，预览上限 200。验证末行分段命中和撤回、无效正则保留旧规则、后台跟踪、轮转、空文件首写、停止 272 MiB 全文扫描后重查末尾恰好 1,000 行、436 像素窄窗第 8,388,609 行定位、UTF-16 第 5,501 列完整行跳转及 TSV 公式防护、已打开日志覆盖拦截。

## 2026-12-29 — 持续写入的日志不必等关闭才刷新，轮转和短暂占用时自动重试

**Files:** `crates/lumelog-core/src/doc/file.rs`、`app/src-tauri/src/{monitor,lib}.rs`、`app/frontend/src/{main,monitor-poll,monitor-poll.test,ipc,ipc-doc.test,statusbar,statusbar.test,tabs}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** Windows 实测持续持有写入句柄时，新增的 34 行等 5 秒仍不可见。为主动监控的文件增加约 1.2 秒一次的批量身份、大小和时间检查，避开索引和正在读写的文档，静止时不扫描文件内容。与系统通知串行处理同一标签，丢弃过期结果。短暂缺失或占用显示不同提示并保留暂停位置。时间戳延迟变动时，小日志完整内容核对一致即可保留统计。
**验证:** `cargo test --locked -p lumelog-core --lib append_tests::` 13 通过，`cargo test --locked -p lumelog-app --lib monitor::tests::` 2 通过。`npm --prefix app/frontend test -- src/monitor.test.ts src/monitor-poll.test.ts src/document-events.test.ts src/ipc-doc.test.ts src/reload-flow.test.ts src/statusbar.test.ts src/tabs.test.ts src/listview-dom.test.ts src/session.test.ts` 119 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1015 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 938 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离窗口 UTF-16 LE 文件持续持有写入句柄，三批各 34 行均在 1 秒内可见，关闭时未重载。模拟丢弃 6 次系统通知及一次追加读取失败，验证暂停计数、手动浏览和后台跟随，独占锁释放后同路径新文件仅重载一次。静止两轮没有触发尾部读取，关闭或结束所有监控后检查停止。

## 2026-12-29 — 监控暂停时累计新增行与字节，可定位首处更新并继续阅读

**Files:** `app/frontend/src/{main,monitor,monitor.test,listview,listview-dom.test}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** 回到底部会跳过暂停期间的第一批变化。现按标签从原末行累计追加量，补写未换行的内容也能定位。点击计数或使用命令面板选中首处更新，少于一屏时也保留暂停。按 End 或回到底部恢复，轮转重置统计。控件置于日志列表所在区域，后台与监控追加不再刷出全局提示。
**验证:** `npm --prefix app/frontend test -- src/monitor.test.ts src/session.test.ts src/statusbar.test.ts src/listview.test.ts src/navigation.test.ts src/tabs.test.ts src/virtualscroll.test.ts src/listview-dom.test.ts` 98 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1008 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 隔离窗口用 UTF-8 和 UTF-16 LE 两个标签分别追加 99 行和 5 行，确认补写未换行末行的 7 字节提示、切换标签独立计数、点击和命令面板分别定位第 801 行和第 257 行、定位后保留暂停、Ctrl+End 恢复、轮转清空统计。436 像素宽时两个操作均可见。

## 2026-12-29 — 任意大小的日志可多选开启实时监控，支持暂停、轮转和返回编辑

**Files:** `crates/lumelog-core/src/doc/file.rs`、`app/src-tauri/src/{commands,dto,menu}.rs`、`app/frontend/src/{monitor,monitor.test,editor,inspector-details,inspector-details.test,ipc,ipc-doc.test,keymap,keymap.test,main,reload-flow,reload-flow.test,session,statusbar,statusbar.test}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** 小日志和空文件以前只能整份载入编辑器，无法持续跟随。工控工具、命令面板和标签右键现可将日志直接送入只读列表，后台索引并增量跟随。支持上滚暂停、回到底部、轮转、重开和会话恢复，结束时按当前大小返回编辑或保留只读。保护脏文档，清空撤销历史前提示，空文件首次写入重新识别编码，小文件同大小同时间改写核对完整内容。
**验证:** `cargo test --locked -p lumelog-app --lib tail_tests::` 4 通过，`cargo test --locked -p lumelog-core --lib try_append` 7 通过。`npm --prefix app/frontend test -- src/monitor.test.ts src/session.test.ts src/reload-flow.test.ts src/statusbar.test.ts src/listview.test.ts src/keymap.test.ts src/tabs.test.ts src/ipc-doc.test.ts src/editor.test.ts src/inspector-details.test.ts src/menu-contract.test.ts` 161 通过，`vitest run --maxWorkers=3 --minWorkers=1` 1004 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 934 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离窗口多选空文件和 800 行日志，验证 UTF-16 LE 首次写入、两种编码追加、末行补齐、上滚暂停后刷新、恢复跟随、改名轮转、同时间同大小中段改写、Ctrl+Shift+T 重开、回到编辑恢复 JSON 语法及未保存输入保护。436 像素宽窗口无横向溢出。272 MiB 日志跟随至第 8,388,609 行，结束后保留只读及位置。

## 2026-12-29 — 重载被新输入或分块错误打断时恢复原文档版本，保留磁盘冲突检查

**Files:** `app/src-tauri/src/{state,commands,lib}.rs`、`app/frontend/src/{main,ipc,reload-flow,reload-flow.test}.ts`、`docs/features.md`。
**Why:** 重载时后台先切换了版本，前端因新输入放弃安装后，使用原版本发起分析和对比磁盘一直报失效。现在按版本保留上一份文件句柄、索引及编码，完整交付才释放，失败时回退，拒绝过期确认和覆盖后续保存。切换编码期间合并新通知，确认返回前新增编辑的恢复计时器继续有效。
**验证:** `cargo test --locked -p lumelog-app --lib reload` 17 通过。`npm --prefix app/frontend test -- src/reload-flow.test.ts src/document-events.test.ts src/ipc-doc.test.ts src/compare.test.ts src/save-flow.test.ts src/recovery.test.ts src/editor.test.ts src/tabs.test.ts` 124 通过，`vitest run --maxWorkers=3 --minWorkers=1` 996 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 931 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离窗口延迟重载响应后输入，修复前对比一直报版本变化，修复后正确显示两行差异，保存提示外部冲突且取消后原文件未变。模拟 20,037 行文件第二块失败时保留旧内容，下一次外改可重载。延迟确认期间新输入写入独立恢复副本，不覆盖既有同名副本。保存、撤销、再保存的字节一致。

## 2026-12-29 — 按启动目录解析文件路径，排队接收单实例转交并在刷新后补读

**Files:** `app/src-tauri/src/{launch,lib}.rs`、`app/frontend/src/{launch,launch.test,ipc,main}.ts`、`docs/features.md`、`docs/specs/2026-10-31-file-assoc-design.md`。
**Why:** 第二个进程从另一个目录打开文件时会找错目标，首次启动参数每次刷新都会重放，监听未就绪时后续请求还可能丢失。按发起目录解析相对路径，支持 `--`，按到达顺序保存批次，窗口订阅后拉取并在处理完成时确认，恢复会话间优先接收新请求。重新启动应用时还原已最小化的主窗口。
**验证:** `cargo test --locked -p lumelog-app --lib launch::` 6 通过。`npm --prefix app/frontend test -- src/launch.test.ts src/session.test.ts src/ipc-doc.test.ts src/tabs.test.ts src/document-events.test.ts` 62 通过，`vitest run --maxWorkers=3 --minWorkers=1` 985 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 928 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离实例用两个工作目录复现并修复相对路径报错。在监听前和延迟打开期间从真实次进程送入 3 批共 8 个请求并刷新，依次处理 7 个有效文件、1 个缺失路径和原会话 5 项。中文空格、短横线文件名、同名切换、关闭后刷新、启动期间输入焦点与后台恢复间优先处理后续请求均符合预期。

## 2026-12-29 — 窗口刷新时释放旧文档、目录监听和 DBC、MF4、办公文档会话

**Files:** `app/src-tauri/src/{workspace,lib,commands,dbc_browser,watch}.rs`、`app/frontend/src/{main,ipc,ipc-doc.test}.ts`、`docs/features.md`。
**Why:** WebView 刷新后旧标签失去接收器，原来的文档、索引和数据库仍由进程持有，查看器还会耗尽 4 个名额。每个窗口按页面代次登记资源，正常关闭和刷新共用释放逻辑，过期的异步打开回滚，另存为与关闭交错时按实际登记的路径平衡监听。MF4 和办公文件打开移出主线程，保留已写入的恢复副本。
**验证:** `cargo test --locked -p lumelog-app --lib workspace::` 4 通过。`npm --prefix app/frontend test -- src/ipc-doc.test.ts src/ipc.test.ts src/session.test.ts src/tabs.test.ts src/document-events.test.ts src/recovery.test.ts` 92 通过，`vitest run --maxWorkers=3 --minWorkers=1` 978 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 923 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离窗口连续 6 轮打开 272 MiB 日志、草稿、DBC、MF4 和 DOCX 后刷新，后台始终回到当前 1 份文档，旧编号和旧页面创建请求均失效。中文及表情草稿从横幅恢复后仍标为未保存。再刷新 3 次后保存、撤销、回写逐字节一致，外部修改自动加载及脏文档提示正常。

## 2026-12-29 — 按文档和版本分发磁盘通知，避免旧快照触发误重载

**Files:** `app/src-tauri/src/watch.rs`、`app/frontend/src/{document-events,document-events.test,ipc,main}.ts`、`docs/features.md`。
**Why:** 同一路径存在多份后台快照时，按路径广播会让刚保存的标签也重新载入，丢失撤销记录。监听按文档分别核对并携带编号、原路径和磁盘版本。前端在挂载、写入和重载期间合并通知，结束后核对所属标签，忽略过期或已关闭的版本。
**验证:** `cargo test --locked -p lumelog-app --lib watch::` 14 通过。`npm --prefix app/frontend test -- src/document-events.test.ts src/ipc.test.ts src/tabs.test.ts src/compare.test.ts src/save-flow.test.ts src/save-dialog.test.ts src/session.test.ts src/navigation.test.ts src/editor.test.ts` 136 通过，`vitest run --maxWorkers=3 --minWorkers=1` 977 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 919 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离测试连续重载三次，同一路径存在 4 份后台快照。编辑保存后等待超过监听间隔再撤销并回写，磁盘字节一致。外部修改干净文件自动载入，存在本地编辑时显示冲突且保留输入。

## 2026-12-29 — 启动先显示目标文档，后台恢复其余标签并让保存优先

**Files:** `app/frontend/src/{main,session,session.test,tabs,tabs.test,menu-contract.test}.ts`、`README.md`、`docs/features.md`。
**Why:** 启动逐一激活旧标签会覆盖用户刚选的文档，加载时按保存还可能无响应。优先读取启动参数或上次活动文件，后台按原位置插入其余标签，保留手动编码、位置和焦点，避免半途写入会话。正在恢复的文件读完后先处理排队的保存、全部保存和关标签。菜单契约测试直接按函数边界取分发代码。
**验证:** `npm --prefix app/frontend test -- src/session.test.ts src/tabs.test.ts src/menu-contract.test.ts src/navigation.test.ts src/save-flow.test.ts src/save-dialog.test.ts src/drafts.test.ts src/startpage.test.ts src/ipc.test.ts src/editor.test.ts` 136 通过，`vitest run --maxWorkers=3 --minWorkers=1` 972 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 隔离环境对 8 个文件逐一延迟打开，复现并修正手动切换后被抢回和 Ctrl+S 丢失。核对三个启动参数、一个缺失文件、标签次序、命令面板焦点、输入草稿、两标签 Ctrl+Alt+S 和新文件保存后撤销回写。无 BOM UTF-16 BE 恢复第 260 行第 3 列和 JSON，272 MiB 只读文件第 310 行位于视口顶部。多次热重载保留旧后台文档时另发现同路径监听误报，单独跟进。

## 2026-12-29 — 桌面端按整份 DBC 检查信号越界，支持分页、回查和独立导出

**Files:** `app/frontend/src/{can-regex-dialog,can-timing,can-timing-form,can-timing-grid,can-timing-model,can-timing-report,can-report-pages,can-signal-report,can-signal-report-grid,can-signal-report-model,can-signal-report.test,keymap,main}.ts`、`app/frontend/src/can-timing.css`、`app/src-tauri/src/{commands,dbc_browser,dbc_browser/checks,dbc_browser/trial,dbc_browser/trial/edit,menu,state}.rs`、`app/src-tauri/src/can_timing/{events,mod,rows,scan,spool,tests,tests/limit_checks,signals/mod,signals/records,signals/rows}.rs`、`README.md`、`docs/features.md`。
**Why:** 无需预先把大日志解码到报文面板，直接扫描当前文档、草稿、选区或独立 BLF。复用周期报告的来源校验、可取消扫描、临时文件索引和两阶段导出。可搜信号和报文、分组排序、按方向和时钟筛选、从原文返回、按单个信号复查。保留原始整数、微秒和定义位置，导出前核对导入的 DBC 并保护其文件和硬链接。
**验证:** `cargo test --locked -p lumelog-app --lib can_timing::` 10 通过。`npm --prefix app/frontend test -- src/can-signal-report.test.ts src/can-timing.test.ts src/can-limits.test.ts src/can-regex.test.ts src/can-regex-dialog.test.ts src/canfilter.test.ts src/dbc-model.test.ts src/ipc.test.ts src/keymap.test.ts src/menu-contract.test.ts` 122 通过，`vitest run --maxWorkers=3 --minWorkers=1` 966 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 918 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。修正扩展帧测试使用的 DBC 定义和旧版 TypeScript 目标不支持的测试 API 后重跑通过。Windows WebView2 实测在解码 8,192 帧时停止再重查。65,536 帧文本、8,388,608 帧文本、1,200,000 帧 BLF 分别导出 1,024、131,072 和 9,375 段，三份 CSV 均与命令行逐字节一致。核对 435 像素窄窗、组合条件、复制、从第 328 页定位第 8,388,528 行并返回、单信号复查、导入新 DBC 和编辑后关闭旧报告、旧周期检查最后一页。

## 2026-12-29 — 命令行流式检查整份 DBC 的物理值越界段

**Files:** `crates/lumelog-can/src/{limits,limits/series,limits/report,dbc,decode,lib,timing}.rs`、`crates/lumelog-can/src/bin/{lumelog-can,limits/mod,selection/mod,timing/mod}.rs`、`crates/lumelog-can/tests/{limits.rs,data/limits.dbc}`、`README.md`、`docs/features.md`。
**Why:** 多 GB 日志需要直接查多个信号，逐个载入趋势图成本高。新增 `lumelog-can limits`，按通道、ID、格式、类型和定义序号保留当前段，区分复用未激活、短帧、无效选择器与非有限读数。支持声明或自定义限值、连续帧数、跨度、最大间隔、原始行范围、JSONL / CSV 及批处理状态。无需逐帧复制名称或查枚举。
**验证:** `cargo test --locked -p lumelog-can --test limits --test timing --test cli_can` 31 通过，含同 ID 多定义、自定义限值、时间断点、浮点、文件尾部和精确原始值。`cargo test --locked --workspace` 914 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo build --locked -p lumelog-can --release --bin lumelog-can` 通过。Windows 发布版读取 272 MiB、8,388,608 帧 candump 并导出 131,072 段 CSV 用时 3.32 秒，另读 120 万帧 BLF 导出 9,375 段 JSONL 用时 0.19 秒。独立脚本逐项核对共 140,447 段的首末、极值位置、帧数、原始值及跨度通过。

## 2026-12-29 — 从外部修改提醒或保存冲突直接对比磁盘、勾选合并

**Files:** `crates/lumelog-core/src/doc/{file,source}.rs`、`app/src-tauri/src/{compare,compare/tests,lib}.rs`、`app/frontend/src/{main,ipc,compare-model,compare-view,compare.test,save-dialog,save-dialog.test,save-flow,save-flow.test}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** 对比原先复用打开时的文件状态，冲突时读不到最新版本。按原编码独立读取，磁盘侧只作来源，不更新保存基准。确认合并后再次核对，延迟通知与已查看内容相同时保留勾选，变化时关闭旧确认框。可编辑范围内的磁盘版本核对完整内容，狭窄窗口的操作按钮可换行。
**验证:** `cargo test --locked -p lumelog-app --lib compare::` 11 通过。`npm --prefix app/frontend test -- src/compare-edit.test.ts src/save-dialog.test.ts src/save-flow.test.ts src/save-loss.test.ts src/ipc.test.ts src/tabs.test.ts src/navigation.test.ts src/editor.test.ts src/compare.test.ts src/menu-contract.test.ts` 134 通过，`vitest run --maxWorkers=3 --minWorkers=1` 958 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 902 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。修正模拟文档变化的时机和 jsdom 缺少测量 API 后重跑通过。Windows WebView2 实测提示条、保存冲突两入口，435 像素窄窗、4 处差异只合并第 2 和第 4 处、撤销重做、复制差异、保存仍提示冲突。确认时同大小、同时间改写中段，无论马上点击还是等待监听都阻止过期合并。BOM 冲突、无效编码与文件移走可重新对比，磁盘内容和未选段落保留。

## 2026-12-29 — 外部改写按文件分别通知，核对内容并保留编辑焦点

**Files:** `crates/lumelog-core/src/doc/{file,source,output}.rs`、`app/src-tauri/src/{state,watch}.rs`、`app/frontend/src/main.ts`、`README.md`、`docs/features.md`。
**Why:** 大小和时间相同的改写会被忽略，持续写入还会推迟其他标签刷新。分别按路径合并通知，识别 Windows 路径差异并忽略读访问，锁外核对已索引可编辑文件的完整内容，丢弃保存或关闭前的旧结果。提示条收到重复通知保留按钮，保留修改后焦点回到编辑器。
**验证:** `cargo test --locked -p lumelog-app --lib watch::` 13 通过。`npm --prefix app/frontend test -- src/save-dialog.test.ts src/save-flow.test.ts src/save-loss.test.ts src/ipc.test.ts src/tabs.test.ts src/navigation.test.ts src/editor.test.ts src/compare.test.ts src/menu-contract.test.ts` 120 通过，`vitest run --maxWorkers=3 --minWorkers=1` 951 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 898 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 在一个文件连续写入约 2.6 秒期间，另一文件只改中部并还原时间，约 0.61–0.65 秒自动刷新。未保存时提示保留两边内容，点保留后可继续输入。初测重做焦点落到页面背景，修复后重测重复通知、输入、强制保存前后的撤销和重做通过。

## 2026-12-29 — 普通保存核对可编辑文件完整内容，识别恢复修改时间的中部改写

**Files:** `crates/lumelog-core/src/doc/{file,output,save}.rs`、`crates/lumelog-core/Cargo.toml`、`Cargo.lock`、`README.md`、`docs/features.md`。
**Why:** 已复现 300,017 字节文件仅改中部一个字节并恢复原时间，普通保存误报无冲突。建索引时对编辑范围内原始字节同步算摘要，追加时更新，重解码保留。保存核对打开时基准，已有目标还在替换前复核。复用工作区已有 sha2，超大只读日志不加全文件校验成本。
**验证:** `cargo test --locked -p lumelog-core --lib ordinary_save_keeps_a_middle_edit` 修复前失败，修复后 `cargo test --locked -p lumelog-core --lib doc::` 96 通过，`cargo test --locked --workspace` 894 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 复现同时间同长度中部改写，验证冲突取消、再次改写使确认失效、重新确认和后续普通保存，无临时文件残留。`cargo build --release --locked -p lumelog-core --lib` 后本机合成 200 MiB 文件两次打开 214–237 ms、保存 862–995 ms，回读字节一致。

## 2026-12-29 — 趋势图检查 DBC 原始整数和字节位段计数器连续性

**Files:** `app/frontend/src/{can-counter,can-counter-view,can-counter-export,can-counter.test,can-report-grid,can-limit-dbc,can-limit-list,can-trace,can-trace-lane,can-trace-data,can-trace.test,can-trace-export.test}.ts`、`can-counter.css`、`can-limit-list.css` → `can-report-grid.css`、`README.md`、`docs/features.md`。
**Why:** 看波形难以分辨正常回绕、复位、重复和缺值。检查精确 64 位整数与字节位段，允许非零起始值、模数、正负步长与最大间隔。按类型筛选后可对照前后帧、放大或回跳原文及 BLF，分批导出条件和证据。单圈跳过值数仅供核对，不能直接推断丢帧。抽出共用的键盘分页表格。
**验证:** `npm --prefix app/frontend test -- src/can-counter.test.ts src/can-compare.test.ts src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 142 通过，`vitest run --maxWorkers=3 --minWorkers=1` 951 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 从 5 万帧逐行核对整字节 194 次回绕 CSV、低 4 位 3,100 次回绕 TSV 及 25 个缺值，时间中断 49,950 次，双帧对照和第 99,997 行定位。BLF 高 4 位 1,875 次重复、低 4 位 124 次回绕，第 1,985 帧回跳。64 位有符号及无符号 DBC 验证时间倒退、跳号、重复和 20 位十进制值复制/导出，检查 320 像素窄屏。

## 2026-12-29 — 趋势图按超限幅度、极值、跨度和帧数排查越界段

**Files:** `app/frontend/src/{can-limit-order,can-limit-list,can-limit-view,can-limit-export,can-limits.test,can-trace,can-trace.test,can-trace-export.test}.ts`、`can-limit-list.css`、`README.md`、`docs/features.md`。
**Why:** 逐段跳转难以找到最严重的异常。新增可按方向和时间有效性筛选的分页列表，分块排序可中止，时长缺失单列。按原段号回看双图、跳到原始行或 BLF 帧，复制本页或按列表顺序导出全部匹配段，原有单段和全表格式不变。
**验证:** `npm --prefix app/frontend test -- src/can-compare.test.ts src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 131 通过，`vitest run --maxWorkers=3 --minWorkers=1` 940 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 对 5 万帧逐段核对 78 段 CSV 及筛选后 39 段 TSV，38,681 段快速换序后准确定位第 54,365 行。验证 320 像素宽窗口、双图放大、分页键、Esc、复制本页。2,000 帧 BLF 核对 7 段倒序导出及第 1,792 帧回跳。

## 2026-12-29 — 报文表可固定基准、对照任意两帧并带入 DBC 试算

**Files:** `app/frontend/src/{main,canpanel,canpanel.test,can-compare,can-compare.test,dbc-browser,dbc-browser.test,dbc-trial,dbc-trial-bits,dbc-byte-diff.test}.ts`、`can-compare.css`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 同组相邻帧提示无法跨筛选核对两次采样。新增 P 固定和 C 对照，支持同组上一帧、交换、时间差、字节异或、翻转位、缺失字节和 TSV。按来源和解析批次管理基准，同 ID、格式及定义可把两帧带入离线信号对照。
**验证:** `npm --prefix app/frontend test -- src/can-compare.test.ts src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 124 通过，`vitest run --maxWorkers=3 --minWorkers=1` 933 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 验证键盘、右键、同 ID 标准和扩展帧隔离、交换、跨筛选基准、BLF 第 4/5 帧与 DBC 读数 3 → 4。无 DBC 核对 64 字节 FD 中的第 511、504 位和标志、零字节数据帧、远程请求帧、320 像素宽窗口及 28 列 TSV。

## 2026-12-29 — 离线试算新增信号前后对照和可取消的跨页复制

**Files:** `app/src-tauri/src/{dbc_browser/trial,lib}.rs`、`app/frontend/src/{dbc-trial,dbc-trial-bits,dbc-trial-compare,dbc-trial-model,dbc-trial.test}.ts`、`dbc-trial.css`、`README.md`、`docs/features.md`。
**Why:** 需要确认换载荷后哪些信号受影响。按声明位置和原始位核对两侧，区分实际值变化、读数增减和不可用原因类别变化，忽略持续未激活的分支。只解码当前页，复制全部匹配按声明位置继续读取，保留基准和当前位模式。取消、更改条件或另一次复制均终止旧任务。
**验证:** `cargo test --locked -p lumelog-app --lib dbc_browser::` 16 通过。`npm --prefix app/frontend test -- src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 117 通过，`vitest run --maxWorkers=3 --minWorkers=1` 926 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 890 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 用 65 个复用信号核对双页、同名分支和短帧，12,013 条定义验证取消后剪贴板未写，跨页复制逐行核对全部 24 列结构、序号、值及载荷。自定基准后隔位翻转得到预期的 6,007 个变化信号。

## 2026-12-29 — DBC 试算可按枚举标签选值和预览边界，标出无法编码的代码

**Files:** `crates/lumelog-can/src/dbc/check.rs`、`app/src-tauri/src/dbc_browser.rs`、`app/frontend/src/{can-limit-dbc,dbc-detail,dbc-model,dbc-trial,dbc-trial-model,dbc-trial-edit,dbc-trial.test}.ts`、`dbc-trial.css`、`README.md`、`docs/features.md`。
**Why:** 绕开手抄状态代码和 64 位极值时的精度损失。定义与试算共用分页枚举和可表示性检查。选择后核对回读代码和文本再开放应用。物理值预设与趋势图共用声明范围校验，原始值和位模式可直接预览两端边界。
**验证:** `cargo test --locked -p lumelog-app --lib dbc_browser::` 14 通过。`npm --prefix app/frontend test -- src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 113 通过，`vitest run --maxWorkers=3 --minWorkers=1` 922 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 888 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 从 BLF 带入载荷，验证 10,002 项枚举分页、快速查询、u64 最大值、同名与空标签、320 像素宽窗口，f32 拒绝 16777217 并准确回读 16777218，核对负零和全 1 位模式。

## 2026-12-29 — DBC 离线试算可逐位翻转、设立比较基准和复制字节差异

**Files:** `app/frontend/src/{dbc-trial,dbc-trial-bits,dbc-byte-diff,dbc-byte-diff.test}.ts`、`dbc-trial.css`、`README.md`、`docs/features.md`。
**Why:** 排查跨字节标志和选择器时需要知道改了哪些位。点击载荷字节即可对照基准、查看 DBC 位号和原始值位号，支持方向键、翻转、赋值、撤销、恢复和逐处跳转。差异表保留异或掩码，新增、缺少的字节不按零值处理。
**验证:** `npm --prefix app/frontend test -- src/dbc-byte-diff.test.ts src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 109 通过，`vitest run --maxWorkers=3 --minWorkers=1` 918 通过，`npm --prefix app/frontend run build` 通过。逐一核对 65,536 个字节对。Windows WebView2 验证原帧与自定基准、空载荷和 64 字节 FD、320 像素宽下第 511 位操作及焦点、快捷键和 TSV。BLF 第 4 帧验证翻转 Motorola 符号位令旧预览失效、回读 -0.0，再应用 -12.5，变化位为 70、64、78、75。

## 2026-12-29 — 离线试算支持按信号改值，预览回读、字节和复用变化并撤销重做

**Files:** `crates/lumelog-can/src/{encode,lib}.rs`、`crates/lumelog-can/tests/bitorder_golden.rs`、`app/src-tauri/src/{dbc_browser/trial,dbc_browser/trial/edit,lib}.rs`、`app/frontend/src/{dbc-trial,dbc-trial-edit,dbc-trial-model,dbc-trial.test}.ts`、`dbc-trial.css`、`README.md`、`docs/features.md`。
**Why:** 试验某个物理量或复用分支时，手工计算符号、比例和跨字节位序容易改错邻位。新增单信号内存编码与回读，按物理值、原始值或位模式预览，列出量化、声明范围和关联信号变化。应用前核对当前输入和定义，未激活、短帧、位宽溢出禁止写入。保留本次试算内 50 步历史。
**验证:** `cargo test --locked -p lumelog-can --lib --test bitorder_golden` 42+4 通过，覆盖 512 个起始位、64 种位宽、两种位序与 cantools 样本回写。`cargo test --locked -p lumelog-app --lib dbc_browser::` 13 通过。`npm --prefix app/frontend test -- src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 104 通过，`vitest run --maxWorkers=3 --minWorkers=1` 913 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 887 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 验证 8.12 rpm 回读 8、修改输入或行后失效、切换复用分支、撤销和重做、320 像素宽预览。BLF 第 4 帧核对 u64 最大值、枚举 Top、0x7FC00001 NaN、Motorola -12.5 并恢复原帧。

## 2026-12-29 — DBC 浏览器新增离线载荷试算和未解码原因，支持从文本报文及 BLF 带入原帧

**Files:** `crates/lumelog-can/src/decode.rs`、`app/src-tauri/src/{dbc_browser,dbc_browser/trial,dto,lib}.rs`、`app/frontend/src/{main,dbc-browser,dbc-trial,dbc-trial-model,dbc-trial.test}.ts`、`dbc-trial.css`、`README.md`、`docs/features.md`。
**Why:** 确认信号为何缺失或手头只有一串 HEX 时需要逐条对照 DBC。试算与日志解码共用复用判断和数值计算，显示选择器、短帧等原因，按信号序号定位、标记所占字节和掩码，可复制本页 TSV、HEX 和 candump 数据帧。每个报文保留一份内存草稿，关闭浏览器清空。
**验证:** `cargo test --locked -p lumelog-can --lib` 37 通过，`cargo test --locked -p lumelog-app --lib dbc_browser::` 9 通过。修正大整数提示的初始化顺序后，`npm --prefix app/frontend test -- src/dbc-trial.test.ts src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 99 通过，`vitest run --maxWorkers=3 --minWorkers=1` 908 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 877 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 用 65 个信号的 DBC 验证翻页、选择器切换、短帧补齐、快速输入、64 字节 FD、拒绝 65 字节、复制与恢复原帧。BLF 第 4 帧试算核对 18446744073709551615 枚举、双精度提示及 Motorola 浮点无穷和 -12.5。

## 2026-12-29 — 从 CAN 报文和复用信号直达 DBC 定义，越界检查按需填入声明限值

**Files:** `app/frontend/src/{main,canpanel,canpanel.test,can-trace,can-trace.test,can-trace-data,can-limit-view,can-limit-dbc,dbc-model,dbc-model.test,dbc-browser,dbc-browser.test}.ts`、`can-trace.css`、`README.md`、`docs/features.md`。
**Why:** 手工按名称查找容易混淆同名复用分支、标准帧与扩展帧。按解码时的匹配顺序和定义序号打开对应页，保留来源帧格式。仅展开越界检查时读取声明，核对名称、单位、范围和精度后由用户决定是否替换上下限，避免在每一帧上重复传输元数据。
**验证:** `npm --prefix app/frontend test -- src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts src/dbc-model.test.ts src/dbc-browser.test.ts` 92 通过，`vitest run --maxWorkers=3 --minWorkers=1` 901 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 解析 4 个 DBC 报文、7 帧混合日志，从同名 Speed m1 定位到第 2 页定义 65，填入第 68 行的 -.2500 和 2.50e0 后保留帧数条件。另核对同名 m0、同 ID 扩展帧、相同限值提示、反向限值拦截和低 ID 未标扩展筛选回到原帧。

## 2026-12-29 — CAN 越界检查按连续帧数、时间跨度和最大帧间隔筛选

**Files:** `app/frontend/src/{can-limits,can-limits.test,can-limit-view,can-limit-export,can-trace,can-trace.test,can-trace-export.test}.ts`、`can-trace.css`、`README.md`、`docs/features.md`。
**Why:** 同方向的瞬时尖峰和停采前后的两次超限容易被误判为持续故障。可限定相邻帧间隔，先断段，再按帧数和首末时间差保留完整段。分开统计排除帧数、段数及时间不可用的段。跳转、最长段、复制和导出共用筛选结果，设置条件时附带条件列。
**验证:** 改前 4 项筛选回归测试失败，改后 `npm --prefix app/frontend test -- src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts` 70 通过，`vitest run --maxWorkers=3 --minWorkers=1` 895 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 解析 100,003 帧日志，选中组 50,000 帧中 78 段筛至 17 段、35,034 帧。独立脚本逐段对照 CSV 起止行、时间、方向、极值和条件，核对最长段复制及定位。改为 0.5 ms 最大间隔时断开 38,603 次。2,000 帧 BLF 的 7 段 TSV 起止帧号全部匹配，定位到第 1,792 帧。

## 2026-12-29 — 中止合并按清单恢复文件，保留无关改动和暂存后的编辑

**Files:** `app/frontend/src/{gitpanel,gitpanel.test,git-abort,save-dialog,ipc}.ts`、`styles.css`、`app/src-tauri/src/{commands,lib,gitinfo,gitinfo/paths,gitinfo/paths/abort,gitinfo/abort_tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 全仓硬重置会丢弃无关修改。根据冲突和合并来源改过的暂存路径列出删除、恢复 HEAD、仅还原索引三类影响，支持分页筛选和键盘核对，明确同路径手工修改风险。确认前后核对未保存编辑、磁盘全文、分支、合并来源及索引，文件替换失败时尝试回滚，保留未能还原的备份。自动储藏或未列全时停止。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::` 63 通过，覆盖中途创建自动储藏、锁文件回滚、同长度同时间改写、部分暂存、硬链接和空清单。`npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts src/save-dialog.test.ts` 78 通过，`vitest run --maxWorkers=3 --minWorkers=1` 889 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 873 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离仓库验证 84 项变更。取消及确认前另行改写后，磁盘和索引保持不变。再次确认时筛选仅显示 1 项，实际移除 75 项、恢复 3 项、仅还原索引 1 项，HEAD、5 项无关变更和后续编辑保持不变。验证 Tab、Esc、翻页和 320×450 窄窗布局。

## 2026-12-29 — 按分支和合并来源保留提交草稿，提交前复核合并父提交及暂存内容

**Files:** `app/frontend/src/{gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`app/src-tauri/src/{commands,gitinfo,gitinfo/changes,gitinfo/merge}.rs`、`README.md`、`docs/features.md`。
**Why:** 解决一次冲突就会刷新并丢失合并说明，本地合并还会默认写成 Merge remote。按仓库、分支、分离 HEAD 或合并父提交组合保留会话草稿，复用 Git 提供的标题并显示来源和暂存数量。合并提交转到后台，保留多个来源的顺序，写入前复核索引和来源，避免把旧索引写回磁盘。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::` 55 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts` 73 通过，`vitest run --maxWorkers=3 --minWorkers=1` 887 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 865 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 临时仓库刷新、切换文件并连续解决 7 处冲突后中文多行草稿保持一致。另行暂存后旧提交被拒绝，刷新后通过 Ctrl+Enter 提交。Git 核对两个父提交、索引树及多行说明一致，保留磁盘后续修改和未跟踪文件。

## 2026-12-29 — 从 Git 预览打开冲突位置，核对未保存编辑并暂存手工合并结果

**Files:** `app/frontend/src/{main,gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`app/src-tauri/src/{commands,lib,gitinfo,gitinfo/paths,gitinfo/paths/conflicts,gitinfo/paths/markers,gitinfo/conflict_tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 冲突常需合并两侧内容。可打开工作区文件，定位冲突、保存后仅暂存手工结果或确认保留删除。确认前后拒绝未保存编辑与残留的起止或 diff3 标记，保留磁盘换行、硬链接及无关索引。分块识别自定义标记长度及带 BOM 的 UTF-16，不将日志或 Markdown 的纯等号分隔行单独当作冲突。
**验证:** `cargo test --locked -p lumelog-app --lib git` 54 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts` 71 通过，`vitest run --maxWorkers=3 --minWorkers=1` 885 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 863 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 临时合并仓库从预览打开并定位第 2 行，残留标记、未保存及替代确认框等待时再次编辑均未通过。Ctrl+S 后实际暂存，Git 核对中文结果逐字节相同。另确认手工删除，保留 7 处其他冲突。Unix 专用符号链接用例未在本机运行。

## 2026-12-29 — 冲突文件直接比较双方或对照共同版本，从预览确认保留或删除

**Files:** `app/src-tauri/src/gitinfo/{paths,preview,conflict_tests}.rs`、`app/frontend/src/{gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 普通工作区差异无法说明双方各自的改动。按选中路径的冲突阶段比较本地、对方、共同版本，缺失时明确显示新增或删除。复用普通差异的体积与行数限制，保留模式和多段差异。可复制、切换范围或在预览中选择保留版本。预览对应的索引过期时拒绝操作。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::` 48 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts` 69 通过，`vitest run --maxWorkers=3 --minWorkers=1` 883 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 857 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 临时合并仓库实测三种范围的增删行、双方新增、二进制、4 MiB 上限。替代确认框先取消再确认采用对方版本，校验磁盘和索引内容一致，其余 9 处冲突保持不变。

## 2026-12-29 — 按实际冲突版本确认覆盖或删除，保护手工修改与无关路径

**Files:** `app/src-tauri/src/{commands,lib,gitinfo,gitinfo/changes,gitinfo/paths,gitinfo/paths/conflicts,gitinfo/conflict_tests}.rs`、`app/frontend/src/{gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 原流程先直接覆盖文件，索引上锁时会丢失手工修改，还会改写其他硬链接，无法选择删除。改为按字面路径和冲突阶段读取版本，确认前后核对磁盘内容、分支、合并来源和索引。保留 Git 的解决前记录，临时检出后替换指定文件，磁盘失败时尝试恢复原冲突。标明缺失一侧、空版本和删除，窄栏合并输入框与按钮分行。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::conflict_tests:: -- --nocapture` 修复前 3 失败、修复后首批 3 通过，追加锁定回滚、版本和路径用例后 `cargo test --locked -p lumelog-app --lib gitinfo::` 45 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts` 67 通过，`vitest run --maxWorkers=3 --minWorkers=1` 881 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked --workspace` 854 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 独立仓库 16 处冲突，替代确认框，实际解决 6 处并用 Git 校验两侧、删除、中文与方括号文件、硬链接、其他暂存及 10 处剩余冲突。取消和等长同时间戳改写均未覆盖，200/280/445 px 面板无溢出。Unix 专用链接测试未在本机运行。

## 2026-12-29 — 部分暂存文件一键还原到暂存版本，确认前后核对实际内容

**Files:** `app/frontend/src/{gitpanel,gitpanel.test,ipc,ipc.test}.ts`、`app/src-tauri/src/{commands,lib,gitinfo,gitinfo/paths,gitinfo/path_tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 同一文件先暂存再继续编辑时，行内还原保留暂存版本，右键可选择放弃全部。按实际目标说明恢复、删除、仅取消暂存及文件大小。单文件写操作在后台串行执行，确认前后复核磁盘内容、索引和 HEAD，状态变化时提示刷新，避免丢掉确认期间的新修改。
**验证:** `npm --prefix app/frontend test -- src/gitpanel.test.ts src/inspector-git.test.ts src/ipc.test.ts src/menu-contract.test.ts` 64 通过，`vitest run --maxWorkers=3 --minWorkers=1` 878 通过，`npm --prefix app/frontend run build` 通过。`cargo test --locked -p lumelog-app --lib gitinfo::path_tests:: -- --nocapture` 14 通过，`cargo test --locked --workspace` 847 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 临时仓库实测恢复暂存、撤销全部、暂存删除后重建、取消确认及方括号文件名。通过替代确认框模拟等待期间等长、同时间戳改写，真实 Git 命令保留新内容与暂存版本并显示中文重试提示。

## 2026-12-29 — 按字面路径取消暂存与还原，保护重建文件、其他暂存条目及硬链接

**Files:** `app/src-tauri/src/gitinfo.rs`、`gitinfo/{paths,path_tests,preview}.rs`、`README.md`、`docs/features.md`。
**Why:** 临时仓库复现四种错误：取消暂存 run[1].log 也取消 run1.log，目录参数可影响整个子树，暂存删除后重建被当作新文件删除，原地写入改掉另一硬链接。改为精确操作单条索引，按 HEAD 条目判断还原与删除。临时检出保留行尾过滤和模式，替换失败时恢复原暂存条目。与差异预览共享路径和目录链接检查。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::path_tests:: -- --nocapture` 改前 4 失败、1 通过，修复后首批 5 项全部通过。再覆盖目录冲突、索引锁、Windows 文件占用、忽略与缺失父目录。`cargo test --locked -p lumelog-app --lib gitinfo::` 34 通过，`cargo test --locked --workspace` 843 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。均在 Windows 的临时仓库中验证，Unix 专用符号链接测试未在本机运行。

## 2026-12-29 — CAN 趋势按同组帧同步对照两个读数，保留独立刻度、缺值与参考差

**Files:** `app/frontend/src/{can-trace,can-trace.test,can-trace-data,can-trace-lane,can-trace-plot,can-trace-export,can-trace-export.test}.ts`、`can-trace.css`、`README.md`、`docs/features.md`。
**Why:** 排查扭矩、计数器和间隔的关联需要逐帧核对。上下图独立计算纵轴、指标和缺值，共享参考帧、光标、选区和缩放。越界限值仅作用于主读数，切换对照列保留检查，交换主次复用两列数据并清除旧限值。复制和区间导出将两列读数、来源和差值放在同一帧，保留单读数原有格式。
**验证:** `npm --prefix app/frontend test -- src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/canpanel.test.ts src/parser-export.test.ts src/menu-contract.test.ts` 64 通过，`vitest run --maxWorkers=3 --minWorkers=1` 874 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测 Torque / Counter 联动，CSV 50,000 行逐一比对原始数据与参考差，25 个缺值未移位。BLF 字节和间隔 TSV 2,000 帧逐一核验。拖选、滚轮、按键和交换主次后双图光标同位，340–980 px 九种宽度均无横向溢出。

## 2026-12-29 — 搜索快捷键、按组合键反查占用，并让八项数据工具可直接绑定

**Files:** `app/frontend/src/{keymap,keymap.test,keymap-ui,keymap-ui.test,main,menu-contract.test,canpanel,canpanel.test}.ts`、`styles.css`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 命令面板搜不到打开 BLF，报文导出和查看趋势还需先找对应按钮。统一命令、键位设置及系统菜单的动作，原有按键不变。按词、状态或实际按键查询动作与宏，冲突包含隐藏行。保留筛选、支持带引号宏名和中文输入法，恢复全部动作前二次确认。趋势图等待新筛选生效并丢弃已切换的请求。
**验证:** `npm --prefix app/frontend test -- src/keymap.test.ts src/keymap-ui.test.ts src/canpanel.test.ts src/startpage.test.ts src/macrokeys.test.ts src/can-trace.test.ts src/aisettings.test.ts src/menu-contract.test.ts` 71 通过，`vitest run --maxWorkers=3 --minWorkers=1` 869 通过，`npm --prefix app/frontend run build`、`rustfmt --edition 2021 --check app/src-tauri/src/menu.rs` 通过，`cargo test --locked --workspace` 833 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 隔离配置实测 50 项搜索、Ctrl+S 反查与冲突、390 px 窄屏、F8 / F9 绑定重载、打开 BLF、从隐藏面板显示 2,000 帧趋势图及恢复默认。macOS 原生菜单由契约测试核对，未在真机运行。

## 2026-12-29 — CAN 趋势逐帧检查越界、定位起止与极值并导出连续越界段

**Files:** `app/frontend/src/{can-limits,can-limits.test,can-limit-view,can-limit-export,can-trace,can-trace.test,can-trace-export.test,can-trace-plot}.ts`、`can-trace.css`、`README.md`、`docs/features.md`。
**Why:** 缩放后的图像无法直接统计每次越界。按原始读数检查全组或选定区间，合并同方向连续越界并分块记录索引。缺值断段，段内时间异常单独标明。可停止、逐段放大、定位最长段、复制本段或按批导出所有段及阈值和极值原始数据。
**验证:** `npm --prefix app/frontend test -- src/can-limits.test.ts src/can-trace.test.ts src/can-trace-data.test.ts src/can-trace-export.test.ts src/parser-export.test.ts` 34 通过，`vitest run --maxWorkers=3 --minWorkers=1` 860 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 解析合成日志 100,003 帧，独立脚本从同组 50,000 帧重算 38,681 帧越界、78 段，与 CSV 的源行、极值、字节、跨度逐段一致。实测局部重查、390 px 窄屏、2,000 帧 BLF 的 8 段 TSV 逐项核验及回跳末帧。

## 2026-12-29 — 预览整行操作的实际变化、合并去向，支持回到原行与生成副本

**Files:** `app/frontend/src/{editor,line-edit,line-plan,line.worker,line-preview,line-preview.test,line-review,line-review.test,main}.ts`、`line-preview.css`、`README.md`、`docs/features.md`。
**Why:** 去重会引起后续行位置变化，单看前后对比难以分清实际移除内容。本地按需构建差异与删并索引，每页 40 行，可显示空白、查看合并去向和定位原行。支持取消、将处理后的全文生成独立草稿，或复用同一份预览一次性应用并撤销。
**验证:** `npm --prefix app/frontend test -- src/line-preview.test.ts src/line-review.test.ts src/line-commands.test.ts src/line-plan.test.ts src/line-view.test.ts src/line-edit.test.ts src/editor.test.ts src/text-job.test.ts src/replace-view.test.ts` 86 通过，`vitest run --maxWorkers=3 --minWorkers=1` 850 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测多选去重及撤销、显示空白、生成新草稿、原行跳转、420 px 窄窗口、超长 emoji 行、50 万行停止后 Ctrl+Enter 重试并核对第 12,500 页和应用撤销。

## 2026-12-29 — 实时显示文档属性和只读索引进度，保留未提交的标签输入

**Files:** `app/frontend/src/{main,inspector-details,inspector-details.test}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 编辑后信息栏仍显示打开时的行数，刷新属性会丢失标签输入。将磁盘元数据与缓冲区长度、行数、行尾和未保存状态分开，只改动变化的字段。只读模式标明估算与中断状态。支持复制属性和路径，未提交标签按打开的文件保留，关闭时清除。
**验证:** `npm --prefix app/frontend test -- src/inspector-details.test.ts src/inspector-git.test.ts src/gitpanel.test.ts src/statusbar.test.ts src/tabs.test.ts` 55 通过，`vitest run --maxWorkers=3 --minWorkers=1` 839 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测本地样例编辑 4 → 6 行与撤销，切换标签保留输入，未重建 Git。核对草稿中文与 emoji 长度、切换 CRLF，模拟剪贴板核对摘要和字节数。

## 2026-12-29 — 新增自然与精确数值排序、按重复次数筛行及分侧清理空白

**Files:** `app/frontend/src/{decimal,parser-results,editorops,editortools,line-commands,line-commands.test,line-view,line-plan.test,main}.ts`、`README.md`、`docs/features.md`。
**Why:** 设备名和长时间戳按普通字符串排序难以调试。增加自然排序与十进制数值升降序，复用解析表格的精确比较，保留非数值行位置。支持相邻去重、仅保留重复或不重复行、合并连续空行、只去行首或行尾空白。19 项操作共用命令说明和宏名单，可搜索。
**验证:** `npm --prefix app/frontend test -- src/line-plan.test.ts src/line-view.test.ts src/line-edit.test.ts src/editor.test.ts src/editorops.test.ts src/editortools.test.ts src/text-job.test.ts src/format-view.test.ts src/line-commands.test.ts src/parser-results.test.ts` 113 通过，含 19 项前后台随机对照和宏持久化。`vitest run --maxWorkers=3 --minWorkers=1` 835 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测右键菜单、筛选命令、设备编号、重复行、清理空白和逐次撤销，后台对 2 万行高精度时间戳排序并核对标题与首末值。

## 2026-12-29 — 让大范围行操作可在后台停止，取消时不写回过期结果

**Files:** `app/frontend/src/{editor,editor.test,line-edit,line-plan,line-plan.test,line.worker,line-view,line-view.test,main}.ts`、`README.md`、`docs/features.md`。
**Why:** 大日志排序曾长时间阻塞交互。基于不可变选区分块发送，排序与过滤只回传行号映射，复用原有文本、书签与一次撤销逻辑。进度条提供 Esc 和停止按钮，编辑、改变选区、切换或关闭时取消，写回前再次检查状态。宏保持同步顺序。
**验证:** `npm --prefix app/frontend test -- src/line-plan.test.ts src/line-view.test.ts src/line-edit.test.ts src/editor.test.ts src/editorops.test.ts src/editortools.test.ts src/text-job.test.ts src/format-view.test.ts` 103 通过，`vitest run --maxWorkers=3 --minWorkers=1` 829 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 50 万行打散排序一次测得命令返回约 6 ms、总耗时约 1.42 s，期间渲染 77 帧。验证撤销、按 Esc、点击停止、修改、切换、新建取消，以及 6.3 万行分离选区去重、大小写和无变更撤销。

## 2026-12-29 — 让文档概览条填满编辑区高度，滚动复用密度图，超大文件保留视口框

**Files:** `app/frontend/src/{editor,editortools,overview,overview.test}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 概览画布按默认宽高比只显示顶部一小段，盖住原生滚动条，每次滚动还会重扫全文。现在分离画布与视口框，复用不可变文本树的分段非空行计数，修正末行分桶舍入。超过 50 万行不扫描，仍能定位、拖到最后一行。
**验证:** `npm --prefix app/frontend test -- src/overview.test.ts src/editortools.test.ts src/editor.test.ts` 64 通过，`vitest run --maxWorkers=3 --minWorkers=1` 814 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 同一 50 万行文档滚动 6 次，Text.line 调用 300 万 → 0、密度画布绘制 0 次，785 px 编辑区的概览高度 18 → 785 px。验证点击、拖动、隐藏切回、缩放、局部编辑重绘及 51 万行末端定位。

## 2026-12-29 — 按选区处理整行，排序去重后保留末尾换行、光标和书签

**Files:** `app/frontend/src/{editor,editorops,line-edit,editor.test,line-edit.test}.ts`、`README.md`、`docs/features.md`。
**Why:** 行操作曾只处理主选区，选到下一行开头会多改一行，末尾换行也会被当作空行参与排序。按相邻行分组并保持分离选区独立，去重后的光标和书签跟随保留行，空块连同分隔符一起删除。一次撤销还原原文、方向和书签。
**验证:** `npm --prefix app/frontend test -- src/line-edit.test.ts src/editor.test.ts src/editorops.test.ts src/editortools.test.ts` 76 通过，含 300 组随机行变换对照。`vitest run --maxWorkers=3 --minWorkers=1` 809 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测反向选区、两组独立去重、撤销以及 15 万行打散后排序，核对光标、首尾行和末尾换行。

## 2026-12-29 — 按需加载 Git 检查器，保留日志滚动时的输入并按路径找最近一次修改

**Files:** `app/src-tauri/src/{commands,gitinfo}.rs`、`app/frontend/src/{main,inspector-git,inspector-git.test,gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 大日志刷新窗口会反复挂载 Git，隐藏信息栏仍会查仓库，历史查询还可能把更早的提交当成最后改动。拆开属性和 Git 的更新，按可见性加载，合并快速切换并清理旧菜单和请求。读取移到后台，历史改为按需沿第一父提交比较相邻树的文件内容和模式。
**验证:** `cargo test --locked --workspace` 833 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`npm --prefix app/frontend test -- src/inspector-git.test.ts src/gitpanel.test.ts` 25 通过，`vitest run --maxWorkers=3 --minWorkers=1` 800 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 对本地开发包计数，收起或隐藏后切换均 0 次 Git 调用，快速切换 24 次只读 1 次状态。最近修改跳过 3 次无关提交，摘要和差异正确。主脚本 387.37 → 351.85 kB。

## 2026-12-29 — 分开预览和提交暂存区，按路径与状态筛选完整 Git 变更列表

**Files:** `app/src-tauri/src/{commands,gitinfo,gitinfo/changes,gitinfo/preview}.rs`、`app/frontend/src/{git-changes,gitpanel,gitpanel.test,ipc}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 同一文件暂存后再编辑只显示已暂存，提交却会加入所有文件。现在单列部分暂存，可切换三种对比。有暂存内容时默认仅提交暂存区，其余情况明确展示全部模式。提交前核对分支和索引，全部模式还要核对变更路径与状态。跨页搜索与真实总数分离，未显示全部路径时禁止普通提交。
**验证:** `cargo test --locked --workspace` 832 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts` 20 通过，`vitest run --maxWorkers=3 --minWorkers=1` 795 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 独立仓库实测 1061 项、第 18 页、跨页搜索及三种差异。实际提交后以 `git show`、`git diff`、`git ls-files` 核对只提交 a.txt 暂存版，保留后续修改和 1060 个未跟踪文件。

## 2026-12-29 — 限制 Git 大日志预览开销，并直接查看历史提交中的单文件差异

**Files:** `app/src-tauri/src/{commands,gitinfo,gitinfo/preview}.rs`、`app/frontend/src/{ipc,gitpanel,gitpanel.test}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 预览未跟踪日志会整份读入内存，历史文件列表没有查看入口，较早的异步响应还能覆盖最近的选择。改为后台按单一路径和精确提交取差异，限制版本和预览大小，明确提示二进制、长行、截断或编码问题。历史文件分页，支持查看、返回与复制，异步完成时展示正文。窄栏内同步按钮换行。
**验证:** `cargo test --locked -p lumelog-app --lib gitinfo::preview` 5 通过，`cargo test --locked --workspace` 827 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`npm --prefix app/frontend test -- src/gitpanel.test.ts` 17 通过，`vitest run --maxWorkers=3 --minWorkers=1` 792 通过，`npm --prefix app/frontend run build` 通过。Windows WebView2 实测 5 GiB 未跟踪文件、5000 行截断、二进制、中文括号文件名与历史返回。检查模拟剪贴板内容，190–440 px 五档侧栏均无整体横向溢出。

## 2026-12-29 — 桌面 DBC 结构检查、冲突位图和关联定义导航

**Files:** `app/src-tauri/src/{state,lib,dbc_browser,dbc_browser/checks}.rs`、`app/frontend/src/{dbc-browser,dbc-browser.test,dbc-detail,dbc-model}.ts`、`dbc-browser.css`、`README.md`、`docs/features.md`。
**Why:** 排查位冲突需要同时核对两条声明和实际占用位。桌面浏览器按需缓存已导入快照的检查结果，后台分类检索，每页 60 项。重叠位图标出双方和共同位，可跳转源行、查看准确的信号定义、返回原检查项，并跨页复制当前筛选的 TSV。明确区分无匹配、无结构问题和另有导入告警。
**验证:** `npm --prefix app/frontend test -- src/dbc-browser.test.ts src/dbc-model.test.ts` 16 通过，`npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 789 通过。`cargo test --locked --workspace` 822 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 对照 CLI 核验 14 项结构问题、1 条导入告警及位 8–15。124 项冲突从第 3 页打开定义 125、返回和跨页复制正常。410–1370 px 宽度验证无横向溢出。

## 2026-12-28 — DBC 结构检查、原文冲突行与命令行验收报告

**Files:** `crates/lumelog-can/src/{dbc,dbc/check,bin/lumelog-can,bin/dbc/mod}.rs`、`crates/lumelog-can/tests/dbc_check.rs`、`tests/data/{branches,structure}.dbc`、`README.md`、`docs/features.md`。
**Why:** 文件能导入仍可能存在永远无法解码的分支、共用位、重复报文和失效枚举。增加只读检查，按帧格式与实际复用关系检查载荷布局、选择器、声明范围、比例和整数 / IEEE 枚举可达性。`dbc --check` 以 JSONL 或 CSV 合并语法和结构诊断，提供当前与关联行，限制明细不影响总数和失败退出码，保留原有统计模式。
**验证:** `cargo test --locked -p lumelog-can --test dbc_check` 7 通过，含按单位置 1 解码的随机重叠对拍。`cargo test --locked --workspace` 820 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo build --locked --release -p lumelog-can --bin lumelog-can` 后，5 万条带枚举报文检查用时 249 ms，5 万互斥分支 95 ms，无问题。改成全与选择器重叠后 `--limit 1` 显示 1 项并统计 50000 项，返回 3。逐字段核对 JSONL 与 CSV 16 条，输出管道提前关闭返回 1。

## 2026-12-28 — 精确筛选浮点枚举代码并定位未定义读数

**Files:** `crates/lumelog-can/src/{frame,decode,bin/lumelog-can}.rs`、`app/src-tauri/src/{dto,can_export}.rs`、`app/frontend/src/{ipc,canfields,canfilter,canpanel,main,dbc-browser,dbc-detail,dbc-model,can-trace-data,can-trace-export}.ts`、`{canfilter,canpanel,dbc-model,can-trace-export}.test.ts`、`README.md`、`docs/features.md`。
**Why:** 浮点值 1.0 的枚举代码 1 被当成原始位 1 查询，浏览器遗漏真实读数。增加枚举代码和未定义枚举两种筛选，保留独立的位模式比较。空文本标签仍算命中。面板、右键、趋势数据、JSONL、CSV 筛选和命令行解码均区分有表未命中与没有表。
**验证:** `cargo test --locked --workspace` 813 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 99 文件 785 通过。Windows WebView2 实测修复前代码 1 未命中，修复后为第 3 行。核对正负零、同标签的正负 1、2147483648、9007199254740992 和 9007199254740994。命令行 `decode --out jsonl` 与面板及桌面 JSONL 都标出 16 帧中的 5 条未定义读数，空文本、短帧和无表信号未误报。

## 2026-12-28 — 防止 DBC ID 串报文和枚举错挂，按引用索引加速导入

**Files:** `crates/lumelog-can/src/dbc/{parse,parse/types,parse/values}.rs`、`crates/lumelog-can/tests/dbc_values.rs`、`app/frontend/src/{dbc-model,dbc-model.test}.ts`、`README.md`、`docs/features.md`。
**Why:** 含保留位的 ID 536871203 被截成 0x123 并抢先解码正常帧。`VAL_` 遇到多个同名定义直接取第一个，分段枚举也会互相覆盖。现阻止错误 ID 进入解码索引，按完整 ID 和信号名解析前置及后置枚举，合并有效项并剔除有冲突的标签。未知信号、歧义引用和坏值给出行号及中文说明，避免一行多处坏值反复复制长原文。
**验证:** `cargo test --locked -p lumelog-can --test dbc_values` 新增 5 项先复现错误后通过。`cargo test --locked --workspace` 812 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 99 文件 781 通过。Windows WebView2 核对 5 条告警、搜索复制和 4 帧 JSONL。`cargo build --locked --release -p lumelog-can --bin lumelog-can` 后，5 万报文各带一张枚举表，`dbc --file` 三次中位耗时由 1343 ms 降至 228 ms。

## 2026-12-28 — 同名复用信号按定义筛选并同步导出

**Files:** `app/frontend/src/{canfields,canfilter,canpanel,dbc-model,dbc-browser,main}.ts`、`styles.css`、`{canfilter,canpanel,dbc-model,dbc-browser}.test.ts`、`app/src-tauri/src/{dto,can_export}.rs`、`README.md`、`docs/features.md`。
**Why:** 从 DBC 浏览器选择 `Speed m1` 时，原先会连同 `Speed m0` 一起选中。现按报文内从 1 开始的定义序号匹配，兼容短帧和复用分支造成的解码位置变化。清空序号可查所有同名定义，任一满足数值或枚举比较即可命中。换库及手动修改报文、信号标识会清掉旧序号。
**验证:** `cargo test --locked --workspace` 807 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 99 文件 780 通过。Windows WebView2 用同一日志复现修复前混入第 4 行，修复后面板、CSV、JSONL 均只命中第 5 行，物理值 8。缺少该定义命中第 4 行，清空序号或重载后再解析命中两行。右击两分支分别填入序号 2 和 3。

## 2026-12-28 — DBC 浏览器、位图、枚举筛选和导入告警原文定位

**Files:** `crates/lumelog-can/src/{dbc,dbc/parse,dbc/parse/types,decode}.rs`、`tests/floats.rs`、`app/src-tauri/src/{dbc_browser,commands,dto,state,lib,menu}.rs`、`app/frontend/src/{dbc-model,dbc-browser,dbc-detail,canpanel,ipc,keymap,main}.ts`、`{dbc-browser,styles}.css`、`{dbc-model,dbc-browser}.test.ts`、`README.md`、`docs/features.md`。
**Why:** 导入时只提示告警数量，核对坏信号和位序要手工翻文件。增加可选的原文行号和声明范围记录，后台导入，按需分页读取信号和 64 位枚举。支持跨报文搜索、复用与超长筛选、大小端位图、告警复制和回跳、按定义填报文筛选。换库释放旧缓存，已开始的解码保留原版本。无有效报文只预览，不清空现有结果。
**验证:** `cargo test --locked --workspace` 806 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 99 文件 777 通过。Windows WebView2 实测 410–1300 像素宽度，精确查看和复制 18446744073709551615，筛选命中 1/5 帧，定位信号第 5 行和告警第 14 行。无效导入保留旧库及全部 5 帧，3500 条定义翻至第 59 页，核对跨库检索、重载和移除。

## 2026-12-28 — CAN 趋势图逐帧导出区间并修正毫秒筛选边界

**Files:** `app/frontend/src/{can-trace,can-trace-data,can-trace-export,parser-export,canpanel,canseries,main}.ts`、`can-trace.css`、`{can-trace-export,parser-export}.test.ts`、`app/src-tauri/src/{dto,can_export,parser_export,parser_export/tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 工程复核需要完整区间和缺值证据。趋势图的 CSV / TSV 从筛选后的组内序号逐帧取值，保留信号原始值、浮点位、枚举、缺失原因及参考差值。复用分批写入和原子发布，检查文档版本、BLF 快照、硬链接、目标变动，停止时丢弃暂存。实测 1.001 秒曾变成 1000.9999999999999 毫秒，现对齐相差不超过一步的纳秒精度小数，保留更细读数。
**验证:** `cargo test --locked --workspace` 801 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 97 文件 767 通过。Windows WebView2 逐行核对 5 万帧扭矩 CSV 和 5 万帧计数器 TSV，含 25 个缺值。验证放大后选区、参考点在区间外、2,000 帧 BLF、取消保留已有文件、阻止覆盖源及硬链接。等值 1001 ms 在面板、图和 JSONL 均选第 2 行。插件本批 CSV、TSV、JSONL 各 6 行复测换行及公式处理。

## 2026-12-28 — 按筛选组查看 CAN 趋势图、比较参考帧并跳回原文

**Files:** `app/frontend/src/{can-trace,can-trace-plot,can-trace-data,canpanel,canseries,main,ipc}.ts`、`can-trace.css`、`styles.css`、`{can-trace,can-trace-data,canpanel}.test.ts`、`app/src-tauri/src/{dto,can_export}.rs`、`README.md`、`docs/features.md`。
**Why:** 逐行展开和周期统计难以发现短脉冲或核对跳变前后的信号。按需加载趋势图，沿选中组的前帧索引截取已筛选结果，分批读取 DBC 物理值、原始字节、DLC 或间隔。只在存在定义空位时传输 `dbcIndex` 区分同名复用分支。按像素保留峰谷，缺值断线，支持缩放平移、区间统计、参考测差、两帧复制和原文或 BLF 定位。
**验证:** `cargo test --locked --workspace` 797 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 96 文件 763 通过。Windows WebView2 实测 100,003 帧中选中双通道之一的 50,000 帧，从峰值 52.5 Nm 定位至原文 54,365 行，核对 25 处短帧、四种视口、拖选、滚轮、浮点缺值、复用同名信号和 2,000 帧 BLF 回跳。另用百万帧合成数组验证 916 个像素分组保留单帧峰值，5 次全图计算及 SVG 构建 30–40 ms。

## 2026-12-28 — DBC 单双精度浮点解码、原始位核对与无效测量筛选

**Files:** `crates/lumelog-can/src/{dbc,dbc/parse,dbc/parse/types,decode,frame,bin/lumelog-can}.rs`、`tests/{decode_proptest.rs,floats.rs,data/floats.dbc}`、`app/src-tauri/src/{dto,can_export}.rs`、`app/frontend/src/{canpanel,canpanel.test,canfilter,canfilter.test,canfields,ipc}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 忽略 `SIG_VALTYPE_` 会把 -5.25 V 误读成 -526123007 V。按完整 DBC ID 和信号名关联前后声明，解码 32/64 位原始浮点后再缩放，保留无符号原始位和浮点文本。非法声明报告行号，宽容导入排除可定位的无效信号。报文详情可复制十六进制位，筛选和导出可按任意或指定信号查找 NaN、无穷大及溢出。
**验证:** `cargo test --locked --workspace` 796 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `npm --prefix app/frontend run build` 通过。`vitest run --maxWorkers=3 --minWorkers=1` 94 文件 747 通过。用本机 cantools 39.4.5 对照固定随机种子 15,000 帧、22,500 个信号，含 38 个非有限值，大小端、缩放、复用与未缩放浮点一致。Windows WebView2 实测复制 `0xC093488000000000`、核对 -5.25 V，指定信号选第 6 行、任意信号选第 6/7 行，CSV 和 JSONL 逐行核对，短帧未误判。

## 2026-12-28 — 修正同名和复用信号 CSV 串列，保留微小物理值并加快宽表导出

**Files:** `app/src-tauri/src/{can_export,commands,dto}.rs`、`crates/lumelog-can/src/{dbc,decode,frame,bin/lumelog-can}.rs`、`README.md`、`docs/features.md`。
**Why:** 同名表头已加序号，但写数据时按原名查找，异 ID、低 ID 扩展帧及同名复用分支均会写进首列。按 DBC 中的报文及信号序号填列，保留未激活和短帧空位。复用分隔符与行缓冲，JSONL 跳过宽表计算。流式解码按 ID 和格式建索引，保留旧的低 ID 回退规则。仅在误差不超过相邻浮点数一步时使用短小数，避免 1 nV 变为 0。
**验证:** `cargo test --locked --workspace` 788 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 先复现再回归 6 帧，三列值 1、4、9 和复用 3、8 均在各自定义位置，1 nV 写为 0.000000001，逐行核对 JSONL。另用 3500 条定义、5500 帧常规样本比较同机调试版单次导出，CSV 4.67→0.30 秒、JSONL 0.36→0.22 秒，19,505,344 和 1,357,393 字节各自与改前完全一致。

## 2026-12-28 — CAN 正则本机试跑、逐行诊断和命名规则

**Files:** `crates/lumelog-can/src/source/regex_source.rs`、`app/src-tauri/src/{can_preview,lib,menu}.rs`、`app/frontend/src/{can-regex-dialog,can-regex-dialog.test,can-timing,can-timing-form,pattern-dialog,pattern-rules,main,ipc,keymap}.ts`、`{can-timing,pattern-dialog}.css`、`README.md`、`docs/features.md`。
**Why:** 多通道格式需要在扫描全文前检查时间、帧类型和跳过原因。Rust 试跑与流式解析共用单行逻辑，记录不会改变计数。复用正则拆列的样本和规则管理，独立存储 CAN 规则。支持当前行、开头、手填、四套示例，区分设置报文源、立即解析和只填周期检查。限 12 行、64 KiB，样本不入库。
**验证:** `cargo test --locked --workspace` 786 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 94 文件 745 通过。Windows WebView2 验证四例、四种逐行错误、非法规则禁用提交、保存与删除、394 px 窄窗、只设置源后仍为 0 帧、重新打开解析出 9 帧、周期检查保留 10 ms 下限并得到 5 组。205 MiB 只读日志从第 3 行与开头各取 12 行，回归普通拆列规则。

## 2026-12-28 — CAN 正则识别多通道、帧格式和时间单位，单行识别覆盖编辑器和只读日志

**Files:** `crates/lumelog-can/src/{source/regex_source,bin/lumelog-can}.rs`、`tests/regex_fields.rs`、`app/src-tauri/src/{commands,dto,can_export}.rs`、`app/frontend/src/{can-regex,can-regex.test,can-timing-form,can-timing,canpanel,canpanel.test,ipc,main}.ts`、`styles.css`、`README.md`、`docs/features.md`。
**Why:** 自定义日志一律落在通道 0，低 ID 扩展帧和短 FD 帧会和标准帧混算。增加可选通道、格式、类型、FD 标记、远程请求长度和四种时间单位，冲突行计入跳过，固定 64 字节解码。报文详情和 JSONL 保留 FD 状态位。选中识别共用当前文档的解析器，保持首尾空格，拒绝跨行和只读截断记录。
**验证:** `cargo test --locked --workspace` 784 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 93 文件 742 通过。Windows WebView2 和 README 的 `lumelog-can timing --format regex` 示例均得到 9 帧、5 组、4 个 10,000 µs 间隔、0 异常。逐条对照桌面 JSONL 和输入，核对当前行、选区、205 MiB 只读日志识别，多行及超长行均有提示。

## 2026-12-28 — 重载语法插件更新所有打开的编辑器，支持中文关键词与加载报告

**Files:** `app/frontend/src/{editor.test,ipc,main,statusbar,statusbar.test,syntax-catalog,syntax-catalog.test,syntax-report}.ts`、`app/frontend/src/styles.css`、`app/src-tauri/src/plugins.rs`、`README.md`、`docs/features.md`。
**Why:** 此前重载只替换插件注册表与下拉项，已打开标签仍沿用旧分词器。现在按文件路径重算自动模式，手选插件临时缺失则标注纯文本并保留选择，恢复后重载生效。Unicode 和带标点的关键词可高亮，状态栏列出自动识别的语法。可复制目录与加载报告，列出配置错误、扩展名冲突及更新文档数。
**验证:** `npm --prefix app/frontend run build`、`vitest run --maxWorkers=3 --minWorkers=1` 92 文件 739 项通过，`syntax-catalog/statusbar/editor` 49 项通过。`cargo test --locked --workspace` 775 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。隔离 Windows WebView2 实际加载本机 JSON，两个标签验证中文和 CAN-FD 关键词、同名换规则、更改扩展名、坏 JSON 降级和恢复，保留未保存改动与撤销。640×400 打开报告，复制目录和完整报告核对一致。

## 2026-12-28 — Ctrl+Shift+O 搜索当前文档的函数、类型和配置章节

**Files:** `app/frontend/src/{editor,editor.test,editortools,keymap,keymap.test,main,palette-view,symbols,symbol-search,symbol-search.test}.ts`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 以前打开函数列表先逐行创建整个文档的对象数组，再为每个符号创建命令。现在先判断语法，按需加载搜索，用不可变文档迭代器分批扫描，输入变化或 Esc 停止旧任务。可查名称、类型、#原行号，快捷键可改。增加 C++ 限定方法、Unicode、Go、Verilog、Shell、INI/TOML 等规则，Markdown 跳过代码围栏。每行检查前 4,096 个 UTF-16 码元，单行启发式规则仍可能漏判。单次最多前 30 万个命中，继续筛选可查到后面的符号。
**验证:** `npm --prefix app/frontend run build`、`vitest run --maxWorkers=3 --minWorkers=1` 91 文件 734 项通过。`cargo test --locked --workspace` 775 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。隔离 Windows WebView2 打开 300,009 个 Python 声明，Esc 取消，重开本机约 0.30 秒，末页渲染 12 行。搜索 6 个同名中文函数，跳第 300,000 行后退回第 1 行，按 #300009 定位展示上限外的声明。未保存新函数可搜索，撤销后不再命中。macOS 原生菜单未在真机验证。

## 2026-12-28 — 命令面板按快捷键和最近路径搜索，结果列表按窗口分页绘制

**Files:** `app/frontend/src/{main,palette,palette-view,palette-view.test}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** 640×400 时命令面板最后一行原先超出底部 19 像素。提取命令、函数、历史和宏共用的模态搜索框，窗口限高、长项完整悬停提示，按结果窗口绘制，支持翻页和 Ctrl+Home / End。输入重置列表顶端，鼠标悬停不抢键盘选择，关闭恢复焦点。支持快捷键和路径两种斜杠，保留宏命名原始输入与输入法行为。
**验证:** `npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 90 文件 728 项通过，`palette/palette-view/navigation/virtualscroll` 24 项通过。隔离 Windows WebView2 4 种视口检查首尾可见性、焦点、键盘、空结果、宏次数与背景快捷键隔离，按 Ctrl+G 搜索跳到 222:7。合成 30 万项跳至末尾渲染 12 行，缩窗后末项保持可见，拖至中段再筛选运行第 285,813 项。同名长路径按不同斜杠筛选和点击执行正确。

## 2026-12-28 — 减少只读日志滚动重绘，合并连续读取并支持原位置重试

**Files:** `app/frontend/src/{listview,listview-dom.test}.ts`、`app/frontend/src/styles.css`、`docs/features.md`。
**Why:** 过去每移动一行都会重建数百行，读失败可能留下空白。现在缓存向两侧预读 200 行，绘制时只向外多取 16 行，短距离滚动复用现有节点。普通和筛选模式共用绘制逻辑。同一视图连续滚动只保留一个在途请求与最新目标，丢弃过期结果，核对回传行数。先显示目标行号和读取状态，失败显示原因和重试按钮。跳转闪烁结束不再重建选中文字。
**验证:** `npm --prefix app/frontend run build`、`vitest run --maxWorkers=3 --minWorkers=1` 89 文件 724 项通过。新增节点复用、慢读跳转合并、原位重试、稀疏结果重试与闪烁结束不替换节点。隔离 Windows WebView2 在 1,000,187 行日志从 500,000 行连续下移 85 次并逐次读取布局，单次本机对照新增节点从 27,495 降至 165，用时 1,651.5 → 57.9 ms，落点一致。注入单次失败重试恢复第 87,000 行，延迟读期间连续 4 次跳转仅发起首尾 2 次读取，加载中复制与加载完成后均为第 55,123 行。

## 2026-12-28 — 只读日志键盘选行、原始位置与编辑器多选区统计

**Files:** `app/frontend/src/{listview,listview-dom.test,main,statusbar,statusbar.test,virtualscroll}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`。
**Why:** 键盘翻页后复制原先会沿用旧选行。现在上下键、翻页、首尾随可见行移动选择，Shift 扩选，行号栏标出活动端，输入法选词不触发滚动。筛选计数通过区间索引两次定位，后台索引完成时收回越界选区。编辑器复用选区更新通知，合计 UTF-16 长度和去重后的行数，避免拷贝选区文本。右键复制位置不附加统计。
**验证:** `npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 89 文件 719 项通过，`listview-dom/statusbar/virtualscroll` 定向 34 项通过。覆盖估算 35 亿行修正、方向键和翻页、筛选反选方向、输入法、多光标与代理对。隔离 Windows WebView2 对 1,000,187 行日志跳至 999,987 行，反向扩选、首尾全选、清除、筛后 9 行中复制原行 17/27/37 均吻合。两个标签来回切换恢复各自选区，2,400 行编辑选区显示长度 74,800，位置复制格式不变。

## 2026-12-28 — 小窗口可完整访问菜单，点击状态栏行号跳转

**Files:** `app/frontend/src/{main,statusbar,statusbar.test}.ts`、`app/frontend/src/styles.css`、`README.md`。
**Why:** 640×400 下工控菜单首项原先超出窗口上缘 60 像素。现在按按钮下方空间限高、内部滚动，向上键可从末项打开。高缩放下保留拖动区和窗口按钮，放不下的常用工具移入菜单。状态栏按控件分组换行，选择器有可访问名称和当前值提示，编辑和只读视图都能点击位置打开跳转框。
**验证:** `npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 89 文件 714 项通过。隔离 Windows WebView2 在 320–1320 像素间测试 17 种视口宽度，页面均无额外滚动条。4 种尺寸检查菜单边界、Home / End / ↑ / Esc。点击状态栏定位编辑器 218:11，以及 205 MiB、1,000,187 行只读日志的第 999,987 行。窄于原生最小窗口的情况使用模拟视口。

## 2026-12-28 — 桌面 CAN 周期检查入口、异常钻取与原文往返

**Files:** `app/frontend/src/{can-timing,can-timing-form,can-timing-grid,can-timing-model,can-timing-report,can-timing.test,ipc,keymap,main}.ts`、`app/frontend/src/can-timing.css`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 工控菜单、命令面板、可配置快捷键、报文面板直接进入检查，单独选取 BLF 无需预加载帧列表。用十进制毫秒输入、精确换算微秒，支持选区和行号范围。点异常次数按组及原因筛选，点间隔前后行号定位，再返回原页。每页 100 条，支持排序、页码、Page Up / Down、复制本页、整份或筛选后 CSV。原文改变或切换时释放旧报告，停止时丢弃临时导出。
**验证:** `npm --prefix app/frontend run build` 通过，`vitest run --maxWorkers=3 --minWorkers=1` 89 文件 712 项通过。测试夹具修正类型声明后单独复跑 `can-timing.test.ts` 6 项通过。`cargo test --locked --workspace` 775 项通过、1 忽略，Clippy 全目标零警告。隔离 Windows WebView2 扫描 120 万帧文本，4 组、864 项异常，4 组汇总、单组 600 条、全部 864 条 CSV 均与 CLI 逐字节相同。第 6 页定位原文 1,196,405 行并返回，测试窄屏和暗色。BLF 1,199,999 条异常跳到第 12,000 页，实际停止扫描与导出、旧目标保留、截断 BLF 报错和未保存草稿选区跳转后编辑失效均通过。macOS 原生菜单未在真机运行。

## 2026-12-28 — 桌面 CAN 周期报告后端，按组和异常类型分页、受保护 CSV 导出

**Files:** `app/src-tauri/src/{can_timing/{mod,scan,events,rows,tests},commands,lib,staged,plugins/builtin/export}.rs`、`crates/lumelog-can/src/{timing,timing/report,bin/timing/mod}.rs`、`crates/lumelog-core/src/doc/source.rs`。
**Why:** 直接在后台扫描已修改文本、尚未索引完的文件和 BLF，避免把所有报文传给普通面板。复用 CLI 分组和输出，自定义行号及整组筛选，限制 10 万组。每个异常 32 字节，超过 1 MiB 溢出到匿名临时文件，筛选时每 1,024 条保留一个计数，按需跳页。与日志字段导出共用临时文件确认和超时清理，关闭报告、源或目标变化、晚到取消均不发布旧结果。本提交提供 IPC，入口和交互由后续界面提交接入。
**验证:** `cargo test --locked --workspace` 775 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`can_timing::tests` 6 项覆盖草稿、未索引、时间差边界、稀疏与密集分页、同源硬链接、会话替换、取消及目标冲突。隔离 Windows WebView2 通过实际 IPC 对 120 万帧 BLF 设 10,001 µs 下限，得 1,199,999 条过短，末页 99 条，末条为帧 1,199,999 → 1,200,000。丢弃待确认导出后保留原文件，确认导出后 62,577,803 字节与 `lumelog-can timing --events all --out csv` 逐字节一致。

## 2026-12-28 — BLF 按块解压、逐帧返回，长容器中也能停止

**Files:** `crates/lumelog-can/src/{blf,blf/blocks}.rs`、`app/src-tauri/src/commands.rs`、`docs/features.md`。
**Why:** 原读取器同时保留压缩数据、解压副本和整容器的帧队列。现在对无压缩与 zlib 容器逐块读取，每个对象只复制解码所需的前缀，保留原单对象和解压上限。跨容器接续，核对压缩流结束与非零声明长度。导入和导出可在跳过未知对象或解压中停止，错误和取消均终止该读取器。普通面板已接收的帧仍由界面保留。
**验证:** `cargo test --locked --workspace` 769 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。新增单容器首帧停止、逐字节拆分 FD64、长未知对象、声明长度及截断 zlib 尾部 5 项。`cargo build --locked --release -p lumelog-can --bin lumelog-can` 后在 Windows 对同一个 8,427,532 字节 zlib 容器执行 `lumelog-can timing --format blf --log … --check`，改前后均读出 1,200,000 帧、1,199,999 个 10,000 µs 间隔。进程采样峰值工作集从 347,262,976 降至 4,734,976 字节，单次用时从 0.231 降至 0.106 秒。截短压缩尾部返回 1，未输出成功汇总。

## 2026-12-28 — 命令行 CAN 周期检查、异常行号和批处理退出码

**Files:** `crates/lumelog-can/src/{lib,timing,bin/lumelog-can,bin/timing/mod}.rs`、`crates/lumelog-can/tests/{cli_can,timing}.rs`、`README.md`、`docs/features.md`。
**Why:** 台架日志需要流式检查不同通道和帧组的超时、过密、回退与缺失时间戳。`lumelog-can timing` 复用四种报文源与标准输入，按微秒计算，保留最长最短间隔两端行号、零间隔和 DLC 变化。支持 ID、通道、帧类型和格式筛选，输出 JSONL / CSV 汇总或异常明细。限制明细不会提前结束扫描，`--check` 有异常或没有可测间隔时返回 3，读取失败不输出成功汇总。
**验证:** `cargo test --locked --workspace` 764 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`timing.rs` 7 项覆盖交错分组、epoch 边界、溢出、异常、上下限与 CLI 输出，`cli_can.rs` 补充完整及截断 BLF。`cargo build --locked --release -p lumelog-can --bin lumelog-can` 后在 Windows 合成 120 万帧、4 组、41,116,436 字节，独立核对 1,199,645 个有效间隔和 864 项异常，CSV 与 JSONL 各字段相符。两次约 0.41 至 0.57 秒，进程采样峰值工作集约 4 至 4.4 MiB。关闭下游管道时检查返回 1，普通预览返回 0。

## 2026-12-28 — CAN 精确原始值、枚举与信号有无筛选，支持右键同组排查

**Files:** `app/frontend/src/{canfields,canfilter,canfilter.test,canpanel,canpanel.test,main}.ts`、`app/frontend/src/styles.css`、`app/src-tauri/src/{can_export,dto}.rs`、`README.md`、`docs/features.md`。
**Why:** 相邻 64 位计数值可能变成相同的双精度读数。新增十进制 / 十六进制原始整数精确比较、枚举相等 / 不等、信号有无和物理值不等筛选。按实际解码结果识别短载荷与未激活的复用分支，枚举缺失时不参与不等比较。右键可在同组内直接带入条件，保留时间窗和数据字节，拒绝使用过期菜单。导出时解析一次原始整数阈值。
**验证:** `cargo test --locked --workspace` 757 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过。首次前端并发全测发现数值校验焦点回归和 3 项超时，修复后 `vitest run --maxWorkers=3 --minWorkers=1` 88 个文件、706 项通过。`canfilter` 对照 BigInt 测试六种比较，`can_export` 核对 CSV / JSONL 行号。隔离 Windows WebView2 实测 7 组条件，区分 9007199254740992 与 9007199254740993，右键、枚举、缺失、最小有符号值与最大无符号值均与桌面 JSONL 逐行一致。越界值阻止导出并保留上次结果，文件对话框使用测试路径。

## 2026-12-28 — CAN 无符号 64 位原始值、精确枚举和溢出筛选

**Files:** `crates/lumelog-can/src/{bin/lumelog-can,dbc,dbc/parse,decode,frame}.rs`、`crates/lumelog-can/tests/{integers.rs,data/integers.dbc}`、`app/src-tauri/src/{can_export,dto}.rs`、`app/frontend/src/{canfilter,canfilter.test,canpanel,canpanel.test,ipc}.ts`、`README.md`、`docs/features.md`。
**Why:** 八个 FF 按无符号信号解码曾得到 -1，大枚举越界还会误命中 0。原始值和枚举共用可覆盖 i64、u64 的整数类型，宽容模式记录无效值。JSONL 保留整数并为超出 JS 安全范围的值提供精确文本，命令行也给出命中的枚举名称。物理值继续使用双精度，溢出时界面给出提示，前后端均排除这类数值比较。
**验证:** `cargo test --locked --workspace` 754 项通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 88 个文件、701 项通过。`integers.rs` 覆盖大小端、符号、2^53、i64 最小值、u64 最大值、越界与转义枚举。隔离 Windows WebView2 实测 5 帧，按两种字节序从载荷独立还原整数并核对桌面 JSONL。原始值显示和复制均为 18446744073709551615，溢出值显示为「—」，筛选 ≤ 0 后表格与导出均仅保留第 2、3 行。文件选择与剪贴板使用测试回调。

## 2026-12-28 — 只读启动延后编辑器加载，修复首次打开时函数列表为空

**Files:** `app/frontend/src/{clipboard,editor,editor.test,editor-navigation,field-clipboard,language,language.test,main,navigation,navigation.test,save-flow,statusbar,syntax-catalog}.ts`、`app/frontend/vite.config.ts`。
**Why:** 空窗口和只读日志不需要编辑器引擎。拆出语法目录、输入框剪贴板和编辑位置适配，首次编辑时并行导入和读取内容，首次写盘再载入保存流程。生产构建核对静态依赖链。符号提取复用自动识别的语言，语法包加载失败可继续编辑和重试，插件重载时清除旧解析器缓存。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 88 个文件、699 项通过。`editor.test.ts` 先复现 Python 首开无符号，再验证修复、预取文本和语法包失败后重试。临时注入静态编辑器依赖，Vite 构建按预期拒绝。相同配置的生产入口 JS 从 718,167 字节减至 356,182 字节。隔离 Windows WebView2 使用构建产物打开 205 MiB 日志，资源记录无 CodeMirror 或 Lezer，打开 Python 后才加载，函数列表跳转后 Ctrl+S 写入的中文按字节核对通过。另实测跨标签后退、前进、编辑位置迁移和撤销。

## 2026-12-28 — 编辑器按正则捕获组试取、组合字段和精确去重

**Files:** `app/frontend/src/{capture-job,editor-find,editor-find.test,find-capture,find-capture.test,find-capture.worker,find-index,find-list,find-output,hit-text,replacetools}.ts`、`app/frontend/src/find-list.css`、`README.md`、`docs/features.md`。
**Why:** 从日志多处取值时可直接用编号组、命名组和转义符组成模板，保留原始精度且不替换源文档。单独的 Worker 按原选区和命中位置核对捕获，支持勾选、试取前三项及停止。缺失组、结果全空、超限均不给出部分文件。匹配原文和模板都能按原序去重，按 UTF-8 字节检查实际输出。缩小窄窗预览占用。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 88 个文件、697 项通过。`find-capture.test.ts` 和 `editor-find.test.ts` 覆盖独立选区、前后文、精度、空组、停止、旧位置及去重容量。隔离 Windows WebView2 中试取、勾选、提取草稿和错误组名提示通过。100 万行按组号去重得到 101 个值，完整模板导出 14,999,999 字节逐行核对通过，停止不改测试剪贴板，超 16 MiB 不覆盖目标。440×610 下试取与列表同时可见。

## 2026-12-28 — 编辑器虚拟查找结果列表、勾选提取与批量书签

**Files:** `app/frontend/src/{editor-find,editor-find.test,find-list,find-output,find-output.test,main}.ts`、`app/frontend/src/find-list.css`、`README.md`、`docs/features.md`。
**Why:** 大量匹配逐个跳转和多光标处理不便。`Alt+Enter` 在查找栏展开结果列表，复用位置索引，按区间记录勾选，直接跳回原文。支持完整匹配、按原行号去重的所在行、附位置的 TSV，可复制、提取新文档、保护式导出和添加书签。文档变化清空旧结果，准备输出时可停止，跨行匹配不漏后续行，书签超限不部分写入。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 87 个文件、687 项通过。`editor-find`、`find-index`、`find-output` 共 22 项通过，覆盖随机勾选区间、跨行去重、Unicode 列号、取消和文档变化。隔离 Windows WebView2 在 100 万次命中间首尾跳转及直达第 643212 处，实际渲染 9 至 13 项，切换标签恢复位置。另实测 455×578 窄窗、Shift 连选、TSV、另存、提取草稿、停止和重开保留第 2、4 行书签。文件选择和剪贴板使用隔离测试回调。

## 2026-12-28 — 桌面内置日志跨批次全量导出与未识别行另存

**Files:** `crates/lumelog-core/src/doc/records.rs`、`app/src-tauri/src/{input,lib,plugins/builtin,plugins/builtin/export,plugins/builtin/export/tests}.rs`、`app/frontend/src/{field-export,field-export.test,ipc,main,parser-fields,parser-fields.test,parser-tools}.ts`、`app/frontend/src/field-export.css`、`README.md`、`docs/features.md`。
**Why:** 导出百万行日志需要保留表格预览之外的记录、字段和长值。五种内置解析方式复用 `lumelog fields` 流式写出，支持范围、选列、严格模式和未识别行另存。自动发现列时复用同一输入，写入后释放解码和编辑缓冲。保留表格的“导出本批”用于排序、筛选、勾选和插件结果。独立暂存与确认可处理停止竞态，提交时复核源和目标，超时清理未确认的临时文件。
**验证:** `cargo test --locked --workspace` 748 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 86 个文件、677 项通过。`plugins::builtin::export` 7 项覆盖 UTF-16 未索引输入、草稿重扫、硬链接、目标冲突、停止和异常原文等。隔离 Windows WebView2 中从 120 万行导出 1,198,797 条 TSV，与命令行结果 58,590,140 字节逐一比对相同，逐行核对 1,203 条异常 JSONL。实测 Esc 停止保留原文件、严格模式首错、427×551 窄窗提示、未保存 20,002 字字段及大整数保真。文件选择器用测试路径代替，读写经过真实桌面后端。

## 2026-12-28 — 流式字段导出与单独提取未识别日志

**Files:** `crates/lumelog-core/src/{fields.rs,fields/stream.rs,fields/stream/tests.rs,bin/lumelog.rs,bin/lumelog/fields.rs}`、`crates/lumelog-core/tests/cli_fields.rs`、`README.md`、`docs/features.md`。
**Why:** 把字段发现、精确值写出、电子表格公式防护和失败处理集中到内核。`lumelog fields --errors-only` 可按原始行号输出未识别原因与解码原文，支持预览、过滤、限列和原子导出。两次扫描时核对列与计数，没有有效输出、写入失败或超长异常原文时保护原有目标。
**验证:** `cargo test --locked --workspace` 741 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-core --lib fields::stream` 和 `cargo test --locked -p lumelog-core --test cli_fields` 共 15 项通过，覆盖断档、列及记录数变化、刷盘失败和错误行筛选。`cargo build --locked --release -p lumelog-core --bin lumelog` 后，120 万行样本导出 1,198,797 条 TSV 与重构前逐字节一致，另逐条核对 1,203 条未识别行的行号和文本。

## 2026-12-28 — 桌面自定义正则拆列、同引擎试跑、本机规则与本批异常回查

**Files:** `app/src-tauri/src/{lib,menu,plugins/builtin,plugins/builtin/preview,plugins/builtin/tests}.rs`、`app/frontend/src/{ipc,keymap,keymap.test,main,parser-fields,parser-fields.test,pattern-rules,pattern-rules.test,pattern-dialog,pattern-dialog.test}.ts`、`pattern-dialog.css`、`README.md`、`docs/features.md`。
**Why:** 通过工控工具、命令面板或自定义按键即可试跑设备私有格式。与 CLI 共用 Rust 命名组解析器，按当前行、文档开头、手填样本或四种示例取样，不用安装插件。规则显式保存至本机，不保存样本。按原始行范围、命名组顺序和原文条件解析，可停止、核对未识别行及导出。修复“未识别”数量对应本批但复查时扫到后续批次、返回后丢失翻页历史的问题。
**验证:** `cargo test --locked --workspace` 735 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 85 个文件、670 项通过。首轮构建发现缺少快捷键动作登记，已补齐。隔离 Windows WebView2 验证未保存编辑、205 MiB 只读日志第 500001 行取样和原文跳转、规则重开与覆盖删除、439×585 窄窗、四种示例、取消选列保留手填样本、120 万行分批解析及停止。第二批 201 条异常按本批范围回查并恢复上一批。未在 macOS 真机测试菜单。

## 2026-12-28 — 按自定义正则命名组逐行拆列及单遍导出

**Files:** `crates/lumelog-core/src/{fields.rs,fields/pattern.rs,bin/lumelog.rs,bin/lumelog/fields.rs}`、`crates/lumelog-core/tests/cli_fields.rs`、`README.md`、`docs/features.md`。
**Why:** 设备自定义行格式也可直接用 `lumelog fields --pattern` 解析。复用编译结果和捕获位置，按原文首次匹配及命名组声明顺序提取，保留空格、前导零及精确小数。支持选列、条件、严格模式、未识别统计和受保护的 CSV、TSV、JSONL 导出。预知列名时一次扫描即可导出。捕获组数量、表达式长度和单行捕获值合计均有限制。
**验证:** `cargo test --locked --workspace` 731 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo test --locked -p lumelog-core --test cli_fields` 9 项覆盖六种编码、可选组、精确文本、无效参数和原目标保护。`cargo build --release --locked -p lumelog-core --bin lumelog` 后在 Windows 用 120 万行合成日志实测统计约 1.09 秒、导出约 1.44 秒，逐格核对 1,198,797 条 TSV 记录和 1,203 条未匹配统计。

## 2026-12-28 — XML 结构校验、保留原始标记的排版与多选区定位

**Files:** `app/frontend/{package.json,package-lock.json}`、`app/frontend/src/{xml-format,xml-format.test,format-plan,format-view,format.worker,formatters,formatters.test,main}.ts`、`README.md`、`docs/features.md`。
**Why:** 旧版重建 DOM 会丢失声明、DOCTYPE 和属性原貌，去掉正文空格或拆开混排内容。将锁文件已有的 `saxes` 6.0.0 作为运行时依赖，在本地 Worker 检查结构并按原始偏移缩进，保留正文、标记、CDATA 及指定保留的空白。可只校验、停止、处理多个选区和复制问题位置，有错时全部保留，成功后一次撤销。自定义实体不展开，不做 DTD 验证，不加载外部资源。
**验证:** `npm --prefix app/frontend ci --dry-run --offline --ignore-scripts --no-audit --no-fund`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 83 个文件、658 项通过。用 Python ElementTree 比对 3,000 组合成样本的结构、属性和文字，重复排版结果稳定。隔离 Windows WebView2 验证双选区有错时保持原文、跳转第 3 行第 8 列、停止、重试、尾行核对和撤销。14 万条记录校验约 0.88 秒，排版约 1.86 秒。

## 2026-12-28 — SQL 排版保留注释边界、引用文本、参数与批次

**Files:** `app/frontend/src/{format-plan,format.worker,format-view,format-view.test,formatters,formatters.test,json-format,json-format.test,sql-format,sql-format.test,main}.ts`、移除原 `json-format.worker.ts`、`README.md`、`docs/features.md`。
**Why:** 防止把 `--` 后一行拼入注释、拆开带前缀字面量、误改引用标识符或参数。保留普通引号、方括号、反引号、美元引用、q 引用和嵌套注释。子查询缩进，保留函数参数。复用本地后台任务、按段核对、可停止、定位和单次撤销，遇到歧义或未闭合内容时不提交局部修改。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 82 个文件、650 项通过。用 Python 内存 SQLite 比较 1,507 条本地生成的查询，排版前后各行结果一致、重复排版稳定。隔离 Windows WebView2 验证注释后的 WHERE、带前缀字面量、命名参数、子查询、未闭合引号定位、选区单独处理和撤销。其他方言仅词法保留测试，未连接数据库服务。

## 2026-12-28 — JSON 精确格式化与 JSON Lines 逐行压缩、校验和定位

**Files:** `app/frontend/src/{json-format,json-format.worker,json-format.test,format-view,format-view.test,formatters,main,navigation}.ts`、`format-view.css`、`README.md`、`docs/features.md`。
**Why:** 避免解析为 JS 对象再序列化时舍入数字、改写指数和转义、重排及合并重复键。迭代校验原始符号，只调整空白。支持多个选区、逐行统计、定位或复制前 1,000 处问题、停止和一次撤销。校验失败不应用任何改动。密集修改按块合并并避开光标、书签和跳转位置。命令面板关闭后恢复焦点，特大文本处理期间可正常移动和停止。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 81 个文件、643 项通过。4,200 组输入与 `JSON.parse` 比对，覆盖 15,000 层、5 万条分段改动、超大整数、重复键、过期结果和多选区。隔离 Windows WebView2 实测 35 万行校验约 0.39 秒、压缩约 0.89 秒、书签和历史回跳、撤销、停止、运行中移动光标后不套用旧结果、坏行定位及错误位置复制。仅本机合成样本，未测其他平台。

## 2026-12-28 — 跨标签跳转历史与上次编辑位置

**Files:** `app/frontend/src/{navigation,navigation.test,editor,keymap,keymap.test,listview,main,querymarks,querypanel,replace-job,save-flow,tabs,tabs.test}.ts`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 查看目录命中、查找、书签或只读大日志后，支持跨文件后退和前进、按文件名与行列筛选历史、回到上次编辑位置。记录主选区方向和只读原始行列，随改动移动，切换后定位来源只记一步。记录留在窗口内存中，重载、切换编码或关闭后清除相关项。保留既有 Alt 方向键操作和输入框按键。
**验证:** `cargo test --locked --workspace` 725 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 79 个文件、630 项通过。隔离 Windows WebView2 验证多次后退前进、上次编辑、插入一行后原位置随之移动、撤销、查找选区、205 MiB 日志第 500001 行第 8 列和第 990011 行、筛选历史、清空、关闭标签和磁盘自动重载。未在 macOS 真机测试菜单。

## 2026-12-28 — 可编辑文档后台查找、命中序号与单次替换

**Files:** `app/frontend/src/{editor,main,editor-find,editor-find.test,find-index,find-index.test,find-marks,find.worker,replace-job,replace-view,replace.worker,replacetools,text-job,text-job.test}.ts`、`editor-find.css`、`README.md`、`docs/features.md`。
**Why:** `Ctrl+F` 使用每标签独立的中文查找栏。多行文字、整词、正则和多段选区均可在本地后台统计或停止。按等间距压缩命中位置，支持序号直达、F3 循环、可见区域高亮、全选最多 5,000 处、按原上下文替换当前项和带条件进入预览。切换或编辑时取消旧任务，选区重叠后拒绝越界替换。短选区很多时分批传输，避免阻塞取消。
**验证:** `npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 78 个文件、622 项通过。首轮 jsdom 异步测量缺少 Range 接口，补齐仅测试环境的空布局后复跑无未处理异常。覆盖 120 组随机索引与 10 万等距命中、重叠选区、过期返回、撤销与停止。隔离 Windows WebView2 实测 100 万行统计约 0.31 秒、末项跳转后 F3 回绕、切换标签保留各自条件、440×590 窄窗、跨行粘贴与路径反斜杠、选区带入预览、多光标、正则捕获替换和撤销、耗时正则停止后再查找。限本机合成样本，未测其他平台。

## 2026-12-28 — 文件对比按处勾选合并与一次撤销

**Files:** `app/frontend/src/{compare-edit,compare-edit.test,compare-list,compare-view,compare.test,ipc,main}.ts`、`compare.css`、`app/src-tauri/src/{compare,compare/blocks,compare/tests,lib}.rs`、`README.md`、`docs/features.md`。
**Why:** 空格勾选一处或多处完整差异，核对源版本、原始行号、目标片段及可编辑状态后，选择合并方向。一次最多 1 万处、两侧文本合计 16 MiB。按完整行处理增删和缺失的末尾换行，保留范围外的相邻行及未勾选内容。单次编辑操作可撤销，不写磁盘。已保存版本与只读日志不能作为写入目标。
**验证:** `cargo test --locked --workspace` 725 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过。前端首次全量测试语言加载与助手预览 4 项超时或受影响，定向 47 项、限 3 个 worker 和默认 `npm --prefix app/frontend test` 复跑均通过，全量 609 项。隔离 Windows WebView2 实测双向、只改勾选的首尾两处、取消、一步撤销与重做、已保存版本、窄窗、增删和末尾换行、局部合并保留相邻行、确认中外部改写拒绝旧合并。直接比对两份原始文件字节未改变。未测其他平台。

## 2026-12-28 — 桌面并排文件对比、差异定位及导出

**Files:** `app/src-tauri/src/{compare,compare/rows,compare/tests,commands,export_file,lib,menu,table}.rs`、`app/frontend/src/{compare-model,compare-list,compare-view,compare.test,ipc,keymap,keymap.test,main}.ts`、`compare.css`、`crates/lumelog-core/src/compare/{align,tests}.rs`、`README.md`、`docs/features.md`。
**Why:** 从 `Ctrl+Alt+D`、右键或命令面板比较文件、已保存版本、草稿或指定行段。后台可停止，对齐后只传可见行，支持切换差异、紧凑视图、长行首次变化定位和原文回跳。末行换行变化与其前的增删分开对齐。复制或带上下文原子导出统一差异，检查源版本、已打开文档和配置路径。切换条件或源更新后旧任务不能恢复失效结果。
**验证:** `cargo test --locked --workspace` 723 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 602 通过。Windows 独立 WebView2 用 UTF-8 / UTF-16 文件验证 F3、末行换行、选区、草稿与已保存版本、复制导出一致、阻止覆盖、外部重载失效和重新对比。两份只读大文件各比较 100 万行，停止后重跑用时约 4 秒，首中末三处均可达，紧凑视图只挂载 3 行，440×590 下回跳右侧第 500001 行。对齐修订后重跑 75 组补丁回放通过。未测其他系统的原生菜单和文件选择框。

## 2026-12-28 — 两份日志逐行对比、差异检查及统一差异导出

**Files:** `crates/lumelog-core/{src/lib.rs,src/compare.rs,src/compare/{align,unified,tests}.rs,src/bin/lumelog.rs,src/bin/lumelog/{diff,output}.rs,tests/cli_diff.rs}`、`README.md`、`docs/features.md`。
**Why:** `lumelog diff` 分别指定编码、行范围，统计插入、删除、修改和忽略行。裁掉相同首尾后用有界编辑路径和唯一行锚点对齐，过密的剩余差异整段标出。保留末行换行状态，支持检查退出码、原始行号及 UTF-8 / LF 统一差异。导出检查两份源文件及硬链接，核验源版本后原子发布。每侧最多 100 万行、64 MiB 解码文本。
**验证:** `cargo test --locked --workspace` 717 通过、1 忽略，含 `compare::tests` 8 项和 `cli_diff` 5 项，随机重复行对照独立最长公共子序列并重建右侧。`cargo clippy --locked --workspace --all-targets -- -D warnings`、`cargo build --locked --release -p lumelog-core --bin lumelog` 通过。Windows 临时目录 75 组随机样本用 `git apply --no-index --unidiff-zero` 回放并比对字节。合成 999999 行中间加一行耗时 0.161 秒，分散修改 1 万行 0.800 秒，开启两项忽略规则 1.446 秒。超过上限报错，限定尾段可比较。未测其他系统。

## 2026-12-27 — 桌面内置日志转表格、选列与坏行核对

**Files:** `app/src-tauri/src/{commands,menu,parser_export,plugins,plugins/catalog,plugins/builtin,plugins/builtin/tests}.rs`、`app/frontend/src/{main,ipc,ipc-doc.test,parser-fields,parser-fields.test,parser-export,parser-export.test}.ts`、`parser-tools.css`、`README.md`、`docs/features.md`。
**Why:** 无需安装插件即可自动识别或指定 JSON Lines、logfmt 键值对和时间级别日志。按原文和行范围提取，显示首个异常和坏行清单，可回原文。新字段按首次出现顺序增加，早期记录导出补齐空列。选列支持查找和排序。每批 20 万行或 64 MiB 单元格文本，按首条未显示记录继续，保留列顺序。保留匹配扩展名的自定义插件优先级，内置格式在后台加载插件期间也能使用。
**验证:** `cargo test --locked --workspace` 704 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 594 通过。Windows 隔离 WebView2 验证 24 位编号、坏行返回、选列排序及 TSV、草稿回跳和编辑失效、440×590 窄窗、原插件三种导出。百万行混合日志前两批原行号连续，第二批保持列次序，实际挂载 27 行。停止保留已到结果，原始行范围 999997–1000000 取到末行新字段。未测试其他系统原生菜单。

## 2026-12-27 — 结构化日志解析与命令行字段提取

**Files:** `crates/lumelog-core/{Cargo.toml,src/lib.rs,src/fields.rs,src/fields/{json,tests}.rs,src/csv.rs,src/csv/write.rs,src/bin/lumelog.rs,src/bin/lumelog/{fields,filter}.rs,tests/cli_fields.rs}`、`Cargo.lock`、`app/src-tauri/src/parser_export.rs`、`README.md`、`docs/features.md`。
**Why:** 从混合台架日志提取 JSON Lines、logfmt 和时间级别日志中的字段。原样保留数字，转义嵌套路径并区分同名点号键，汇总坏行。`lumelog fields` 支持按行号、时间、原文过滤，预览、按序选列、全量导出和严格模式。自动列 CSV/TSV 用两次扫描包含末行稀疏字段，选列或 JSONL 一遍完成。复用防误覆盖及公式形文本保护。
**验证:** `cargo test --locked --workspace` 699 通过、1 忽略，含 `fields::tests` 4 项及 `cli_fields` 6 项，覆盖六种编码、超长整数、引号、宽表、缺列、严格失败和硬链接。`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。`cargo build --release --locked -p lumelog-core --bin lumelog` 后在本机合成百万行混合日志上统计 1.18 秒、自动列 CSV 2.76 秒、两列 CSV 1.49 秒，工作集采样峰值 5.7–5.9 MiB。Python 逐行核对行号、宽度、长编号和第 100 万行首现字段。未测其他系统和真实设备日志。

## 2026-12-27 — 解析插件后台加载、按所选版本启动和结果校验

**Files:** `app/src-tauri/src/{commands,plugins,plugins/catalog,wasmi_host}.rs`、`app/frontend/src/{main,ipc,ipc-doc.test,parserpanel}.ts`、`docs/features.md`。
**Why:** 旧实现启动时在窗口线程重复扫描并初始化插件，列举后交换列次序会把级别放到计数列。现在后台列出插件，启动先返回可取消请求号，只在后端候选文件中定位所选文件，检查文件内容版本、实际元数据和列顺序。JS 和 Wasm 统一检查行号、列数、512 行和 2 MiB 文本批次，显示加载错误和单元格截短数量。保留与内置 CSV 同名的用户插件。
**验证:** `cargo test --locked --workspace` 689 通过、1 忽略，含初始化取消、同名与版本变化、Wasm 非法行及多批尾部。`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 589 通过。Windows 隔离 WebView2 用 650 ms 慢插件并发列举和窗口探测（含主动延时 30 ms），响应 683→37 ms，另一个插件解析 6 行 704→29 ms。列顺序更新提示重载且未显示错列。实测停止初始化、坏插件提示、4097 个表情截短至 4096、勾选导出 CSV/TSV/JSONL。Wasm 用本地合成模块测试，未测其他系统真机。

## 2026-12-27 — 插件结果按显示顺序分批导出 CSV、TSV 和 JSONL

**Files:** `app/src-tauri/src/{parser_export,parser_export/tests,lib}.rs`、`crates/lumelog-core/src/csv/write.rs`、`app/frontend/src/{parser-export,parser-export.test,parser-tools,main}.ts`、`README.md`、`docs/features.md`。
**Why:** 复制和提取限 16 MiB，大表格需要直接写文件。前端只发已勾选行或当前筛选结果，单批至多 2048 行，逐批核对行数和起点。后端复用 CSV 转义及临时文件保护，检查文档版本、配置、已打开文件及别名，失败或停止丢弃临时文件。CSV 和 TSV 含原始行号和表头，对公式形字符串加单引号。JSONL 保留原始字段，拒绝会覆盖数据的重复列键。
**验证:** `cargo test --locked --workspace` 686 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `npm --prefix app/frontend run build` 通过。修正缺少异步返回的测试替身后，`npm --prefix app/frontend test` 589 通过。独立 Windows WebView2 的排序勾选结果用 Python csv/json 读回三种格式。10 万行倒序 JSONL 共 21,877,785 字节，约 3.14 秒，逐行核对行号及计数器。另测 2048 行后中止无临时文件、外部修改保留和源文件拒绝覆盖。未实测 macOS/Linux 或真实 Wasm 插件。

## 2026-12-27 — 插件结果按列筛选、精确排序、跨页勾选和提取

**Files:** `app/frontend/src/{parserpanel,parser-results,parser-job,parser.worker,parser-tools,keymap,main}.ts`、`parser-tools.css`、`{parser-results,parser-tools}.test.ts`、`app/frontend/package{,-lock}.json`、`README.md`、`docs/features.md`。
**Why:** JS 和 Wasm 插件原先只能看结果并点行返回，无法整理后复用。增加命令面板入口、放大与关闭、列/行号/数值/正则及空值筛选，后台可停止，保留上次结果。原始序号索引保证长计数器精确比较、同值稳定、重排后能定位源行。支持键盘和 Shift 连选、右键同值、复制或提取 TSV（16 MiB），单元格换行不再覆盖相邻行。表头直接由列定义生成，移除唯一使用的 table-core 依赖。文档查看器沿用分页，不显示插件操作。
**验证:** `npm --prefix app/frontend run build` 和 `npm --prefix app/frontend test` 584 项通过，主包约 742 → 710 kB，仍有 Vite 大包提示。独立 Windows WebView2 + 合成 QuickJS 插件验证 12 万行只绘制 28 行，排序约 0.28 秒，慢正则停止约 31 ms，筛出 3 万行、全选复制含表头共 30001 行，修改源文档后清除结果。另测 16 位相邻计数器、空值、右键、Shift 连选、重排后回跳第 6 行和提取新标签。未在 macOS/Linux 或真实 Wasm 插件上实测。

## 2026-12-27 — 保存时定位编码损失、保留 UTF-8 副本和可撤销的问号替换

**Files:** `crates/lumelog-core/src/{encoding/mod,doc/save}.rs`、`app/src-tauri/src/{commands,dto}.rs`、`app/frontend/src/{save-flow,save-loss,save-dialog,editor,ipc,main}.ts`、`{save-flow,save-loss,editor}.test.ts`、`styles.css`、`docs/features.md`。
**Why:** 旧版确认后磁盘写为问号，编辑器仍显示原字且标成已保存。现在显示受影响的数量、首处行列、字符及 Unicode 编号，可直接定位、改用 UTF-8 或另存无损副本。UTF-8 确认同样核对磁盘和编辑版本，副本拒绝指回源文件或硬链接。显式选问号后同步保存点，一步撤销找回原文，写入期间继续录入的内容仍保持未保存。外部冲突可直接另存并切换至副本。
**验证:** `cargo test --locked --workspace` 682 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 578 通过。独立 Windows WebView2 实测首处定位、取消、GBK 两处替换及撤销重做、UTF-8 改存、二次外部写入拦截、拒绝同路径、Ctrl+Alt+S 冲突另存保留两个版本。自动测试覆盖 5000 行书签、2.5 万次密集替换、1024 种字符、二次选路径期间的编辑。文件选择器使用测试路径，未实测 macOS/Linux。

## 2026-12-27 — 大文本旧编码单遍转换和保存内存优化

**Files:** `crates/lumelog-core/src/{encoding/mod,doc/save}.rs`、`crates/lumelog-core/benches/core_bench.rs`。
**Why:** 一处不能表示的字符会触发整份日志逐字符重编码。改用同一个编码器和可复用输出切片，每处异常只写一个问号，并避免密集异常反复访问剩余内存页。LF 正文直接借用，混合行尾一次转换，编码后立即释放换行缓冲。基准覆盖普通、末尾单处和密集不可表示字符。
**验证:** `cargo test --locked --workspace` 680 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和 `cargo bench --locked -p lumelog-core --bench core_bench -- --quick` 通过。九种旧编码逐字节对照、GB18030 多次扩容、孤立 CR 与 CRLF 组合均通过。Windows 同机独立发布版各 4 次，11,340,004 字节 GBK 输入末尾 1 处异常约 716–765 ms → 151–153 ms，4,250,000 字节含 50 万处约 151–176 ms → 19–20 ms。输出长度、校验值和计数一致。与全量测试并行的 Criterion 快测两项约 257 ms 和 36 ms，耗时受负载影响。未测试其他平台。

## 2026-12-27 — 保存确认只覆盖用户看到的磁盘版本

**Files:** `crates/lumelog-core/src/{doc/save,doc/output,error}.rs`、`app/src-tauri/src/{commands,dto}.rs`、`app/frontend/src/{ipc,ipc.test,main}.ts`、`docs/features.md`。
**Why:** 复现用户确认覆盖第一个外部版本时又出现第二个同长度版本，旧的强制重试会覆盖第二版。交互保存的冲突和编码提示现在带有本次版本标识。重试核对文件身份、全文件内容、路径、正文、文档版本、编码及行尾，提交前再检查一次。条件变化时不写入，保留编辑并要求重新保存。仅需确认时增加全文件校验，普通保存和导出仍用元数据和首尾样本。
**验证:** `cargo test --locked --workspace` 677 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build` 通过，`npm --prefix app/frontend test` 565 通过。新增回归覆盖同大小同时间中部改写、写入中变化、删除重建、草稿另存时目标出现、编码提示和冲突并存、无版本及过期重试。独立 Windows WebView2 验证两次外部写入后第二版和脏标记保留，再次确认才成功；退出叠层、保存及重载时继续编辑、撤销均通过。未实测其他系统，最终检查与系统重命名之间仍有极短竞态窗口。

## 2026-12-27 — 修复工具弹窗遮挡退出保存与外部冲突确认

**Files:** `app/frontend/src/{save-dialog,save-dialog.test,drafts,main}.ts`、`styles.css`。
**Why:** 已打开原生对话框时，旧 div 保存提示即使提升层级也不可点击，退出流程等待一个无法操作的按钮。两种确认改用原生对话框置于当前工具上方，共用 Tab 循环、取消、去重和焦点恢复。批量保存遇到冲突时完整显示目标路径及风险，默认焦点放在取消。
**验证:** `npm --prefix app/frontend run build` 和 `npm --prefix app/frontend test` 564 项通过。独立 Windows WebView2 通过窗口关闭请求复现并验证鼠标命中和焦点由 false 变为 true。覆盖替换预览和书签列表、取消退出和另存为、冲突默认取消、重新加载磁盘并核对正文。`save-dialog.test.ts` 覆盖原生取消、重复请求、嵌套焦点恢复、路径按文本显示。未实测 macOS/Linux。

## 2026-12-27 — 可停止的替换对照预览、多选区和生成副本

**Files:** `app/frontend/src/{replacetools,replace-job,replace-list,replace-view,replace.worker,text-job,main,keymap,virtualscroll,bookmark-list}.ts`、`replace-view.css`、`{replacetools,replace-view,text-job,keymap,virtualscroll}.test.ts`、`README.md`、`docs/features.md`。
**Why:** 旧预览漏报跨行后的行号，跳过的空匹配仍可能写入，应用时重算并重写整段，还可能卡住界面。Ctrl+H 或右键打开对照预览。后台扫描不可变快照，独立处理多选区，支持整词、捕获组、逐行锚点和可选零宽插入。可勾选、连选、反选、回原文，替换只提交预览过的改动，或生成独立草稿。条件变化和取消会终止旧任务。窄窗口缩放保留替换与书签列表当前项。
**验证:** `npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 561 项通过。Windows WebView2 验证 3 选 2、撤销、跨行副本、选区、跳转、640×400 和三个主题。合成 10 万行 10 万处测试预览约 0.33–0.47 秒，只绘制 18 行，应用约 0.84–1.03 秒，一步撤销 0.50–0.78 秒，慢正则停止约 15–31 毫秒。350 万处计数后整批拒绝。另在独立 WebView2 加载生产 dist 资源验证逐行前缀、撤销和命名分组。未打包安装或在 macOS/Linux 实测。上限 10 万处改动、插入合计 33,554,432 个 UTF-16 码元，生成副本限 16 MiB。

## 2026-12-27 — 右键剪贴板防止延迟误改、多光标和查找框修复

**Files:** `app/frontend/src/{clipboard,clipboard.test,main}.ts`、`styles.css`、`docs/features.md`。
**Why:** 等待剪贴板时切换文档或输入新内容，旧操作仍会删除或覆盖先前的范围。编辑器和表单现在核验原文、选区、焦点、读写状态和最新请求。支持多选区、整行去重、等行数分发、CRLF 光标偏移和单步撤销。输入框优先于所属编辑器，隔离搜索面板层级，保护密码和只读字段，支持输入长度限制。
**验证:** `npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 552 项通过，含 `clipboard.test.ts` 15 项。Windows WebView2 使用替身剪贴板复现剪切后误删、粘贴错位和查找框操作正文，修复后通过。另验证查找框菜单点击与撤销、末行剪切、CRLF 加表情后继续输入、延迟时切换标签。未调用系统剪贴板，未测 macOS/Linux。本批仅前端和文档。

## 2026-12-27 — 书签列表、查询批量标记和按上下文提取

**Files:** `app/frontend/src/bookmark-{model,list,view}.ts`、`bookmark-view.css`、`bookmark-{model,view}.test.ts`、`{editor,editor.test,main,keymap,ipc,recordview}.ts`、`app/src-tauri/src/{lib,menu,export_file,selection,ai/reply}.rs`、`README.md`、`docs/features.md`。
**Why:** 逐个跳书签难以汇总现场片段。Ctrl+Shift+F2 打开虚拟列表，可搜索行首和精确行号、勾选、定位、批量添加查询直接命中、移除与撤销。按原行号合并前后文并排除隐藏行，支持带号复制、提取和导出。编辑器读取未保存快照、保持书签内部锚点、应用当前换行并按 UTF-8 写出。只读使用有界预览和原字节流式导出。共享内存文本导出保护配置和打开文件，选行导出发布前复核标签与源版本。
**验证:** `cargo test --locked --workspace` 672 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 537 项通过。Windows WebView2 实测 CRLF、未保存编辑提取、批量撤销、300 万行索引中打开、仅显示 11 和 21 行时前后各 50 行仍只导出两条、双击定位第 2500001 行。2000 个书签仅绘制 19 行，540×355 可用。212992025 字节超长行复制触发限额、导出逐字节相同。未在 macOS/Linux 实测。预览限 320 个 UTF-16 码元，复制、提取和编辑器导出限 16 MiB。

## 2026-12-27 — 只读大日志书签与编辑器跨会话修复

**Files:** `app/frontend/src/{bookmarks-store,editor,keymap,listview,main}.ts`、`styles.css`、`{bookmarks-store,editor,keymap,listview-dom}.test.ts`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`。
**Why:** 原先只读视图没有书签，编辑器 Ctrl+F2 绕开保存回调且书签栏未刷新。现在两种视图可点行号旁书签栏、用右键、命令面板或自定义快捷键操作。只看查询结果时在可见书签中循环，行查询定位与跳行选中对应原行。索引完成前保留已有的远处书签。编辑中跟随原文字位，合并行去重，重载按行恢复，成功保存时才持久化变动后的行号。每文档 2000 条，超限与存储失败提示。
**验证:** `cargo test --locked --workspace` 670 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 516 项通过，含菜单契约、换行分步输入与撤销、稀疏结果和未索引占位行。Windows WebView2 复现快捷键重开丢失后验证恢复，鼠标、键盘、未保存放弃、保存与另存为均通过。300 万行日志重开跳回第 2500001 行，筛选后只在 11、21 行循环，隐藏项保留。未在 macOS 操作原生菜单，外部改动按行号恢复，不追踪文件外部的内容移动。

## 2026-12-27 — 助手可中断网络等待、识别中断回复并保护另存文件

**Files:** `app/src-tauri/src/ai.rs`、`ai/transport.rs`、`ai/transport/{decoder,tests}.rs`、`ai/reply.rs`、`app/src-tauri/Cargo.toml`、`Cargo.lock`、`app/frontend/src/aipanel{,.test}.ts`、`ipc.ts`、`ipc-doc.test.ts`、`docs/features.md`。
**Why:** 旧停止只在下一次读之前生效，响应头、正文或错误信息迟迟未到时界面继续等待。现在按请求注册可唤醒的取消句柄、独立通道和单次结束通知，本地回环不使用系统代理。分块合并渲染，限制响应、单行、正文及模型列表，接受完整 JSON，缺少结束标记和完成原因时提示不完整。中断的正文可复制、另存，不进入后续历史。回复另存在同目录暂存并检查目标、已打开文件和应用配置及其硬链接。
**验证:** `cargo test --locked --workspace` 670 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 508 项通过。独立 Windows WebView2 配合 127.0.0.1 模拟服务，响应头、正文间隙与 401 正文停顿时取消由约 1.69 秒降为 12–15 毫秒，面板点击停止后 31 毫秒恢复，复制和另存均无状态标记。12000 段 132000 字节流和 1350000 字节完整 JSON 长度相符，截断与超长正文报错，已打开文件和配置硬链接未覆盖。未测试外部模型服务、真实代理或其他系统。

## 2026-12-27 — 共享设置防覆盖、保留手工配置和错误行提示

**Files:** `app/src-tauri/src/config.rs`、`config/tests.rs`、`commands.rs`、`keymap.rs`、`recovery.rs`、`ai.rs`、`ai/endpoint/tests.rs`、`lib.rs`、`app/src-tauri/Cargo.toml`、`Cargo.lock`、`app/frontend/src/ipc{,.test}.ts`、`docs/features.md`。
**Why:** 快捷键、崩溃恢复和 AI 设置曾独立读改并截断同一文件，旧测试还会将损坏的 TOML 重建为单个设置。现在后台串行重读并用已锁定的 toml_edit 局部修改，同目录暂存、全量复核原文和目标版本后发布。保留其他分区、未知键、注释、BOM 和常用换行，遇到格式异常仅提示位置与修复路径。已打开的配置及硬链接、只读文件和符号链接均拒绝替换。接口手改后失配的旧 Key 须明确清除或填新值。
**验证:** `cargo test --locked --workspace` 662 通过、1 忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`npm --prefix app/frontend run build`、`npm --prefix app/frontend test` 503 项通过。含同时间同大小中段改写、删除和新建空文件、并发、错误脱敏、行尾注释与内联表。独立 Windows WebView2 同发 12 个绑定及恢复、未启用的 AI 设置，全部落盘，打开中阻止重置，坏配置提示第 2 行且字节未变。未访问外部 AI，未在 Unix 运行或模拟断电。

## 2026-12-27 — AI 设置隔离接口凭据与历史、发送前核对目标

**Files:** `app/src-tauri/src/{ai,ai/endpoint,ai/endpoint/tests}.rs`、`app/frontend/src/{aiendpoint,aiendpoint.test,aisettings,aisettings.test,aipanel,aipanel.test,ipc}.ts`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原设置页在切换接口后仍保留输入口令和启用确认，后台留空会复用旧凭据，127 开头的域名被误判为本机。改用 HTTP 地址解析，按规范化的接口绑定已保存 Key，切换地址需填写新值或明确清除，阻止重定向、误带旧历史和过期地址请求。测试连接明确会保存，地址变更后丢弃旧模型列表。保留已有版本路径和显式接口路由，修复 `/paas/v4` 被错误拼接 `/v1`。
**验证:** 新增三项设置回归先复现再通过。`ai::endpoint::tests`、`ai::stream_tests`、`aiendpoint.test.ts`、`aisettings.test.ts` 和 `aipanel.test.ts` 验证协议、主机、端口、路径、IPv6、模型变化、迟到回复和本机 HTTP 307。`cargo test --locked --workspace` 656 项通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test` 502 项通过。独立 Windows WebView2 使用内存模拟设置和虚构 Key 实测切换及清除，无外部服务请求。未测真实服务、其他系统。旧文件未记录绑定时按原地址读，保存后补记。Key 仍明文保存在本机配置文件。

## 2026-12-27 — 文件片段发送前可编辑预览、离线取样早停与上下文限额

**Files:** `app/src-tauri/src/{lib,issues,issues/sample,issues/sample/tests}.rs`、`app/frontend/src/{main,ipc,aipanel,aipanel.test,aitasks,aitasks.test,aiscenario,aiscenario.test,aipreview}.ts`、`app/frontend/src/aipreview.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 实测旧搜索在首批到达前就报告完成，停止编号在全文件扫描后才返回，单条 8 万字符也原样保留。助手改用本地独立游标取样并复用告警分类，找到第 201 条候选提前结束。文件片段默认只附文件名，可检查主机、模型、系统指令与历史、编辑正文或取消。选中行优先于前后文，限制 200 行，含本轮提示及补充要求限 40000 个 UTF-16 码元，历史按最近整轮匹配 64 条和 400000 字节上限。准备阶段允许停止，文档、选区、查询或设置变化阻止过期发送。
**验证:** `issues::sample::tests`、`aitasks.test.ts`、`aiscenario.test.ts`、`aipanel.test.ts` 覆盖恰好命中 200 条、草稿、长行、表情、隐藏行、编辑预览、历史取舍和过期取消。`cargo test --locked --workspace` 651 项通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test` 495 项通过。独立 Windows WebView2 使用页面内模拟接口，20420 行密集样例只读 201 行，预览 163 行，编辑后仅收到替换正文。实测 228 MB 无命中扫描停止与切换标签、查询、未保存选区、640×400 通过。无外部 AI 调用，未测真实服务与 macOS/Linux。普通对话仍按 Enter 发送。

## 2026-12-27 — 桌面离线错误汇总、查询联动、定位示例与筛选导出

**Files:** `app/src-tauri/src/{lib,menu,input,query,issues,issues/tests}.rs`、`app/frontend/src/{main,ipc,querypanel,issuemodel,issuemodel.test,issuelist,issueview,issueview.test}.ts`、`app/frontend/src/issueview.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 直接在编辑器和索引中的日志里找高频故障，支持从行查询切入并排除前后文。后台借用解码缓冲逐行扫描，按批验证分组结果。各标签独立停止、保留、筛选、排序、跳首末及中间示例，未分组行仍计数且可定位。查询或内容变化清除相关结果，复制 TSV、提取草稿、CSV 导出按界面顺序，保护表格公式前缀和已打开源文件。
**验证:** `issues::tests`、`issuemodel.test.ts`、`issueview.test.ts` 覆盖未索引 UTF-16、查询范围、分批中断、停止、目标保护、失效和虚拟列表等。`cargo test --locked --workspace` 648 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test` 486 项通过。独立 Windows WebView2 实测未存草稿、切标签和表格、查询仅统计命中、三主题、640×400 布局。自建 300 万行调试版折叠约 11.8 秒，计数与 CLI 一致，停止重扫保留旧结果。20420 行不同候选显示 20000 组、420 行未分组，跳到第 20001 行，导出 20001 行（含表头），筛出 10 组可完整复制。未在 macOS/Linux 实机验证。关键词为初筛，单条 200 MiB、分组键 16 MiB、超 16 KiB 的记录仅计数。

## 2026-12-27 — 离线日志错误与告警分组、命令行 JSONL 和 CSV 报告

**Files:** `crates/lumelog-core/src/{lib,issues,issues/classify,issues/tests,csv/write,bin/lumelog,bin/lumelog/filter,bin/lumelog/issues}.rs`、`crates/lumelog-core/tests/cli_issues.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 无需连接外部服务即可按中英文级别和常见故障关键词找候选。每行只计一次，可复用范围、时间和行条件，按原文、去时间戳或合并可变字段分组，保留 CAN ID 和故障码。`lumelog issues` 返回各组次数、首末行、时间和代表行，支持只计数与受保护的 CSV 导出。分组键与样例分别限制，超限仍计入独立总数和未分组数。
**验证:** `issues::tests`、`cli_issues` 共 11 项，含六种编码、级别优先级、配置值排除、跨午夜、UTF-16 列、截断样例不合并、分组饱和和硬链接保护。`cargo test --locked --workspace` 644 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`cargo build --release --locked -p lumelog-core --bin lumelog` 通过。Windows 自建 218116800 字节、300 万行样本，归并约 0.75 秒、峰值约 5.6 MiB，准确计出 270000 警告、24000 错误、6000 致命。4294967460 字节、33554435 行只计数约 8.35 秒、峰值约 5.1 MiB。未测其他平台和现场语料。关键词可能误报或漏报，单条限 200 MiB，分组限 20000 组、16 MiB 键，超过 16 KiB 的行仅计数。

## 2026-12-27 — QuickJS 文件开头和选中行试跑、原文与输出对照

**Files:** `app/src-tauri/src/{lib,script,script/preview,script/preview/tests}.rs`、`app/frontend/src/{ipc,main,script-ui,script-ui.test,script-preview,script-preview.test}.ts`、`app/frontend/src/script-ui.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原本要选目标并跑全文才能发现脚本把哪些行写错。预览与导出共用执行器，不创建目标或临时输出。可按原行号试跑文档开头、编辑器多选区或只读列表可见选区，对照改写、空行、跳过、报错行，跳回原文、复制或提取结果。编辑、换范围或源文档变化清除预览，停止及失败不允许提取前缀，停止后恢复键盘焦点。
**验证:** `script::preview::tests`、`script-preview.test.ts`、`script-ui.test.ts` 覆盖预览与导出一致性、UTF-16 不连续选区、空行、超长记录和取消。独立 Windows WebView2 实测未保存中文及表情的选区、复制与新草稿、脚本异常行、三主题和 640×400 通过。3000001 条日志末 6 条试跑约 30–50 ms，点行号回到最后一行。顶层死循环约 60 ms 停止或约 5 秒超时。`cargo test --locked --workspace` 633 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test` 478 项通过。未在 macOS/Linux 实机验证。每次试跑独立初始化，限 200 行、输入输出各 2 MiB，选区试跑不累积之前的脚本状态。

## 2026-12-27 — 脚本库防覆盖、未命名保存、模板和退出保护

**Files:** `app/src-tauri/src/{commands,script,script/store}.rs`、`app/frontend/src/{main,ipc,script-library,script-ui,script-ui.test}.ts`、`app/frontend/src/{script-ui,styles}.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 实测同名“新建”会把原脚本静默换成模板。现在新建及另存只允许新目标，保存和删除校验读取时的完整字节版本，拒绝修改已在标签打开的脚本。更新保留可无损编码的原格式，限制脚本大小。按需加载的管理器支持未命名、名称筛选、刷新与重载、六个模板、另存、快捷键、修改提示与退出确认。运行绑定打开管理器时的文档，提前停止和过期回调互相隔离。
**验证:** Windows 独立 WebView2 复现并验证同名保护，外部改写后保存、删除均被拦截，另存、取消关闭、退出确认和已打开标签保护通过。真实 QuickJS 逐一运行 6 个模板，中文、表情、重复行、空行、JSONL 零值输出字节一致。检查三主题和 640×400、504×435 等布局。`script::store::tests` 覆盖并发、等长且修改时间相同的中段改动、BOM/GBK/UTF-16 和大小限制。`script-ui.test.ts` 10 项通过。`cargo test --locked --workspace` 628 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test` 471 项通过。未在 macOS/Linux 实机验证。跨进程文件检查与最后一步替换或删除之间仍有短暂竞态窗口。

## 2026-12-27 — CAN、脚本与解析插件使用当前文档，并完整读取索引中的文件

**Files:** `crates/lumelog-core/src/doc/{records,source}.rs`、`app/src-tauri/src/{input,input/tests,lib,commands,dto,can_export,plugins,script,wasmi_host}.rs`、`app/frontend/src/{main,lineinput,lineinput.test,ipc,ipc-doc.test}.ts`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原先编辑器已将 0x101 改为 0x202 和 0x303 时，CAN 面板和导出仍读出 0x101。原读行器还会把索引前缀当作全文。现在草稿、未保存文本或单独 CR 规范化后的文档走编辑器快照，其余使用独立文件游标读取完整记录，取消可中断无效行和长行，结束检查版本和读错误。CAN 停止支持早于请求编号，任务间隔离旧回调，成功须收齐帧或插件行。编辑和更换 DBC 后清除旧表格。CAN、BLF 与脚本输出启动时及发布前保护其他已打开文档。
**验证:** Windows 独立 WebView2 复现旧值并确认修复，未保存文本、草稿的帧 ID 与原行号、ASC 筛选 CSV / JSONL、切换标签、编辑失效和覆盖其他标签保护通过。实际运行自建 JS 插件和 QuickJS 脚本，中文、表情、空行及行号一致。256000015 字节自建日志在索引中启动解析，跳过 100 万行后找到末帧，停止约 16 ms，取消导出保留旧目标并另存部分结果，完整导出原行号 1000001。`input::tests`、`cancellation_inside_a_record_does_not_return_its_suffix_as_a_new_line`、`lineinput.test.ts`、`ipc-doc.test.ts` 等通过。`cargo test --locked --workspace` 623 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test` 465 项通过。未实测 macOS/Linux 和第三方 Wasm 桌面插件，Wasm 运行器由 Rust 测试覆盖。每条源记录限 200 MiB。

## 2026-12-27 — 只读大日志逐处查找、附近预览和序号直达

**Files:** `crates/lumelog-core/src/{search.rs,search/navigation.rs,search/navigation/{capture,nearby,tests}.rs}`、`app/src-tauri/src/{lib,commands,logfind,logfind/tests}.rs`、`app/frontend/src/{main,listview,ipc,ipc-doc.test,logfind,logfind.test}.ts`、`app/frontend/src/logfind.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 之前只读列表按 Ctrl+F 没有查找入口，行查询无法逐个定位同一行内的多个匹配。现在按原始行与 UTF-16 列定位，支持大小写、整词、逐行正则、F3 双向循环、输入序号、进度与停止。先预览起点附近每侧最多 64 处，后台按命中块记数，按需取至多 128 个位置。只看结果时默认限制在可见区间并跳过大段隐藏内容。文件变化、换条件和关闭标签会清理关联任务，防止旧回包覆盖新位置。
**验证:** `cargo test --locked --workspace` 618 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test` 458 项通过。`search::navigation` 9 组覆盖多编码跨块、密集非重叠、零宽和末尾空行、预览序号、跳过隐藏字节、取消与失效。`logfind::tests`、`logfind.test.ts`、`ipc-doc.test.ts` 验证任务归属、早停、乱序回包与键盘。Windows 独立 WebView2 调试版在 300 万行第 2500001 行查找 batch，首次显示约 11 秒降至 0.05 秒，约 13 秒统计完 300 万处，期间逐处导航并保留位置。筛 8 行耗时约 2.61→0.31 秒（含固定等待 0.24 秒）。另测三主题、最窄 395px、行查询 F3、编辑器独立查找、跨页表情和第 65535 列。未测 macOS/Linux 桌面。正则按行且单行上限 200 MiB，查找词上限 8192 个 UTF-8 字节，限 10 万个可见区间和 1048576 个命中块。

## 2026-12-27 — 重新打开误关的标签并恢复每份文件的阅读位置

**Files:** `app/src-tauri/src/{commands,menu}.rs`、`app/frontend/src/{main,session,session.test,startpage,startpage.test,keymap,keymap.test,ipc,ipc-doc.test}.ts`、`app/frontend/src/startpage.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 旧会话只恢复路径和活动标签，停在第 99 行第 7 列重开后回到第一行。新增 `Ctrl+Shift+T`、标签栏右键与起始页入口，在原位置重开磁盘文件。最多记住本窗口 20 个已关闭文件，排除草稿和丢弃内容，移除历史同步移除记录。会话兼容旧数据，保存主光标或只读顶部源行、手动编码和语法，序列化时只取允许字段。恢复期间避免半途覆盖旧列表，手动编码在索引前应用，后台标签等索引和激活后还原。
**验证:** Windows 独立 WebView2 复现并回归第 99 行第 7 列，另测第 150 行第 6 列与纯文本模式、GB18030、内容变短且含表情、明确丢弃改动不带回、关闭右侧后逐个重开还原 4 个标签顺序、缺失文件不挡下一项、清空历史同步起始页、300 万行只读日志重开和会话切换后首行仍为 2500001。`remembered_encoding_is_used_before_the_first_index_step`、`session.test.ts`、`startpage.test.ts`、`ipc-doc.test.ts`、快捷键和菜单契约等通过。`cargo test --locked --workspace` 606 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test` 451 项通过。未测 macOS/Linux 及第三方语法插件的实际恢复。只保存位置，不恢复选区和撤销记录。

## 2026-12-27 — 大量标签的切换、排序、同名区分和批量关闭

**Files:** `app/frontend/src/{tabs,tabs.test,tabdrag,contextmenu,contextmenu.test,keymap,keymap.test,main}.ts`、`app/frontend/src/styles.css`、`app/src-tauri/src/menu.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 复现两份同名日志看不出所属项目、关闭第 2 张跳第 4 张、Ctrl+Tab 与拖动无效。标签栏和侧栏显示区分同名文件所需的上级目录，关闭优先选右邻。新增双向循环、左右移动的可配置快捷键，支持鼠标滚轮、指针拖动、边缘自动滚动、Esc 取消。只移动标签元素，保留文档和撤销栈。右键菜单支持关闭右侧、移动到两端，复用未保存确认。修复子菜单键盘导航无法进入子项及小窗口菜单项被挤扁。
**验证:** `tabs.test.ts` 4 项、`contextmenu.test.ts` 2 项新增用例均先失败后通过。独立 Windows WebView2 中实测同名文件、正反切换、移动、鼠标与中键关闭、保存或取消关闭右侧、拖动取消、拖动后撤销、侧栏与会话顺序。20 个文件从首项拖到末尾，自动横向滚动 2438 像素，重新加载会话顺序一致。键盘逐级进出子菜单、执行后回到编辑器、640×400 最末菜单项可见通过。前端 `npm run build`、`npm test` 447 项、`cargo test --locked --workspace` 605 通过（1 个手动基准忽略）、`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。未测 macOS 原生菜单、Linux 和触屏设备。

## 2026-12-27 — 起始页、快速打开、固定常用文件与窄窗口布局

**Files:** `app/src-tauri/src/{recent,commands,lib,menu}.rs`、`app/frontend/src/{startpage,startpage.test,main,session,keymap,keymap.test,ipc,ipc-doc.test}.ts`、`app/frontend/src/{startpage,styles}.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 关闭最后一个标签后中心空白，命令面板只列 10 条路径。新增起始页的常用操作和 `Ctrl+P` 快速打开，支持已打开文档、草稿、固定项和历史的路径多词筛选、键盘导航、复制路径、显示文件和移除记录。标签、侧栏可固定文件。保留 `recent.json` 的 20 条路径数组，另存最多 20 项 `pinned.json`，互斥更新并同目录暂存替换。读取新列表不探测目标路径，失效项可重试或移除。清空历史先确认并保留固定项，恢复会话不回填历史。小于 880 像素时可临时展开一个侧栏，不更改大窗口偏好。
**验证:** 独立 Windows WebView2 测试目录复现空工作区、640×400 中间只剩 60 像素。调整后最小窗口中间可用 640 像素，测试展开侧栏和放大恢复、三种主题无横向溢出。同名日志按目录定位、打开顺序、未保存草稿焦点与内容、失效路径提示及移除、复制路径、取消和确认清空、恢复两份文件不写回历史、重启保留固定项、标签与侧栏操作通过。文件选择、清空确认和剪贴板使用替身。`recent::tests` 8 项含并发记录、损坏数据和源文件保护。`startpage.test.ts`、`ipc-doc.test.ts`、`keymap.test.ts`、`menu-contract.test.ts` 等通过。`cargo test --locked --workspace` 605 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test`（441 项）通过。未实测 macOS/Linux、断开的网络盘和原生输入法。

## 2026-12-27 — 只读日志定位到列，完整行浏览器支持跨页查找和跳转

**Files:** `crates/lumelog-core/src/doc/{mod,selection,selection/locate}.rs`、`app/src-tauri/src/{selection,lib}.rs`、`app/frontend/src/{recordindex,recordindex.test,recordview,recordview.test,ipc,listview,listview-dom.test,main,jump,jump.test}.ts`、`app/frontend/src/{recordview,styles}.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 此前在目录查找中选择超长行末尾的命中，只读视图仅显示行首。现在目录结果和 `Ctrl+G` 行列定位会横向滚动到目标，深列或超长匹配直接打开对应分页。等待索引时保留每个标签的定位请求。完整行支持 `Ctrl+G` 行内列号、整行区分大小写的字面查找、前后循环跳转和停止。后端跨页流式解码，只返回命中页计数、首尾偏移和列号，前端仅还原当前页内的位置。修复慢速翻页被查找抢先时页脚挂起、首次查找无结果时正文空白的问题。
**验证:** Windows 独立 WebView2 自建 203 MiB 超长行复现旧行为后，通过目录结果和 `Ctrl+G` 定位到第 3251 页第 85196813 列，整行查找首尾、停止、Esc 关闭通过。另测第 283 列横向滚动、跨页 `FE🚗MF` 三处双向循环、表情内部列号校正、21844 处重复命中。`recordview.test.ts` 两项异步回归修复前失败、修复后通过。`recordindex.test.ts`、`listview-dom.test.ts`、核心 `selection::locate` 和桌面 `selection` 等通过。`cargo test --locked --workspace` 601 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 通过。全量测试曾遇语言包加载超过 5 秒，单文件和 3 个工作进程均通过，未修改时限，最终默认 `npm test` 435 项通过。整行查找词限 8192 个 UTF-8 字节，最多 131072 个命中页，跨页只高亮起始页片段。未测 macOS/Linux。

## 2026-12-27 — 桌面跨文件查找支持大日志、按路径跳转、筛选和复用结果

**Files:** `app/src-tauri/src/{fif,commands,dto,lib,menu}.rs`、`app/frontend/src/{findfiles,findfiles.test,findresults,ipc,ipc-doc.test,keymap,keymap.test,main}.ts`、`app/frontend/src/findfiles.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 旧弹窗把结果相对路径直接当文件打开，超过 64 MiB 的日志被跳过，后端 10,000 项里只能看到前 1,000 项。桌面接入分块目录搜索，可选编码、文件通配符、整词、范围和计数，显示进度与跳过原因。任务开始即发送取消编号，分组传输并校验序列及数量。独立弹窗虚拟滚动、保留结果、路径和预览筛选、复制和生成清单。`Ctrl+Shift+H` 打开，`F4` / `Shift+F4` 按绝对路径导航，核对编辑内容后选中，保护未保存修改，等待只读文件索引后定位原行。
**验证:** Windows WebView2 独立调试窗口与测试文件选择器、剪贴板替身。旧版嵌套路径打开失败、长行预览看不见关键词、69,350,014 字节日志缺失三项复现后回归通过。UTF-16 第 2 行第 762 列与大日志第 950001 行互跳选中、保留未保存修改、筛选清单及草稿、显式 GBK、失效路径、错误正则、三主题窄窗口、50,000 项末条、950,000 行只计数、4 GiB 文件零命中停止及索引完成自动定位第 33554435 行通过。`fif::tests`、`findfiles.test.ts`、`ipc-doc.test.ts`、`keymap.test.ts` 等通过。`cargo test --locked --workspace` 597 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 及 `npm test`（427 项）通过。未测 macOS/Linux 和真实系统剪贴板。清单仅含预览，限制约 8 百万 UTF-16 单元。只读视图本批定位到行。

## 2026-12-27 — 目录查找分块扫描混合编码大日志，命令行输出命中位置与跳过原因

**Files:** `crates/lumelog-core/src/{fif,fif/matcher,fif/scope,fif/tests,doc/records,bin/lumelog,bin/lumelog/find}.rs`、`crates/lumelog-core/tests/cli_find.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原目录查找整文件读取、只返回相对路径和行首，超长行看不见关键词且单文件内不能取消。新增分块读取和行内解码，保留实际命中附近的预览、UTF-16 高亮范围、原行列、绝对路径和编码。支持文件名及路径通配符、整词、正则、逐文件编码识别、取消、限制与分类诊断。`lumelog find` 默认不限制文件大小，输出每行首处命中及汇总。`--max 0` 扫描全部并只统计。保留原适配器供旧桌面接口过渡。
**验证:** `fif::` 14 项、`cli_find` 4 项通过，含 UTF-16 拆字、跨块整词边界、长行、真实 U+FFFD 和解码错误、二进制、精确上限、取消和参数校验。`cargo test --locked --workspace` 594 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、`cargo build --release --locked -p lumelog-core --bin lumelog` 通过。Windows 自建样本按 JSONL 核对嵌套目录第 950001 行与 UTF-16 第 2 行第 762 列、212992025 字节单行第 85196813 列、4294967460 字节文件第 33554435 行。后者本机单次 3.78 秒、峰值工作集 5.15 MiB。300 万命中只计数正确。正则单条上限 200 MiB，超出时实测提示并继续命中末行，退出码 1。未测 macOS/Linux 和网络盘，本批未更新桌面调用。

## 2026-12-27 — 桌面表格按需读取可见行列，按标签筛选、排序、选区提取和导出

**Files:** `app/src-tauri/src/{table,table/tests,commands,dto,lib,menu}.rs`、`app/frontend/src/{tablemodel,tablemodel.test,tablegrid,tableview,tableview.test,ipc,main,querypanel,querypanel.test}.ts`、`app/frontend/src/tableview.css`、`crates/lumelog-core/src/{csv/index,csv/predicate,bin/lumelog/table}.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原表格按行推送全部单元格，列数和行数被截断，插件重载、切标签和停止可能留下错误结果。现在菜单、命令面板、插件入口共用按需加载的表格，桌面和 CLI 共用条件、排序、记录回读和输出规则。编辑内容可直接解析，后端独立游标与会话管理支持后台任务、停止、源文件版本和其他标签目标保护。双向虚拟滚动、固定原行号、异常列定位、可调列宽、矩形选区、复制完整单元格、新建文档、原行号和选列重排可组合使用。隐藏行会先显示再定位，插件请求与完成、切换和清空分开处理。修正大日志列表把底部面板挤成零高度、提示遮住首末行、切标签重置水平滚动和正则报错丢失原因。
**验证:** Windows WebView2 独立调试窗口配测试文件选择器和剪贴板替身。81 列样本按 3 条记录读取，回跳原行、筛选降序、按 3,1 导出 TSV 逐字节一致，草稿、编辑失效与错误条件保留旧结果通过。UTF-16、4,096 列末格完整复制，切标签恢复原位，拖动列宽和三主题窄面板通过。223,378,013 字节、1,200,001 条记录首屏和末屏位置、回跳第 1,200,002 行、停止刷新保留结果、停止导出保留旧文件、复制超限提示和大整数筛选均通过。`table::tests`、`tableview.test.ts`、`tablemodel.test.ts`、`querypanel.test.ts` 等通过。`cargo test --locked --workspace` 580 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（420 项）通过。未测 macOS/Linux、真实系统剪贴板及第三方解析插件。单元格预览 512 字节，复制和提取限 16 MiB，表格取消导出直接丢弃暂存结果。

## 2026-12-27 — 分隔符表格按完整记录解析，命令行筛选、排序与选列导出

**Files:** `crates/lumelog-core/src/{csv,csv/index,csv/predicate,csv/write,csv/tests,doc/mod,doc/records,doc/source,bin/lumelog,bin/lumelog/filter,bin/lumelog/output,bin/lumelog/table}.rs`、`crates/lumelog-core/tests/{cli_table,cli_smoke}.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 旧版按物理行拆分、超过 64 列会合并、50 万行即停止。新增独立读取游标和逻辑记录索引，支持多行引号、转义引号、自动探测及自定义分隔符、说明行与无表头。`lumelog table` 支持全表及单列多条件、精确十进制及文本排序、JSON 统计和预览、选列重排、原行号和带引号转义的 CSV / TSV。只统计时不存行索引。排序后按磁盘顺序分批读取，再按显示顺序输出。与 `filter` 共用输入及硬链接保护、同目录暂存和旧目标复查。
**验证:** Windows 上复现 81 列样本被解析为 4 条、64 列，现命令行预览为 3 条、81 列，首条保留引号内换行，末条回跳第 5 行。`csv::tests`、`doc::records::tests`、`cli_table` 等覆盖 7 种编码、随机字段回读、跨批次排序、取消、旧文件保护、磁盘变更和写入失败。发布版自建 60,177,877 字节、1,200,001 条记录，全部导出逐字节相同，仅统计峰值工作集约 4.4 MiB。乱序列降序导出实测从 11.27 秒降至 1.57 秒，逐条检查单调性。`cargo test --locked --workspace` 576 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。单条限 16 MiB、4,096 列，排序键限 256 MiB，分隔符有歧义时可指定。此批尚未切换桌面入口，未测 macOS/Linux。

## 2026-12-27 — 桌面按标签查询原文与草稿，提取故障前后文并按相同条件导出

**Files:** `app/src-tauri/src/{query,commands,dto,export_file,selection,lib}.rs`、`app/frontend/src/{query,query.test,queryindex,queryindex.test,querymarks,querypanel,querypanel.test,ipc,ipc-doc.test,editor,editor.test,listview,listview-dom.test,main}.ts`、`app/frontend/src/{querypanel,styles}.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原面板只支持已索引的只读文件，切标签会丢面板，导出还可能和编辑内容不同。现在磁盘任务独立读取已核对的快照，草稿、修改过的文档和单独 CR 规范化文本使用当前编辑器内容。行号与时间可同时限制，支持任一包含、排除、跨午夜、合并上下文、命名预设、命中间跳转与复制提取。按连续区间传输大批结果，校验批序与条数，视口内绘制文字高亮，停止或失败保留上次结果。修改、关闭、重载、切换编码或追加使过期结果失效。导出沿用同目录暂存并保护已打开的文档。同步修正双语默认快捷键表。
**验证:** `disk_query_and_export_agree_even_before_the_main_index_completes`、`unsaved_editor_uses_buffer_content_and_selected_eol_and_protects_disk_input`、`querypanel.test.ts`、`queryindex.test.ts`、`ipc-doc.test.ts`、`editor.test.ts`、`listview-dom.test.ts` 等通过。Windows 独立 WebView2 调试窗口配测试文件选择器、剪贴板替身，复现并修复预设保存后未选中。UTF-16LE 跨午夜查询 2 条命中、4 条含上下文，排除行未带出，原字节导出、切标签、提取草稿、修改后 UTF-8 导出和失效清除通过。3,000,000 处命中可逆向跳到末条，取消保留原结果。停止导出保留旧文件，另存的 49,847 行与原输入前缀一致。4,294,967,460 字节日志在索引中查前 4 行并定位第 33,554,434 行，复制含上下文 3 行通过。三主题、286–585 px 面板无横向溢出。`cargo test --locked --workspace` 557 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（409 例）通过。未测 macOS/Linux。文字高亮最多 5 万处，复制/提取限 16 MiB 和 10 万区间，导出不受这两项限制。

## 2026-12-27 — 日志多条件流式筛选、纳秒时间范围、故障上下文与命令行导出

**Files:** `crates/lumelog-core/src/{filter,filter/scan,export,doc/source,doc/selection,doc/mod,bin/lumelog,bin/lumelog/filter}.rs`、`crates/lumelog-core/tests/cli_filter.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原先每个高亮从行首重算 UTF-16 偏移，时间比较接收 NaN 并丢失亚毫秒采样，导出逐行回读且跳过第一行会丢 BOM。改为一次前向换算、整数纳秒、独立磁盘快照与分块扫描，原始字节导出复用读缓冲。新增 `lumelog filter`，支持全部 / 任一、排除、正则、前后文去重、行号、ISO / epoch / 跨午夜时分秒，默认只输出 JSON 计数。可见和导出数据共用判断，范围与排除约束同样作用于上下文。命令行显式覆盖前保护源文件及硬链接，按同目录暂存协议发布。
**验证:** 先复现 `reject_invalid_bounds_and_do_not_match_nonfinite_log_timestamps` 与 `adjacent_nanosecond_samples_at_modern_epoch_are_distinct` 失败，修后与 `block_edges_match_whole_decoding_including_crlf_blank_and_utf16_alignment`、`literal_search_spans_huge_records_carrying_multibyte_boundaries_and_excludes`、`cli_filter` 等通过。Windows release CLI 实测 228,000,012 字节日志 3,000,001 行全量筛选导出约 0.47 秒、峰值工作集约 5.9 MiB，逐字节相同。UTF-16LE 上下文保留 BOM。212,992,025 字节单行首尾条件、尾部排除正确，峰值约 11.6 MiB。4,294,967,460 字节日志筛选最后两行约 2.45 秒、峰值约 5.5 MiB，限制前 5 行时计数 640 源字节后结束。`cargo test --locked --workspace` 553 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。未测 macOS/Linux。字面条件支持超长记录，正则和时间条件对单条记录保留 200 MiB 上限。

## 2026-12-27 — 分页查看完整长行，只复制、提取或原样导出选中的可见行

**Files:** `crates/lumelog-core/src/doc/{selection,file,mod}.rs`、`app/src-tauri/src/{selection,lib,commands,dto}.rs`、`app/frontend/src/{recordview,recordview.test,listview,listview-dom.test,ipc,ipc-doc.test,main}.ts`、`app/frontend/src/{recordview,styles}.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 此前超长行只能看到开头，右键复制展开所有原行号且混入筛选隐藏行。现在可点击标记、双击行号或按 Enter，按约 64 KiB 分页、页内查找及导出。整行操作按原始可见区间传输，支持全选、扩选、附行号复制与提取到新草稿。文本限制 16 MiB，原字节导出支持取消、保留 BOM 和行尾，防止覆盖源文件、硬链接及其他已打开文件。追尾后同步版本号，读取校验版本、编码及磁盘样本。解释选区所用的本地样本取数也限制在可见行和既有行数预算内。
**验证:** `page_cuts_never_split_characters_or_emit_a_false_replacement`、`sparse_selection_excludes_hidden_lines_and_preserves_original_bom_once`、`verifies_samples_again_after_a_same_size_write_with_restored_mtime`、`selection_export_protects_hard_links_other_tabs_and_stale_revisions`、`recordview.test.ts`、`listview-dom.test.ts` 等通过。Windows 独立 WebView2 调试窗口用测试文件选择器和剪贴板替身实测 212,992,025 字节单行跳到第 3,251 页、页内查找及完整导出逐字节一致，3,000,001 行全选超限提示、取消保留旧目标、4 行带号复制与提取保存、UTF-16LE 追尾后复制和 BOM 导出通过。`cargo test --locked --workspace` 533 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（395 例）通过。未实测 macOS/Linux。旧编码超长连续文本可能需要从行首解码，保留修改时间及首尾样本的中段改写仍可能无法识别。

## 2026-12-27 — 支持越过 4 GiB 的日志，压缩行索引并限制只读预览内存

**Files:** `crates/lumelog-core/src/{bin/lumelog,doc/file,doc/line_index,doc/mod,doc/text,encoding/mod,error}.rs`、`crates/lumelog-core/tests/cli_smoke.rs`、`app/src-tauri/src/{commands,dto}.rs`、`app/frontend/src/{ipc,ipc-doc.test,listview,listview-dom.test,main}.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 去掉 32 位字节偏移导致的 4 GiB 拒绝，按 256 行一组保存 64 位基址及步长或按需扩宽的相对偏移。`LineIndex::offsets` 现在迭代绝对 u64 位置。行数仍受 32 位协议和内存限制。只读窗口限制源字节数并标出超长记录，编辑器拒收裁剪数据。解析按字节和行数双重分块，命令行首尾逐块解码完整记录，处理跨块 CRLF 与正文 BOM。
**验证:** Windows 上 release CLI 打开等长 4,294,967,439 字节和变长 4,311,744,531 字节合成日志，两者都是 33,554,434 行，峰值工作集约 20、89 MiB。等长样本越过 4 GiB 后定位到故障码。独立 WebView2 调试版约 0.27 秒显示首屏、15.6 秒完成索引，跳到 25,000,001 行、逐行键盘导航、末行和追加跟随到 33,554,435 行通过。单行 212,992,025 字节实测只在该行显示预览标记，左右相邻行完整，CLI 输出全部三行的 SHA-256 与预期一致。`mixed_width_positions_cross_4gib_and_rollback`、`split_utf16_newline_straddles_four_gib`、`streamed_head_normalizes_a_split_crlf_and_preserves_interior_cr`、`listview-dom.test.ts` 等通过。`cargo test --locked --workspace` 524 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（387 例）通过。未实测 macOS/Linux 和数十亿行。

## 2026-12-27 — 跨编码分块搜索，保留原文件字节坐标并省去 CLI 预建索引

**Files:** `crates/lumelog-core/src/{bin/lumelog,doc/file,encoding/mod,search,search/offsets}.rs`、`crates/lumelog-core/tests/cli_smoke.rs`、`README.md`、`CHANGELOG.md`。
**Why:** 原来把 BOM 编进字面匹配串，UTF-16 拒绝搜索或漏报，旧编码的中文正则失效，单字节查找还会误中汉字的尾字节。现按源编码解码窗口再搜索，保留前文和右侧重叠，按需还原原始字节范围和行号，支持跨行、代理对、无效序列及 Big5 一对多映射。命令行搜索跳过全量行索引，支持 `--pattern=-ERR`，达到输出上限仍计数。修复短读返回不完整结果、逐条忽略输出失败和长行摘要反复解码整行。正则跨块重叠为 64 KiB 解码文本，跨越更长范围的表达式仍可能漏匹配。
**验证:** `windowed_results_agree_with_whole_input_at_unicode_seams`、`offset_cursor_tracks_decoder_even_with_malformed_and_noncanonical_bytes`、`search_regex_keeps_utf16_offsets_and_count_when_capped`、`dense_count_can_cancel_before_the_first_window_finishes` 等通过。Windows release CLI 在 UTF-8 BOM、UTF-16 LE/BE 和 GB18030 四份超过窗口的日志核对首个长行的命中坐标、摘要与末行锚点。228,000,012 字节日志计 3,000,000 处，210,080,038 字节 UTF-16 LE 计 1,040,000 处，另查到末尾表情的 4 源字节，实测峰值工作集约 13 / 25 MiB。`cargo test --locked --workspace` 516 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。未在 macOS/Linux 实测。

## 2026-12-27 — 补上 macOS Vision 识别模块，按词定位并保留置信度

**Files:** `Cargo.lock`、`app/src-tauri/Cargo.toml`、`app/src-tauri/src/ocr/{mod,vision}.rs`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** macOS 分支原先引用了不存在的 vision.rs。接入系统 Vision，读取当前请求支持的语言，自动模式优先简体中文和英语，关闭纠词以保护编号。与预览复用方向和颜色校正后的像素，按原文 UTF-16 范围取框并还原至原图。部分定位失败时保留整段文字。系统 OCR 报取消时立即结束，不再触发下一引擎。
**验证:** `choose_only_supported_languages_chinese_first`、`ranges_count_utf16_units_and_all_whitespace`、`normalized_boxes_flip_y_and_clip_to_the_source`、`missing_word_location_retains_one_complete_line_without_duplicates`、`full_size_png_reuses_normalized_pixels_and_rejects_partial_input` 等通过。Windows `cargo test --locked --workspace` 506 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。独立临时 crate 直接引用实际 OCR 模块、lumelog-core 和 objc2 绑定，分别以 `aarch64-apple-darwin`、`x86_64-apple-darwin` 执行 `cargo clippy -Z build-std=std,panic_abort --offline --target <目标> --all-targets -- -D warnings` 通过。仅交叉类型检查，未在 Mac 链接完整应用或运行 Vision。

## 2026-12-27 — 图片转文字支持原图校对、选列取行、引擎切换和多格式提取

**Files:** `Cargo.lock`、`app/src-tauri/Cargo.toml`、`app/src-tauri/examples/ocr_samples.rs`、`app/src-tauri/src/commands.rs`、`app/src-tauri/src/ocr/{mod,onnx,windows}.rs`、`app/frontend/src/{ipc,ipc-doc.test,main,ocrgrid,ocrgrid.test,ocrreview,ocrreview.test}.ts`、`app/frontend/src/ocrreview.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原来识别完只能接收整份文本，漏读和混淆很难逐行核对。现按需加载校对窗口，显示同次解码的缩略图、原始词框和表格，支持双向定位、缩放、分栏、逐格修改还原、行列勾选、起始行、疑点跳转与按疑点筛行。类型检查和可调置信度阈值只提示，不自动改写。支持 TSV、CSV、普通和对齐文本，结果可复制或进入新草稿。重试失败或取消保留原结果，关闭或重新识别有改动时先确认。复用任务注册表协作取消，识别引擎内部的单次调用需等返回。
**验证:** Windows 独立 WebView2 选用测试路径和确认应答，真实 Windows OCR、离线组件和保存 IPC。CAN 样图 10 行 5 列，点击原图和疑点跳到 D5、D10，校正两处 O/0 后取名称与数据共 8 行 2 列，剪贴板替身接收的 TSV 和真实保存的 185 字节文件均与目标列真值一致。取消重试、损坏图片重试保住手工输入。浅色、深色、Dracula 及 1200×840、936×688、784×600、540×530 布局检查通过。`ocrgrid.test.ts`、`ocrreview.test.ts`、`ipc-doc.test.ts`、`preview_has_correct_colours_and_is_capped_at_1920_pixels` 等通过。前端 `npm run build`、`npm test`（384 例）和 `cargo clippy --locked --workspace --all-targets -- -D warnings` 通过，`cargo test --locked --workspace` 501 通过、1 个手动基准忽略。未实测系统剪贴板、macOS 及 Linux 桌面。

## 2026-12-27 — 修复离线 OCR 的数据列尾部和单字符漏读，补齐图片解码与回归工具

**Files:** `Cargo.lock`、`app/src-tauri/Cargo.toml`、`app/src-tauri/src/ocr/{columns,mod,onnx,windows}.rs`、`app/src-tauri/examples/ocr_samples.rs`、`docs/ocr-samples/README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 原检测器给大图用了缩放系数却只复制左上角，窄列漏读、长报文截断、同格重叠框重复，暗色终端还会把背景当成文字。现按完整行带、对齐列缝和墨迹范围裁格，长数据按空隙分窗，复用识别会话，恢复空格类别和置信度。Windows 读取引擎尺寸上限，放大小字并还原原图坐标。按实际图片内容识别格式，补齐选择框列出的 BMP、WebP、TIFF，透明底按白底合成，解码前限制极端尺寸。
**验证:** `cargo run --locked -p lumelog-app --example ocr_samples -- onnx` 与 `-- system` 在 Windows 本机对 8 张仿真图 300 格逐字比对，表头计入，窗口标题排除。离线组件从 193 格到 290 格，Windows 从 95 格到 180 格。两条路径均还原 5 列，干净 CAN 样图的长报文末尾与 DLC 列已找回。仍有 O/0、空格与错字，未达到全部生产验收指标。`all_sample_tables_retain_rows_and_columns_including_dark_mode`、`detector_samples_the_far_edge_and_pads_to_a_multiple_of_32`、`long_byte_runs_use_disjoint_windows_at_spaces_and_keep_the_tail`、`every_picker_format_decodes_and_transparency_has_a_white_background` 等通过。`cargo test --locked --workspace` 499 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。未测 macOS、Linux 和现场真实截图。

## 2026-12-27 — 新建未命名文档、全部保存、退出确认与缺失文件恢复

**Files:** `crates/lumelog-core/src/doc/file.rs`、`app/src-tauri/src/{commands,lib,menu,recovery}.rs`、`app/src-tauri/{capabilities/default,gen/schemas/capabilities}.json`、`app/frontend/index.html`、`app/frontend/src/{drafts,editor,ipc,keymap,main,recovery,session,tabs}.ts`、`app/frontend/src/{drafts,editor,recovery,session,tabs}.test.ts`、`app/frontend/src/styles.css`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 补齐新建、首次选路径、批量保存和窗口关闭保护。草稿使用匿名文件和独立恢复键，OCR 不再留下可见临时文本。关闭多个标签一次列出未保存项，中途取消保留标签，丢弃前再核对编辑快照。恢复写入与删除按键排队，退出等待队列。旧恢复项不会被干净标签误删，原文件缺失、只读或已有新编辑时恢复到另一份草稿。列表只读头部，写入使用独占暂存、同步和替换。
**验证:** Windows 独立 WebView2 运行真实 IPC，文件选择框用测试路径。两份草稿在第二次选择路径时取消保留全部标签，Ctrl+Alt+S、Ctrl+W、窗口取消与丢弃、另存后再保存通过。核对中文、表情、UTF-16 LE BOM 和 CRLF 字节。强制结束测试进程再移走一个原文件，启动找回草稿、缺失文件和普通文件三项，关闭自动打开的干净标签未删副本，退出时全部保存，重启恢复会话且无多余副本。`draft_needs_a_name_and_becomes_a_regular_file_after_saving`、`different_drafts_with_the_same_name_have_independent_shadows`、`drafts.test.ts`、`recovery.test.ts` 等通过。`cargo test --locked --workspace` 491 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（372 例）通过。未实测 macOS 菜单、Linux 桌面和系统级强制关机。

## 2026-12-27 — 保住读写期间的编辑，修复重新加载和另存为，批量打开文件

**Files:** `crates/lumelog-core/src/doc/{file,save}.rs`、`app/src-tauri/src/{commands,dto,state}.rs`、`app/frontend/src/{editor,editor.test,ipc,ipc-doc.test,main,statusbar,tabs,tabs.test}.ts`、`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 确认放弃修改后仍被旧 dirty 标记拦截，后台却已更新冲突基线。现按读入的磁盘版本和编辑器快照核对，重载分块完成后再次检查本地修改，旧重载不能覆盖新的保存。撤销回保存点会清除修改标记。缺块或错位拒绝载入。另存为同步编码、路径、标签、书签、最近记录和启动会话。打开与保存移至后台。多选、拖放、启动文件顺序处理，复用同文件标签，避免写到另一个已开文件。文件大小跨阈值时原地换视图，侧栏和标签右键可手动重新加载。
**验证:** Windows WebView2 先复现确认后未重载和另存为未改名。修复后用真实文件和 IPC，选择框提供测试路径、确认框仅针对夹具应答，故意延迟 doc_save、doc_reload、doc_chunk 回包，验证写入中继续输入、撤销、重载中编辑、取消、重新加载、强制覆盖，核对磁盘字节与状态。另测多选夹缺失项、硬链接、拒绝覆盖另一标签，文件从两行增长为 3,000,001 行再缩回两行后仍用原标签保存。`watcher_reload_cannot_approve_an_older_edit_buffer`、`save_as_retains_codec_and_returns_the_new_disk_snapshot`、`ipc-doc.test.ts` 等通过。`cargo test --locked --workspace` 489 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build`、`npm test`（363 例）通过。未实测 macOS、Linux 桌面和系统文件关联启动。

## 2026-12-26 — 保留 UTF-16 原始 BOM 状态，保存与导出共同检查写入目标

**Files:** `crates/lumelog-core/{Cargo.toml,src/doc/{file,mod,output,save}.rs}`、`Cargo.lock`、`app/src-tauri/src/export_file.rs`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 无 BOM 的设备文件用原编码保存会多出两个字节。旧保存路径还会截断碰巧同名的临时文件，遇到同大小同时间的替换可能静默覆盖。新增同目录独占临时文件，核对原始身份、首尾样本、权限与元数据，提交时重查目标。拒绝只读，Unix 保留访问及执行位。Windows 下对已打开目标使用兼容读取句柄的原子替换。硬链接另存为检查冲突，原文件继续保留。
**验证:** `save_keeps_the_original_utf16_bom_choice`、`same_size_and_timestamp_cannot_hide_replacement_or_rewrite` 均先失败后通过。测试覆盖硬链接、并发改写或新建、同名临时文件、只读与导出取消。`cargo test --locked --workspace` 486 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows CLI 实际连续保存 LE、BE × 有无 BOM 共 8 次，逐字节核对中文、表情和 CRLF，零临时文件残留。Unix 权限测试已添加，本机 WSL 因虚拟化不可用未能运行。首尾采样无法识别同时保留元数据和两端内容的原地中段改写。

## 2026-12-26 — 超长日志和表格可滚到末行，Ctrl+G 支持相对行数、百分比和行列

**Files:** `app/frontend/src/{virtualscroll,virtualscroll.test,jump,jump.test,listview,listview-dom.test,canpanel,canpanel.test,parserpanel,parserpanel.test,main}.ts`、`styles.css`、`README.md`、`docs/features.md` 和 `CHANGELOG.md`。
**Why:** Windows 150% 缩放下，300 万行日志的原生滚动条只能到第 1,118,681 行。三个列表共用有限高度的滚动条和精确的逻辑行位置，按窗口取数，防止迟到请求清空已返回的缓存页。稳定固定行号、解析表头、末帧展开和尺寸变化时的尾追。Ctrl+G 增加整串校验、当前行提示、相对位置、百分比、末行及编辑器行列跳转，拦截 CodeMirror 的同键查找。
**验证:** `virtualscroll.test.ts` 覆盖 3,000 万行、整数像素舍入和浏览器先钳制滚动位置的 resize 回归（修前失败），`listview-dom.test.ts` 覆盖快速跳回、稀疏结果与追加。前端 `npm run build`、`npm test` 356 例通过，`cargo test --locked --workspace` 481 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 通过。Windows WebView2 打开 228,000,012 字节 / 3,000,001 行日志，定位 2,500,001、滚轮 120px 前进 6 行、横向滚动 80px 行号固定、End 和 710×455→1100×716 缩放均看到末行。编辑器 25:7、+2、50%、末行通过。另用 120 万条内存记录分别验证 CAN 和解析表格的末行、详情与表头对齐，并回归真实 2,400 帧的筛选和下钻。未在 macOS 或 Linux 图形环境实测。

## 2026-12-26 — 修复多标签正文错位、UTF-16 分块索引和日志追加

**Files:** `crates/lumelog-core/{Cargo.toml,src/{bin/lumelog,doc/{chunk,file,line_index},encoding/mod}.rs,tests/{docfile,cli_smoke}.rs}`、`Cargo.lock`，`app/src-tauri/src/{commands,dto}.rs`，`app/frontend/src/{ipc,listview,listview-dom.test,main,tabs,tabs.test}.ts`、`styles.css`、`docs/features.md` 和 `CHANGELOG.md`。
**Why:** CodeMirror 强制 flex 显示会让背景编辑器挡住当前文档。隐藏非活动视图并同步状态、侧栏和编码切换后的行数。修复末行缓存失效、UTF-16 分块偏移越过 EOF、保存后索引进度陈旧、初始空文件和同头轮换误判。统一按块建索引与追加，保留跨块码元，显示截断字节，缩短大文件切换时的持锁时间。提前到达的进度和索引期间的追加通知会在界面就绪后处理。CLI 支持常见编码别名及先指定编码后建索引。
**验证:** 6 个追加/索引回归先失败后通过。`odd_steps_match_whole_utf16_offsets_progress_and_text` 对比两种字节序、1–11 字节分块，另测逐字节续写、截断与换编码中途续建。`cargo test --locked --workspace` 481 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test`（345 例）通过。Windows WebView2 实际监控 210,080,010 字节、1,040,001 行 UTF-16 LE 日志，验证无换行增长、半字符补齐、追加、暂停/恢复。手动纠正无 BOM 文件从 7 行恢复为 3 行 CRLF，三标签切换仅一份正文可见，两个临时标签分别编辑、保存及关闭后文件内容核对一致。测试路径由弹窗替身提供。更大行数下 WebView 仍有滚动高度限制，单独处理。

## 2026-12-26 — 防止桌面导出覆盖源文件或用半截结果替换旧文件

**Files:** `app/src-tauri/{Cargo.toml,src/{export_file,commands,can_export,dto,lib,mf4,script,viewers}.rs}`、`Cargo.lock`、`crates/lumelog-core/src/export.rs`、`app/frontend/src/{ipc,ipc.test,main,script-ui}.ts`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 实测 XLSX 可把自己覆盖成 CSV，脚本异常会替换已有输出，硬链接可绕过路径检查。日志、CAN/BLF、MF4、查看器和脚本共用同目录临时文件，拒绝同源和非普通文件，核对目标身份、长度、修改时间，检查缓冲刷写、同步和落盘结果。取消或脚本异常时已存在的目标不动，另存带编号的 .partial 副本并显示路径。索引未完成、源文件截断和读写失败不再报告成功。
**验证:** `same_path_compares_canonicalized`、`viewer_export_never_replaces_its_own_workbook`、`aborted_script_does_not_replace_existing_result` 先失败后通过。新增目标并发变动、临时文件清理、重名和缓存后短读等测试。`cargo test --locked --workspace` 471 通过、1 个手动基准忽略，`cargo clippy --locked --workspace --all-targets -- -D warnings` 和前端 `npm run build`、`npm test`（341 例）通过。Windows Tauri 实际调用 IPC，25 万帧日志原路径和硬链接上的行、CSV、JSONL 导出均被拒绝，取消 CSV 后原日志及旧结果逐字节未变，另存的 897 行数据与统计相符，无暂存文件遗留。未实测断电、磁盘满与 Unix 权限。

## 2026-12-26 — 报文面板可读性、周期统计、字节差异和筛选导出

**Files:** `app/frontend/src/{canpanel,canseries,canfilter,canfields,ipc,main}.ts`、`styles.css` 和 `{canpanel,canseries,canfilter}.test.ts`，`app/src-tauri/src/{dto,can_export}.rs`，`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 修复表体只有 1px 宽、展开详情遮住下一行和切换文档时条件串用。表头与行共用滚动区域，按批增量统计，可按通道、ID、标准/扩展和帧类型分组查看数量、有效间隔与时钟倒退，复制统计、下钻及返回。明细中对比同组上帧字节，支持键盘和放大。新增完整字节等联合过滤，错误输入阻止导出。每个标签保留解析源和正则，.asc 默认用 ASC，可从 BLF 返回日志。
**验证:** `cargo test --locked --workspace` 463 通过、1 个手动基准忽略，含 `frame_type_channel_and_data_filter_matches_view_for_both_exports`。`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test`（340 例，含 `CanViewIndex`、`frameWindow`、`CAN frames and statistics`）通过。Windows Tauri/WebView2 实测 2,400 帧，默认表体 620px 与表头等宽，5 组中首组 800 帧、平均 10.000ms、倒退 399 次，第 3 行标出 8 个变化字节。下钻、返回、错误输入拦截、展开两行后 End 到末行和 640×400 放大/关闭通过。两标签切换保留正则和筛选，真实 ASC 导出 CSV、JSONL 均只含匹配的第 3 行；选取、保存路径通过测试替身提供，未操作系统对话框或真实剪贴板。

## 2026-12-26 — 修正 CAN 复用与远程帧解码，扩展 ASC、candump 和 BLF 读取

**Files:** `crates/lumelog-can/src/{dbc.rs,dbc/parse.rs,decode.rs,frame.rs,blf.rs,source/{asc,candump,mod,regex_source}.rs,bin/lumelog-can.rs}`，`tests/{asc,candump,cli_can,dbc_golden}.rs`，`app/src-tauri/src/{commands,dto,can_export}.rs`，`README.md`、`docs/features.md`、`CHANGELOG.md`。
**Why:** 修复复用报文同一字节同时显示速度和温度、RTR 误解为全零测量值、同号扩展帧枚举表串用、损坏的 BO_ 把信号挂到前一条报文等问题。桌面 DBC 导入按文档编码解码。新增 ASC CANFD、进制头、尾部元数据，兼容 candump 点分字节、单字符 FD 标记与请求长度，拒绝非法字符并继续读后续帧。BLF 按有效字节取载荷，CLI 也能直接读取文件。
**验证:** `cargo test --locked --workspace` 462 通过、1 个手动基准忽略，含 16 个新增用例。重点回归 `standard_mux_uses_raw_selector_even_if_declared_after_the_branches`、`mux_and_remote_csv_rows_leave_inactive_measurements_blank`、`dbc_import_preserves_chinese_units_and_enums_in_legacy_files`、`blf_decodes_real_objects_and_surfaces_a_truncated_tail`。`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npx tsc --noEmit`、`npm test`（314 例）通过。实跑 CLI 经标准输入解码，Mode=1 仅显示温度，Mode=0 仅显示速度，ASC 与 candump 的 RTR8 均无数据和信号。
**边界:** 仅支持单选择器复用，不解释扩展复用范围。BLF 需传文件路径，标准输入保留给文本源。

## 2026-12-26 — 命令行日志预览、管道解码与输出上限

**Files:** `crates/lumelog-core/src/bin/lumelog.rs`、`src/doc/file.rs`、`tests/cli_smoke.rs` 增加 `open --tail N`、帮助与参数检查。`crates/lumelog-can/src/bin/lumelog-can.rs`、`tests/cli_can.rs` 改为逐行读取文件或标准输入，统一预览和导出的上限。`crates/lumelog-core/src/encoding/mod.rs` 与 `crates/lumelog-can/src/decode.rs` 修正两处 Clippy 报警。`README.md` 补中英文示例，`CHANGELOG.md` 记录本次变更。
**Why:** 修复报告 DOC-48 和 CAN-17。避免 `save --out` 缺值误写原文件，避免 CAN 大日志在打印首帧前整份装入内存。显式 `--limit` 同时适用于 CSV 与 JSONL，保留全量统计。读取失败报告行号并以状态 1 退出。
**验证:** 两个 CLI 套件新增 7 例先失败后通过，含 `explicit_limit_caps_frames_in_both_formats_but_counts_the_whole_file`、`failed_stream_does_not_report_a_successful_summary` 和 `tail_ignores_only_the_phantom_line_and_preserves_real_blank_lines`。Windows 调试版 `decode --format candump --out jsonl --limit 0` 实测 40,000,000 字节、1,000,000 帧、跳过 0、峰值工作集约 4.3 MiB。`cargo test --locked --workspace` 446 通过，1 个手动基准忽略。`cargo clippy --locked --workspace --all-targets -- -D warnings`、前端 `npm run build` 和 `npm test`（314 例）通过。

## 2026-11-11 — 尝试按行滑动窗修数据列尾部，未通过并回退

**Files:** Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（§10.2.1 补记按行滑动窗的三次尝试、各自失败原因，以及本轮测得的判据数据）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户选定「按行滑动窗」方向来修数据列尾部丢失（真值 `00 1A 2B 3C 00 00 00 00` 只读出 `001A2B3`）。三次尝试：① 逐词识别——单词 crop 太窄，rec 无上下文，输出全是碎片；② 窗口化（行高取检测框、x 范围取像素墨迹、按词组边界切窗）——文字变干净（`MotorSpeed`/`BatteryVoltage` 全对），但同一行的重叠检测框导致文字重复，列分割也会把定长字段内部的间隙当成列缝；③ 列分割判据加固（宽度 ≥ 2×字符步进 + 右侧首块起点对齐 + 有墨行数 ≤10）——列数到 5 且数据列完整，但重复问题未定位完。
**验证:** 三次尝试均以真实窗口跑过同一张台架表格截图并逐步打印列分割结果、检测框、墨迹段与窗口划分定位问题；**均未达到可交付状态，故整体回退**到上一提交（`55fa273`）的行为——该状态列数正确（5 列 × 10 行）、文字无重复，仅数据列尾部缺失。回退后 `cargo test --workspace` 430 passed / 0 failed，`cargo clippy --workspace --all-targets -- -D warnings` 无警告。
**未验证:** 窗口化方案未收敛；数据列尾部与行重复两个问题仍在，方向与实测数据已写入 spec §10.2.1。

## 2026-11-11 — OCR 组件：横线预处理与数据列尾部截断的定位

**Files:** Modify `app/src-tauri/src/ocr/columns.rs`（新增 `strip_rules()`：把表格横线涂白后再送模型——检测器会把横线当文字；新增行带投影的实验实现，最终回退）；Modify `app/src-tauri/src/ocr/onnx.rs`（表格模式识别前先涂白横线；调试输出清理）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（§10.2.1 补记数据列尾部截断的根因与两种无效绕法）；Modify `CHANGELOG.md`（本条目）。
**Why:** 上一轮把 PP-ONNX 路径的列结构修好后，剩一个可见缺陷：数据列的真值 `00 1A 2B 3C 00 00 00 00` 只读出 `001A2B3`。本轮定位到根因不在切块或列切分，而在**文本检测本身**：DB 检测对"空格分隔的等宽短串"只框住前 113px（内容实为 185px），尾部从未进入检测框。
**验证:** 两种绕法实测均退化并已回退：① 完全用像素行带替代检测框——墨迹紧裁导致拉伸过激，`0x01`→`OXO`、`100`→`1oo`；② 行高取检测框、宽度取墨迹范围——与①等价无收益。回退后 PP-ONNX 路径维持 **5 列 × 10 行**、文字基本全对（与上一提交一致，无退化）；系统引擎同图 5 列。`cargo test --workspace` 430 passed / 0 failed；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`npx vitest run` 314 passed。
**未验证:** 数据列尾部截断仍未修好，下一方向是按行滑动窗口或词级检测模型；横线涂白对本图无可观测影响（防御性保留）。

## 2026-11-11 — 图片转文字 Phase 1.5：像素级列分割，PP-ONNX 路径列数与文字对齐

**Files:** Add `app/src-tauri/src/ocr/columns.rs`（像素级列分割：Otsu 二值化 → 剔除表格横线（细而宽的墨带，深色表头带不动）→ 墨迹段投影 → **列对齐判据**（真列缝右侧第一个墨块的起点在多行上相同＝列的左边界；值内的间隙逐行错开）→ 按列切条；含 5 个单测，其中 `alignment_beats_width` 用「值内间隙逐行移动」的合成表锁住判据）；Modify `crates/lumelog-core/src/ocr.rs`（`GridOptions` 增加 `column_bounds`：调用方已知列时直接用，不再走间隙启发式——否则刚切好的列会被二次切开）；Modify `app/src-tauri/src/ocr/onnx.rs`（表格模式：按列切条后逐条识别，整行文本原样入格（文字不再有多余空格）；识别行按模型最大宽高比切块并对重叠区按字符数裁剪）；Modify `app/src-tauri/src/ocr/mod.rs`（引擎可回传显式列边界，构造 `GridOptions` 时带上）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（新增 §10.2.1 记录像素级列分割的三轮判据迭代与各自被真图证伪的原因、最终判据、实测结果与残余问题）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** Phase 1.5 的目标是让 PP-ONNX（保证路径）在表格截图上拿到与系统引擎一样的列结构。核心认知：**列结构不能从 CTC 峰值反推**——量化误差 ±4px 已接近字母间距本身；必须从像素里找。而"哪条缝是列缝"也不能靠宽度或计数判定（窄字形留白、逐行错开的值、标题行污染都实测证伪了前两种），最终靠**列对齐**：列的左边界在多行上严格对齐。
**验证:** 真机（`LUMELOG_OCR_COMPONENT` 指向安装目录 + `engine=onnx`）：PP-ONNX 路径从「8 列、拉丁词内全是空格」变为 **5 列 × 10 行**（与真表一致），文字 `MotorSpeed`/`MotorTorque`/`BatteryVoltage`/`CoolantTemp`/`AmbientTemp`/`EngineRpm` 与中文表头「名称/数据/周期（ms）」全部正确，且无多余空格。离线安装验收：组件装到可执行文件旁的 `ocr/0.1.0/` 后**不设任何环境变量**即可被发现并加载。`cargo test --workspace` 425 passed / 0 failed（新增 5 个列分割单测）；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`npx vitest run` 314 passed；`npx tsc --noEmit` exit 0。
**未验证:** 数据列尾部 `00 00 00 00` 仍被切块裁掉、个别词多/少一个字母（`BrakePresslure`、`GearPositioon`）——属识别质量，表格场景仍以系统引擎为首选；断网干净机离线安装验收只验证了「装到约定目录即可用」，未在真无外网机器上复跑。

## 2026-11-11 — 产出真实 OCR 组件，PP-ONNX 端到端跑通

**Files:** Modify `app/src-tauri/src/ocr/onnx.rs`（ONNX Runtime 环境改为**进程内单例**——ORT 每进程只允许一个 Environment，原先每次识别新建环境导致第二次调用直接失败；长文本行按**模型最大宽高比（320/48 ≈ 6.7:1）切块**再识别，块间重叠 24px 并按覆盖区去重；字符定位由「CTC blank 分组」改为「**CTC 峰值位置**」——该中文模型字符之间也有 3–4 个 blank，blank 不是词边界，而峰值位置才对应字符墨迹位置；新增 `char_width()` 按全角/半角估字宽，并取「估计字宽」与「到下一峰值的距离」的较小值，让相邻字母贴紧、真实词距仍留空；新增 `ctc_decode_with_peaks()` 与 2 个单测）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（新增 §10.2「PP-ONNX 实测结论」：组件构成、三个只有真模型才看得见的实现约束、Phase 1.5 像素级表格分割的根治方向）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户选定「官方源直取」，于是产出真实组件并把 PP-ONNX 端到端跑起来，为「保证路径」补上最后一块。实测暴露了三个只有真模型才看得见的约束，必须记进 spec：DB 检测是行级的（整行表格被当成一条文本行）、CTC 的 blank 不是词边界、峰值定位分辨率 ≈4px/步不足以区分字母间距与词间距。
**验证:** 组件内容：onnxruntime 1.31.1 原生库 18.4MB（PyPI wheel 取，与 `ort` crate 的 api-31 对齐）+ `ch_PP-OCRv4_det_infer.onnx` 4.5MB + `ch_PP-OCRv4_rec_infer.onnx` 10.4MB（RapidOCR 发布的 PP-OCRv4 转换件）+ `ppocr_keys_v1.txt` 26KB（PaddleOCR 官方仓库），合计 33.3MB，`tools/build_ocr_component.py` 打出 20MB zip + manifest + 签名（Ed25519，公钥打印出来写进源码）。真机端到端（`LUMELOG_OCR_COMPONENT` 指向组件 + `engine=onnx`）：识别 243 词框、10 行、8 列，**文字全对**（`BatteryVoltage`/`BrakePressure`/`GearPosition`/`EngineRpm` 与中文表头「名称/DLC/数据/周期（ms）」均正确，明显优于 Windows 内置引擎）；遗留：拉丁词内有多余空格、列数 8 而非 5，根因是 CTC 峰值量化误差 ±4px 已接近字母间距，spec §10.2 记为 Phase 1.5「像素级表格分割」的根治目标。`cargo test --workspace` 425 passed / 0 failed；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`npx vitest run` 314 passed；`npx tsc --noEmit` exit 0。
**未验证:** §8.1 的断网干净机离线安装验收；Linux/macOS 的运行时产物（本次只出 Windows 一份）；像素级表格分割（Phase 1.5 未做）。

## 2026-11-11 — 图片转文字 Phase 1：引擎抽象、Windows 内置 OCR、组件包校验与打包

**Files:** Add `app/src-tauri/src/ocr/mod.rs`（引擎抽象：`EngineChoice`(auto/system/onnx)、`LanguageChoice`(auto/zh/en)、`OcrOptions`、`OcrError`（kind + 中文提示）、`OcrOutcome`/`OcrTable`/`WordBoxDto`、图片解码（`image` crate，EXIF 方向归一化后转 BGRA8）、引擎选择决策表（系统引擎 → 组件 → 系统默认语言降级）、`recognize()` 主流程带进度回调）；Add `app/src-tauri/src/ocr/windows.rs`（Windows.Media.Ocr 后端：按语言包探测、BGRA8 SoftwareBitmap、`RecognizeAsync` 用 `tauri::async_runtime::block_on` 等待、逐词框按 `TextAngle` 去偏斜坐标还原、无逐词置信度故 `conf: None`）；Add `app/src-tauri/src/ocr/component.rs`（离线组件包：manifest 解析、规范化载荷、SHA-256 逐文件校验、Ed25519 签名校验、版本强绑定、组件目录发现顺序、错误分类）；Add `app/src-tauri/src/ocr/onnx.rs`（PP-ONNX 后端骨架：det→rec 两段、CTC 贪心解码、DB 阈值 + 连通域取框、预处理；纯算法有单测）；Add `app/src-tauri/tests/ocr_component.rs`（组件校验集成测试 3 例）；Add `tools/build_ocr_component.py`（组件包打包：组装目录 + 逐文件 SHA-256 + 规范化载荷 + Ed25519 签名 + manifest + zip，私钥只从 `LUMELOG_OCR_SIGNING_KEY`/`--key-file` 读，不进仓库）；Modify `app/src-tauri/src/commands.rs`（`ocr_image` 命令：后台线程跑、Channel 回进度、参数校验；`write_temp_text`：把结果写成临时文本供前端按普通文档打开）；Modify `app/src-tauri/src/lib.rs`（挂 `pub mod ocr`、注册命令）；Modify `app/src-tauri/src/menu.rs`（原生菜单加「图片转文字…（本地 OCR）」，与前端动作 id 一一对应）；Modify `app/frontend/src/ipc.ts`（`ocrImage` 封装 + 类型）；Modify `app/frontend/src/main.ts`（命令面板动作「图片转文字…（本地 OCR）」：选图 → 后台识别（toast 报进度）→ 写临时文本 → 新标签页打开）；Modify `app/frontend/src/keymap.ts`（新增动作 id `ocr-image`）；Modify `crates/lumelog-core/src/ocr.rs`（两处修正：① 词框聚类改为按**较宽**词判定重叠比例——否则宽标题「PCAN-View」与 ID 列窄词重叠 31px 就会把两列并成一列，真实 OCR 下从 5 列掉到 4 列；② 列缝阈值按**字符宽度**而非词宽计算，中文标签按词宽算会把阈值抬到真实表格达不到的量级）；Add `docs/ocr-samples/can-tool-ocrwin.boxes.tsv` + `.truth.tsv` + `docs/ocr-samples/README.md`（真实 Windows OCR 词框做回归样本，README 记录"引擎切词无法与真实空格区分"这一限制）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（新增 §10.1「Phase 1 已交付的部分」）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户拍板开工 Phase 1：组件包 + 引擎后端 + 图片输入 → 整表文本落新标签页。先把引擎无关、确定性的部分做实：引擎抽象与选择决策表、组件包的完整校验与打包链（离线可装、不运行时下载、私钥不出仓库）、Windows 内置引擎（本机可验），再接图片文件到新标签页的完整链路。
**验证:** `cargo test --workspace` 423 passed / 0 failed（新增 ocr 模块 12 例 + 组件校验 3 例）；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`npx vitest run` 314 passed / 39 files；`npx tsc --noEmit` exit 0；`cargo bench -p lumelog-core --bench ocr_grid` → 2.36ms（P8 门槛 5ms 内）。真机端到端（Windows 11 + WebView2 CDP）：对 `docs/ocr-samples/can-tool-clean.png` 调 `ocr_image` → 引擎 windows / 语言 zh-Hans / 69 词框 → **还原 5 列 × 10 行**（ID 与名称正确分列）→ `write_temp_text` 落临时文件 → 单实例转发打开后**新标签页显示识别出的表格**；命令面板「图片转文字…（本地 OCR）」命中并打开原生文件对话框（该对话框无法用 CDP 驱动，只能人工选文件）。组件打包脚本用假模型走通：产出目录 + zip + manifest + 签名，并打印公钥。
**未验证:** PP-ONNX 端到端（见下一条）；macOS Vision 后端（Phase 2）；原生文件对话框的自动选文件（环境里无法稳定取焦点）；离线安装验收（断网干净机）。

## 2026-11-11 — Phase 0.5：仿真 corpus 与词框直喂断言落地

**Files:** Add `docs/ocr-samples/generate.py`（确定性生成器：4 类版面 × clean/noisy 共 8 个样本，每样本产出 `.png` + `.boxes.tsv`（理想检测框，逐词 `text\tx\ty\tw\th`）+ `.truth.tsv`（期望网格，逐行 tab 分隔）；版面取自 spec §9.1 的四类来源——CAN 台架工具报文列表（PCAN-View 风格：ID/名称/DLC/数据/周期）、SCADA/HMI 报警表（时间/位号/描述/优先级/状态）、监控面板（Grafana/Zabbix 风格：时间/主机/指标/数值/状态）、终端结果表（kubectl get pods 风格，深色等宽）；噪声变体 = JPEG 压缩 + 高斯模糊 + 缩小 + 浅底，词框按同一仿射变换同步换算；中文字体用 msyh.ttc，等宽用 consola.ttf）；Add `docs/ocr-samples/*.png` / `*.boxes.tsv` / `*.truth.tsv`（8 样本，图像共 313KiB）；Add `crates/lumelog-core/tests/ocr_samples.rs`（CI 断言：读 corpus 的词框喂 `lumelog_core::ocr::grid`，逐格与逐列比对真值，失败时打印样本名 + 单元格坐标 + 期望/实际）；Modify `crates/lumelog-core/src/ocr.rs`（列缝阈值从"中位词宽"改为"**中位字符宽**"：`gap_factor` 现在乘的是字符宽度——中文标签是几个字宽，按词宽算会把阈值抬到真实台架表格根本没有的量级（4 汉字标签词宽≈60px → 阈值 90px，而真实表格列缝只有 20–40px），CJK 语料一进来就会暴露）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（§9.3 补 corpus 现状表与验证命令、阈值口径改为字符宽度；§11 Phase 0.5 标记已做，待办收窄为 corpus 扩到 ≥20 张与真实截图并入）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** spec §9 要求 Phase 0.5 在 OCR 引擎接入前先用仿真样本验证列还原与取列逻辑，且仿真样本需同步产出逐词像素框；把 corpus 与 CI 断言做出来，列还原这一段才有"引擎之外也能回归"的护栏。生成 corpus 时暴露了一个只在 CJK 表格上才显形的问题：列缝阈值按词宽算，中文标签会把阈值抬到真实界面达不到的量级。
**验证:** `cargo test -p lumelog-core --test ocr_samples` → `corpus: 8 samples, 300 cells reconstructed exactly`，1 passed；故意把 `can-tool-clean.truth.tsv` 的一个单元格改成 `MotorTorqye` 后该用例失败并精确报出 `cell[2][1] = "MotorTorque" != "MotorTorqye"` 与 `column 1 extraction mismatch`（确认断言会咬人，随后已还原）；`cargo test -p lumelog-core --lib ocr::` 11 passed；`cargo bench -p lumelog-core --bench ocr_grid` → 2.16ms（P8 门槛 5ms 内）；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`cargo test --workspace` 全绿。
**未验证:** 识别质量（CER/WERR/exact-match）仍需 OCR 引擎接上后按 §9.2 标定；corpus 目前 8 张，目标是 ≥20 张并入真实设备截图。

## 2026-11-11 — 列还原加扰动防护，spec 按 §8/§9 重排

**Files:** Modify `crates/lumelog-core/src/ocr.rs`（新增 `perturbation` 测试模块 5 例：位置抖动 ±3px、框合并跨列、框拆分、丢框 1/4、噪声框；新增两处防护——**可信词聚类** `trusted_words()`：按 x 对齐聚类，出现在 ≥2 行的簇才算列位置，只有可信词参与列缝分析，孤立噪声框不再把一条列缝切成两半导致列边界丢失；**相接框拼接**：格内两框间隙 ≤2px 时直接拼接不插空格（`TOUCHING_GAP_PX`），检测器把一个词切成两半时 "1200" 不会变成 "12 00"）；新增 `find_column`/`all_present` 测试辅助，改用"按内容找列"的断言——脏框可以增删列，但真实列的值必须仍能取出）；Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（按 §8/§9 重排：§8 OCR 运行时依赖与分发策略（8.1 组件包与分发：两模型 + 一运行时、det→rec 两段、砍 cls/砍 en/砍 server det 的逐条理由、组件包四要求——首装即离线可用不做运行时下载、版本与主程序强绑定并加载前校验模型结构与字典、发布附签名与 checksum、三种分发渠道且内网镜像为一等公民、交付前五条验证清单；8.2 升级路径按失败模式决定换 rec 还是 det）、§9 验收样本与 Phase 0.5（9.1 仿真样本版面来源列 PCAN-View/CANoe/CANalyzer/Kvaser、SCADA/HMI 的报警表趋势图设备状态页、Grafana/Zabbix 面板、docker ps/kubectl get pods/MySQL/PostgreSQL 结果表；9.2 v5 升级触发判据分识别质量（数值 exact-match/WERR/CER）与检测质量（列归属准确率、单元格漏检率）两类，门槛数值待真实样本标注后标定；9.3 列还原与扰动要求；9.4 门槛加 WERR、数值 exact-match、单元格漏检率）；§0 决策表同步；§7 性能表 P8 更新为实测 1.72ms；§10 风险补"噪声框切细列"）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户要求 Phase 0.5 的列还原测试必须在理想框上注入位置抖动、框合并/拆分、丢框、噪声框等扰动，让 CI 提前覆盖真实检测框的脏数据分布，避免理想框掩盖真实 OCR 噪声。实现这组扰动时暴露出两个真实缺陷：噪声框落进列缝会把 80px 的列缝切成 37px+29px 两段、每段都够不上宽度阈值，列边界直接丢失（"Name" 与 "Value" 挤进同一列）；检测器把一个词切成两个相接框时，格内空格拼接会把 "1200" 变成 "12 00"。两者都改为代码层面的防护并写进 spec。
**验证:** `cargo test -p lumelog-core --lib ocr::` 11 passed / 0 failed（6 基础 + 5 扰动）；`cargo bench -p lumelog-core --bench ocr_grid` → `ocr_grid_from_words_400x8 time: [1.6915 ms 1.7222 ms 1.7570 ms]`（可信词聚类后从 1.04ms 升到 1.72ms，仍在 P8 的 5ms 门槛内）；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`cargo test --workspace` 全绿。
**未验证:** 仿真样本 corpus 尚未生成（Phase 0.5 剩余部分），组件包未产出，PP-ONNX 后端未实现，识别率与耗时待真实样本实测。

## 2026-11-11 — OCR 运行时依赖集收敛到最小集（det+rec+ort）

**Files:** Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（新增 §3.3「运行时依赖集（已定，最小集）」：组件包只含 `ch_PP-OCRv4_det_infer.onnx`（mobile 检测）、`ch_PP-OCRv4_rec_infer.onnx`（ch 识别，中英数一体）与 `bin/onnxruntime.*`；逐条写明砍掉 cls（输入恒 upright，cls 只带来体积、额外分类推理延迟撞 P7/P8，以及短数字串在小图块上被判 180° 把好认的值认翻的静默错误风险，管线定成 det → rec 两段）、砍掉 en 单独一套（PP-OCR 的 ch 模型本身中英数一体，不是纯中文模型，en 只在纯英文且要极致压体积时才值得）、砍掉 server det（手机版在台架/CAN 截图上够用）、v5 只作验收不达标时的升级杠杆（届时只换 rec 一个文件、det 不动）；相对"v4/v5 各一套中英 + cls + server det"的贪婪配置收敛到两个模型 + 一个运行时；§0 决策表补「运行时依赖集」与「样本」两行；§3.2 组件包目录换成确切文件名；§9 样本节改为「验收 corpus = 按公开台架/CAN 界面造的仿真样本」+ 合成样本只做 CI 回归，门槛表改为对仿真 corpus 生效，并要求仿真样本同时产出逐格真值与逐词像素框（词框可让列还原这一段在没有 OCR 引擎时被 CI 先验证）；§11 待办只剩仿真样本版面来源、组件包分发渠道、v5 升级触发条件）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户把 OCR 运行时依赖收敛成最小集：det 用 v4 mobile、rec 用 v4 ch（各 1 个 ONNX，几 MB 级）、砍 cls、砍 en 单独一套，只加 ort 原生库本体。理由与体积/可靠性取向一致——离线组件包里每一 MB 都是装机成本；而输入是软件界面截图与 PDF 选区、文字恒 upright，cls 不仅无收益，还会因短数字串被判 180° 而主动制造静默错误。保留 v5 作为"验收不达标时的升级杠杆"，且届时只换 rec、det 不动，升级成本可控。
**验证:** 纯文档改动，未改代码路径；`cargo test --workspace` 399 passed / 0 failed（未受影响）。模型文件体积未实测（以组件包实际产出为准，spec 中标为"几 MB 级"）。
**未验证:** 仿真样本尚未生成（Phase 0.5），组件包未产出，PP-ONNX 后端未实现。

## 2026-11-11 — OCR spec 定下分发/运行时/样本三项决策

**Files:** Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（§0 决策表补三项：模型分发=方案 B 离线组件包、OCR 运行时=`ort`、样本=双轨且验收只认真实样本，并写明三者同一逻辑——体积靠拆分而非重定门槛、可靠性靠成熟实现与真实数据；§3.2 改为"方案 B（已定）"：组件包含 `manifest.json` + ONNX Runtime 原生库 + PP-OCR det/rec 模型，用 `ort` 的 `load-dynamic` + `ort::init_from` 动态加载原生库，主包不装原生库所以 P6 ≤15MB 不重定，组件缺失主程序照常启动，且**不做运行时下载**；新增交付前验证清单五条，首条是断网干净机装组件包即用；§3.3 决策表把 PP-ONNX 分支改成"组件包已安装"，提示指向本地组件目录而非网络下载链接；§6 语言包 fallback 的检测与提示同步改成组件包语义；§7 性能表加 P10 主包体积门槛（加组件后仍 ≤15MB）；§9 样本改双轨——合成样本只做 CI 回归（清晰合成图 CER 无区分度），门槛表只对真实样本生效，真实样本要求 ≥20 张、三类界面、清晰/噪声两组、中英混排，并加"断网干净机跑一遍真实样本"的离线验收；§11 路线调整为组件包先行，剩余待拍板只剩模型组合、分发渠道、真实样本来源）；Modify `docs/features.md`（待做条目同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户拍板：模型分发选 B（离线组件包，非运行时下载）、运行时选 `ort`、样本是分工不是二选一（双轨，验收只认真实样本）。三者背后同一逻辑——体积交给"拆分"解决而不是重定门槛或牺牲可靠性，可靠性交给成熟实现与真实数据兜底而不是省体积的自研运行时加按想象造的样本。用户点出唯一要盯住的连锁假设：B 必须是离线可装的组件包，否则 `ort` 的体积加上工控现场无外网会把整条链路的可用性一起拖死。
**验证:** 纯文档改动，未改代码路径；核实 `ort` crate 2.0.0-rc.15 提供 `ort::init_from` 且带 `load-dynamic` 特性（许可 MIT OR Apache-2.0），确认 ONNX Runtime 原生库可以动态加载、因而能留在组件包内不进主包；`cargo test --workspace` 399 passed / 0 failed（未受本改动影响）。
**未验证:** 组件包未产出，PP-ONNX 后端未实现；识别率与耗时仍待真实样本实测。

## 2026-11-11 — OCR spec 补坐标映射/置信度/语言包/样本验收四节，定混合引擎策略

**Files:** Modify `docs/specs/2026-11-10-image-ocr-column-design.md`（§0 记三项已定决策：混合引擎策略且 PP-ONNX 提升为"保证路径"、Phase 1 只做图片文件、选列结果默认落新标签页；新增 §4 坐标映射（EXIF 方向归一化用 `image` 0.25 的 `ImageDecoder::orientation()` + `DynamicImage::apply_orientation`，Windows OCR 超 `MaxImageDimension` 要缩放后还原、`OcrResult.TextAngle` 的去偏斜坐标系要绕图心反向旋转、PP-OCR 四点框取外接矩形、显示层用单一 `ImageMapping` 对象换算且只在原图坐标里取整）；新增 §5 置信度与纠错（Windows `OcrWord` 无逐词置信度、Vision/Tesseract/PP-ONNX 有；`conf` 统一成 `Option<f32>`；阈值标记、列类型校验、易混字符只提示不改、导出可过滤；core 保持纯函数不猜改）；新增 §6 语言包 fallback（自动/中文/英文设置，检测方式按引擎不同，fallback 链 系统引擎 → PP-ONNX → 系统默认语言引擎 + 具体可执行的提示）；新增 §9 真实样本端到端验收（合成样本进 CI、真实脱敏截图 + 真值 TSV，门槛 CER ≤2%/≤5%、单元格正确率 ≥98%、列还原 100%/≥95%、取列一致 ≥99%，工具 `lumelog-ocr-eval`，无 zh-Hans 语言包时强制 PP-ONNX 复测，结果写进 `docs/test-checklist.md`）；§3 写清"保证路径"的含义与模型分发方案 B（独立离线组件，推荐，P6 不破）/ 方案 A（进主包，门槛重定）；§11 留三个待拍板项）；Modify `crates/lumelog-core/src/ocr.rs`（`WordBox.conf` 由 `f32` 改为 `Option<f32>`，如实表达"Windows 引擎不提供置信度"）；Modify `crates/lumelog-core/benches/ocr_grid.rs`（同步改字段类型）；Modify `docs/features.md`（待做条目同步决策与四节待实现内容）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户定了混合引擎策略，并要求把 PP-ONNX 从"兜底"提升为"保证路径"（任何装了本版的机器上都能离线跑，不依赖系统语言包与用户手动下载），同时要求进入实现前先把坐标映射、置信度/纠错、语言包 fallback、真实样本验收四项写进 spec。调研中核到两个会影响实现的事实：Windows `OcrWord` 根本没有置信度属性，且它的框坐标落在去偏斜后的坐标系里（`TextAngle`），这两点必须先落到 spec 与类型上。
**验证:** `cargo test -p lumelog-core --lib ocr::` 6 passed / 0 failed（conf 改类型后用例同步通过）；`cargo clippy --workspace --all-targets -- -D warnings` 无警告；`cargo bench -p lumelog-core --bench ocr_grid` 仍为 1.04ms 量级（`[1.0208 ms 1.0378 ms 1.0569 ms]`）。
**未验证:** 模型分发方案与运行时选型尚未拍板，引擎后端未实现，识别率与耗时需真实样本实测。

## 2026-11-10 — 真实黑盒回归（macOS）：143 条用例逐条实测，暴露 5 处问题

**Files:** Add `TEST-REPORT-log-lume-2026-11-10.md`（143 条用例表，分 DOC/SRC/CAN/CORE/APP/FE/SYS/GUI 八组，逐条填真实「测试结果 / 实际结果」；含未通过用例清单、观察项与复现命令；未执行项写明未测原因）；Delete `docs/reviews/2026-11-10-blackbox-test-cases.md`、`docs/reviews/2026-11-10-blackbox-test-report.md`（旧黑盒用例集与报告由本次实测报告取代）；Add `docs/reviews/.notelume-backup/2026-11-10/2026-11-10-real-test-cases-20-11-04.md`（上一轮 macOS 实测用例表备份）；Modify `CHANGELOG.md`（本条目）。
**Why:** 需要一份「对当前源码、可复现、结果真实」的回归基线：CLI 黑盒 99 次命令逐条实跑、Rust 精确用例逐条 `--exact` 执行、前端 42 条逐条 `vitest -t` 加全量 39 文件 314 用例，并用 test-mentor 门禁复核用例结构与覆盖（92/100、风险低、负例+边界 73%）。本次同时暴露 UTF-16 识别与只读文件保存两处真实缺陷，需要留档供后续修复。
**验证:** `cargo test -p lumelog-core -p lumelog-can`（core 123、can 25，0 failed）；`cargo test -p lumelog-app`（184 passed / 0 failed）；`npx tsc --noEmit` exit 0；`npx vitest run` → 39 files / 314 tests 全绿；`npm run build`（tsc + vite build）✓ built in 5.12s；CLI 黑盒 99 次命令实跑（`lumelog` / `lumelog-can`，夹具在 /tmp/loglume-tc-20261110，未写入仓库）；`case-gate.js --file cases.json --md` → 92/100 通过、风险低；`defect-kb.js match` → 命中 DP-14「时区与编码问题」。
**未验证:** GUI 交互 6 条（GBK 状态栏往返、>200MiB 只读虚拟列表、Ctrl+G 与矩形选择、保存冲突三选、PDF/BLF/MF4 真实渲染、单实例与文件关联）——本机无可交互桌面会话且仓库内无真实样本；另记录 5 处问题本次未修复：DOC-06/07 无 BOM 的 UTF-16 被判成 ISO-8859-1/GBK 乱码、DOC-08 手动切 UTF-16 后行尾出现 U+FFFD（`set_encoding` 未重建对齐索引）、DOC-37 只读文件保存被 temp+rename 绕过（只读特判仅 Windows 存在）、DOC-48 `lumelog` 无 `--help`、CAN-17 `--out jsonl` 时 `--limit` 被忽略。

## 2026-11-10 — 调研图片转文字（本地 OCR）并验证列还原

**Files:** Add `crates/lumelog-core/src/ocr.rs`（词框 → 行列网格 → 取列：按纵向重叠分行，按"绝对宽度 ≥6px 且 ≥1.5 倍中位词宽且跨行重复"的列缝切列，格内多词空格连接；`Grid` 提供 `column_count`/`column_values`/`column_text`/`to_tsv`/`to_aligned_text`；含 6 个单测）；Add `crates/lumelog-core/benches/ocr_grid.rs`（400 行 × 8 列表格重建基准）；Modify `crates/lumelog-core/src/lib.rs`（挂 `pub mod ocr`）；Modify `crates/lumelog-core/Cargo.toml`（注册 bench 目标）；Add `docs/specs/2026-11-10-image-ocr-column-design.md`（调研：引擎候选对比、体积约束、门槛建议、风险、分期路线）；Modify `docs/features.md`（待做里加「图片转文字（本地 OCR，列还原 + 选列提取）」）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户要在截图转文字后保持列不变并能挑出某一列的数据，且不调用大模型。调研结论：OCR 是传统检测+识别模型，本地离线可跑；Windows.Media.Ocr 与 macOS Vision 是系统自带（+0MB 体积），Linux 需 PP-OCR ONNX（模型按需下载），三者输出可统一成"词+像素框"。真正的工作量在列还原，故先把引擎无关的那部分做成核心模块并验证，避免选型反复。
**验证:** `cargo test -p lumelog-core --lib ocr::` 6 passed / 0 failed（表格保列、格内多词合并、日志行等宽词距不误判为列、列只在部分行出现、TSV/对齐文本输出、越界列返回空）；`cargo bench -p lumelog-core --bench ocr_grid` → `ocr_grid_from_words_400x8 time: [1.0208 ms 1.0378 ms 1.0569 ms]`（9600 词框重建 1.04ms，相对 OCR 秒级可忽略）；`cargo test --workspace` 全绿。
**未验证:** 各引擎在真实中文表格截图上的识别率与耗时、Linux ONNX 后端、体积随模型分发的取舍——调研文档里列为待拍板项。

## 2026-11-10 — 多光标进宏录制，状态栏显示光标数

**Files:** Modify `app/frontend/src/editortools.ts`（宏操作新增 `cursors`（光标集，行/列坐标）与 `multi-edit`（各光标互不相同的相对编辑）两类，`isMacroOp` 校验它们的形状）；Modify `app/frontend/src/editor.ts`（录制侧：`captureCursors` 记多光标光标集（纯单光标点击仍不记），多光标编辑事务按光标折叠成单光标操作或 `multi-edit`；重放侧：`insert`/`delete`/`del-word`/`move` 改为作用到所有光标，新增 `applyCursors`/`applyMultiEdit`，`applyMove` 的行首/行尾按每个光标计算；`startRecording` 起始即为多光标时先记一条光标集；新增 `onCursors` 回调上报光标数）；Modify `app/frontend/src/statusbar.ts`（`setPos` 增加 `cursors` 参数，多光标时显示「N 个光标」）；Modify `app/frontend/src/main.ts`（接线 `onCursors` → `updatePos`，状态栏带出光标数）；Modify `app/frontend/src/editor.test.ts`（新增 4 例：多光标打字录制→重放、多光标 Backspace 重放、各光标不同的编辑落成 `multi-edit`、回到单光标也记一条）；Modify `app/frontend/src/editortools.test.ts`（新操作类型往返 + 坏数据丢弃）；Modify `app/frontend/src/statusbar.test.ts`（光标计数显示）；Modify `docs/features.md`（Plan 47 条目，Plan 32 里"宏录制不记多光标"改为不记单光标点击）；Add `docs/specs/2026-11-10-multi-cursor-macro-design.md`；Modify `CHANGELOG.md`（本条目）。
**Why:** Plan 32 把多选区事务整段跳过，多光标编辑完全不进宏；Plan 30 的重放只作用在 `selection.main`，多光标下即使录进去也只是主光标的垃圾。多光标已经是编辑器的一等能力（Alt 列选择 + Ctrl 点击），宏理应跟上：录制光标集，重放时对所有光标生效。
**验证:** `npx tsc --noEmit` exit 0；`npx vitest run` 314 passed / 39 suites（editor.test.ts 20 例、statusbar.test.ts 8 例）；`cargo test --workspace` 393 passed / 0 failed；`cargo clippy --workspace --all-targets -- -D warnings` 无警告。真实窗口 CDP 复测：Ctrl+左键点击后状态栏显示「行 3/9 · 列 5 · 2 个光标」；命令面板「宏：开始录制」→ 两光标处输入 X 得 `aaaaX\nbbbb\nccccX`；「宏：停止录制」→ 重置文档→「宏：播放」→ 文档再次变为 `aaaaX\nbbbb\nccccX`。

## 2026-11-10 — 给列选择/多光标补回归测试与文档

**Files:** Modify `app/frontend/src/editor.test.ts`（新增 3 例：`EditorState.allowMultipleSelections` 已开、多 range 选区经 state 更新后仍保留 2 个 range、矩形选区样式已注册进 `EditorView.mouseSelectionStyle`）；Modify `docs/features.md`（写清 Alt+左键拖拽出矩形选区、Ctrl+左键点击追加光标，两者都依赖 `allowMultipleSelections`；宏那句改成"宏录制不记多光标，编辑器本身的多光标编辑不受影响"）；Modify `CHANGELOG.md`（本条目）。
**Why:** 上一条把 `allowMultipleSelections` 打开后没有测试兜底，再被关掉不会有任何用例变红。jsdom 没有布局，鼠标坐标级的交互测不了，改为锁住两个配置事实。去掉那行时前两例会变红，其中"多 range 选区保留"报 `expected 1 to be 2`，正是多 range 被塌缩成 main 的现象。
**验证:** `npx tsc --noEmit` exit 0；`npx vitest run` 307 passed / 39 suites（editor.test.ts 16 例）；`cargo test -p lumelog-app` 183 passed。真实窗口 CDP 复测：Ctrl+左键点击两次得到 3 个光标（0 / 7 / 83），`Input.insertText` 的 ZZ 同时替换两处，Ctrl+Z 一次撤销复原；释放 Ctrl 后 Alt+左键拖拽得到 2 行矩形选区（7..16 / 41..50）并替换旧选区。

## 2026-11-10 — 开启编辑器多选支持，矩形选择可用

**Files:** Modify `app/frontend/src/editor.ts`（`buildState` 的扩展列表在 `rectangularSelection()` 后补 `EditorState.allowMultipleSelections.of(true)`）；Modify `docs/2026-11-10-all-features-test-cases.md`（EDT-13 改为通过，第 4/5/7/8 节同步更新）；Modify `CHANGELOG.md`（本条目）。
**Why:** EDT-13 最初判不通过：Alt+拖拽只得到普通选区。复盘定位到根因——`rectangularSelection()` 的矩形选区是每行一个 range 的多 range 选区，而 CM 的 state 更新对未启用 `allowMultipleSelections` 的事务把新选区做 `asSingle()` 塌缩，矩形选区一进状态就只剩一行那条，表现永远和普通拖拽一样。
**验证:** 真实窗口 CDP Alt+拖拽（鼠标事件 modifiers 带 Alt 位）：选区 3 个按行 range（line1 7..20 / line2 41..54 / line3 75..88）、drawSelection 画 3 个选区；矩形选区上 `Input.insertText` 的 XY 同时替换行 2–4 同列文本，Ctrl+Z 撤销后文档恢复、tab 无脏标。`npx tsc --noEmit` exit 0；`npx vitest run` 304 passed / 39 suites；`cargo test -p lumelog-app` 183 passed；`cargo clippy --workspace --all-targets -- -D warnings` 无警告。

## 2026-11-10 — 清掉 workspace clippy 存量告警

**Files:** Modify `app/src-tauri/src/menu.rs`（`AboutMetadata`、`SubmenuBuilder` 按目标平台拆 import，仅供 macOS `build()` 用；`mi()` 加 `#[cfg_attr(not(target_os = "macos"), allow(dead_code))]`）；Modify `app/src-tauri/src/lib.rs`（`.menu(|app| menu::build(app))` 直接传 `menu::build`；`setup` 闭包在非 macOS 分支 `let _ = app;`）；Modify `app/src-tauri/src/ai.rs`（`error_text` 里 `.and_then(|m| error_text_opt(m))` 两处换成函数引用）；Modify `app/src-tauri/src/gitinfo.rs`（`assert_eq!(git_merge_state(&work).unwrap(), false)` 改 `assert!(!…)`）；Modify `crates/lumelog-can/src/source/mod.rs`（`pub use` 从测试模块后面移到 `hex_to_bytes` 之后）；Modify `CHANGELOG.md`（本条目）。
**Why:** clippy 1.99 起默认启用了 `items_after_test_module`、`bool_assert_comparison`，加上 macOS 专用代码在 Windows 目标下剩出的未用 import/变量/函数，`cargo clippy --workspace --all-targets -- -D warnings` 一直过不去。改法都按告警建议，不动行为。
**验证:** `cargo clippy --workspace --all-targets -- -D warnings` Finished，0 告警；`cargo test --workspace` 全绿 0 failed（lumelog-app 183 passed、lumelog-core 118 passed、cli_smoke 13 passed）；`cargo test -p lumelog-app -p lumelog-can` 复跑 183 passed / 0 failed。

## 2026-11-10 — 修只读列表空行、PDF 文本层、Git 网络错误码

**Files:** Modify `app/frontend/src/ipc.ts`（新增 `oneShotChannel()`；`loadWindow`、`loadAllText`、`docSetEncoding` 改为等 Channel 消息落地后再读数据，带 2s 超时兜底）；Modify `app/frontend/src/pdfview.ts`（`renderTextLayer` 把 `{ items, styles: {}, lang: null }` 换成完整 `TextContent`，catch 里改调 `onError`；`render()` 的页面类型同步为 `getTextContent(): Promise<TextContent>`，删掉不再用的 `TextItem` 导入）；Modify `app/src-tauri/src/gitinfo.rs`（`map_remote_err` 拆出 `is_network_failure()`，加 `ErrorClass::Net` 与中文连接失败关键词；新增单测 `remote_error_classifies_network_messages`）；Modify `CHANGELOG.md`（本条目）。
**Why:** 242MB 日志的只读虚拟列表行号正常但行文本为空：Tauri Channel 的回调走独立通道，实测 `doc_chunk` 的 invoke 2ms resolve、消息 3ms 才到，前端在 `await` 后立刻读变量拿到 undefined。PDF 文本层为空：pdf.js 的 `TextLayer.#appendText` 会查 `styles[fontName]`，传空的 `styles` 让它抛 TypeError，异常被 `catch {}` 吞掉，换成系统里 6 页的标准 PDF 也一样。Git 远端不可达返回 `code:"git"`：`map_remote_err` 只匹配英文关键词，中文 Windows 的 libgit2 返回「无法与服务器建立连接」时落到默认分支。
**验证:** `npx tsc --noEmit` exit 0；`npx vitest run` 304 passed / 39 suites；`cargo test -p lumelog-app` 183 passed（含新增单测）；`cargo build -p lumelog-app` 4.98s。真实 Tauri 窗口（debug + Vite dev + CDP 9222）复测：242,808,915B 日志的 `.list-text` 前 6 行显示真实日志文本；标准 6 页 268KB PDF 的 `div.textLayer` children=141 / spans=105 / 文本含 `Page 1 of 6`，搜索 `license` 命中 38；`git_fetch` 对 `https://127.0.0.1:9/no.git` 返回 `code:"network"`「无法连接远端：…」。

## 2026-11-10 — CLI 参数校验与输出修 4 处

**Files:** Modify `crates/lumelog-core/src/bin/lumelog.rs`（`parse()` 新增 `is_negative_integer()`，负整数按值解析；`open_doc` 拒绝空 `--file`；`cmd_open` 把 `--head` 校验提到写 JSON 摘要之前，并按行去掉 CRLF 的 `\r`；`--max` 非法值改报 `--max must be a non-negative integer`）；Modify `crates/lumelog-core/tests/cli_smoke.rs`（新增 4 条：空 `--file`、`--head` 非法值不写摘要、CRLF `--head` 去 CR、`--max` 负值提示）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用例执行时发现 `--head abc` 先输出半截摘要再报错；`--max -1` 被当成新选项报 `unknown option '--1'`；空 `--file` 交给系统报「找不到指定的路径」；CRLF 文件 `--head` 输出夹带 `\r`。
**验证:** `cargo test -p lumelog-core -p lumelog-can` 210 passed / 0 failed / 1 ignored（cli_smoke 13 passed）；`cargo test -p lumelog-app` 182 passed；`npx vitest run` 292 passed；`cargo clippy -p lumelog-core --all-targets -- -D warnings` 无警告；重跑 DOC-11、DOC-21、DOC-22、SRC-10 及相关回归命令，输出与预期一致。
## 2026-11-10 — 补人读版测试用例文档

**Files:** Add `docs/reviews/2026-11-10-real-test-cases.md`（范围与环境、统计、33 条速查表、按模块分组的逐条明细（标签/前置条件/测试数据/步骤/预期结果/实际结果/判定）、未通过与部分验证、疑似缺陷复核、观察项、证据文件、复跑门禁命令；与 `docs/reviews/2026-11-10-real-test-cases.json` 逐条同源，JSON 保留作 `case-gate.js` 的机器可读输入）；Modify `CHANGELOG.md`（本条目）。
**Why:** 上一条只把 JSON 用例表入库，用户指出「测试用例不用 md 文档写我在怎么看」——JSON 适合作门禁输入，但人工阅读与评审不便；仓库里 `docs/reviews/2026-11-09-test-cases.md` 本来就是人读的 Markdown 报告，本次对齐这个习惯。md 只做排版与索引，实际结果、数字、结论全部原样保留，不新增推测。
**验证:** 逐条脚本比对：33 个明细标题、33 行速查表齐全，`actual`/`expected`/`precondition`/`data`/`steps` 五类字段在 md 中缺失均为 0；明细区 31 条通过、2 条部分验证（`TC-029`/`TC-030`）、0 条不通过，与汇总一致；`git diff --check` 无问题；`case-gate.js --file docs/reviews/2026-11-10-real-test-cases.json --md` 退出码 0、100/100 仍通过。纯文档改动，未改应用代码。

## 2026-11-10 — 真实执行测试用例表入库

**Files:** Add `docs/reviews/2026-11-10-real-test-cases.json`（`TC-001`～`TC-033` 共 33 条用例，与本轮实际执行产出的 `cases.json` 逐字节一致；`id/module/title/precondition/steps/data/expected/actual/priority/type/method` 11 个字段齐全，33 条 `actual` 全部为实测输出、0 条留空；模块分布 core CLI 11、CAN CLI 11、macOS 原生菜单 3、前端 UI 2、桌面运行环境 2，性能/兼容性/非功能/自动化测试套件各 1；优先级 P0 3 / P1 19 / P2 10 / P3 1）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户要求「实际测试，不止测试代码」且「测试出来真的结果要填」。此前这 33 条带真实 `actual` 的用例表、执行报告与门禁报告只存在于会话 artifact 目录和被 git 忽略的 `target/` 下，clone 仓库看不到实测证据，也没法随代码一起评审。把用例表纳入版本管理，并在日志里写清来源与验证口径。`actual` 只记录真实命令/GUI 输出，未执行的项不代填；几处疑似缺陷经复核为设计或工具行为（`--limit` 与 `--out jsonl|csv` 组合打印全部帧、空白工作区不弹右键菜单、`pbpaste` 读的是 legacy `string` flavor、并发 `cargo run` 争用共享 `target/debug`），用例表里已写明结论。仓库内此前只有 `docs/reviews/2026-11-09-test-cases.md`（Windows 平台的 Markdown 报告），本次是 macOS 真实 GUI/CLI 执行的结构化用例表，按同目录日期前缀命名。
**验证:** `shasum -a 256` 原件与入库文件均为 `6c5ed3d1…c8`；`json.load` 解析出 33 条，`actual` 33 填 0 空；`node case-gate.js --file docs/reviews/2026-11-10-real-test-cases.json --md` 退出码 0，结论通过、覆盖率 100/100（阈值 70）、风险低、23 项检查全通过、五维均 100、负例+边界占比 48%、平均步骤 1.8。纯用例数据与文档改动，未改应用代码，未重跑应用测试套件。

## 2026-11-10 — 补充编码菜单、原生菜单契约与测试生成器用例

**Files:** Add `app/frontend/src/encoding-menu.test.ts`（7 例：`extOf` 的 POSIX/Windows 路径、大小写、多点扩展名、点文件/无扩展名/目录尾斜杠，`ENCODINGS` 13 项顺序、`display === label`、GB2312 不单列而 GB18030 兜底、`EOL_OPTIONS` 三项）；Add `app/frontend/src/menu-contract.test.ts`（5 例：通过 Vite `?raw` 读取 `menu.rs` 与 `main.ts`，断言 7 个中文菜单分类顺序、菜单 id 唯一、每个 Rust 菜单项都落到 `ACTION_DEFS` 或 `runMenuAction` 分支、没有失效分支、键位动作 id 与菜单一致）；Modify `crates/lumelog-core/src/tests_common.rs`（新增 `#[cfg(test)] mod tests` 4 例：空输入、行数/行格式、固定种子确定性与前缀稳定、`gen_log(1)` 与 `gen_log_lines` 字节一致且为合法 UTF-8）；Modify `CHANGELOG.md`（本条目）。
**Why:** `encoding-menu.ts` 是前端唯一没有专属测试的纯逻辑模块，标签断言此前寄养在 `ipc.test.ts`；macOS 原生菜单 id 与前端分发是跨语言契约，新增菜单项容易漏接 handler 或留下死分支；`tests_common` 被单测/集成测试/基准共用却自身没有自测。契约测试特意不用 `node:fs`，避免引入 `@types/node` 依赖。
**验证:** `npx tsc --noEmit` 通过；`npx vitest run` 39 文件 / 304 tests 全绿（新增 12 例）；`cargo test --workspace` 388 passed / 0 failed（新增 4 例）；`npm run build`（tsc + vite build）通过。

## 2026-11-10 — README 改成中英双语，去掉双推说明

**Files:** Modify `README.md`（按 https://gitee.com/hackerSnail/note-lume 的 README 结构改为双语：顶部加英文定位段与「中文 / English」导航，仓库信息行改成中英对照；正文拆成 `## 中文` 与 `## English` 两大节，内部各 9 个 `###` 章节；中文内容不变，只把原 `##` 章节降为 `###`；新增对应的英文 Overview / Highlights / Quick Start / Keyboard Shortcuts / Tech Stack / Project Layout / Configuration / Contributing / License，数字、命令、文件名、许可证和中文名与中文版一致；中英两处贡献指南各删掉「GitHub 与 Gitee 两个仓库都要推送」和「Push to both GitHub and Gitee so the mirrors stay in sync.」）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户要求 README 写成和 NoteLume 类似的中英双语；另外确认 Gitee 自动同步 GitHub 已覆盖手动双推，贡献指南不用再要求贡献者推两个仓库。此前「重写 README」条目里写的「不放 English 段落」是当时的状态，这条补上英文版。
**验证:** 纯文档改动，未跑测试。`Select-String` 核对中文 9 个 `###` 章节、English 9 个 `###` 章节；图片 / `<img` / badge / 图片后缀 0 处；中英贡献指南各剩 2 条，「两个仓库」「both GitHub and Gitee」「镜像」0 处；`git diff --stat -- README.md` 为 +141 / -11。

## 2026-11-10 — README 补上 Apache-2.0 许可证说明

**Files:** Modify `README.md`（顶部仓库行的「仓库尚未声明许可证，商用或分发前请留意」改为「许可证：Apache-2.0（见 [LICENSE](LICENSE)）」；「许可证」章节改为 [Apache License 2.0](LICENSE)）；Modify `CHANGELOG.md`（本条目）。
**Why:** `b3bd672 add LICENSE.` 加入了 Apache License 2.0 全文（201 行），README 里两处「尚未声明许可证」和仓库现状不符。
**验证:** 纯文档改动，未跑测试。`Get-Content LICENSE -TotalCount 5` 确认是 Apache License Version 2.0；`Select-String` 检查 README 中「尚未声明许可证」0 处；`git diff --stat -- README.md` 为 +2 / -2。

## 2026-11-10 — 开发端口改为 1520，避开 NoteLume

**Files:** Modify `app/frontend/vite.config.ts`（`server.port` 1420 → 1520，`strictPort: true` 保留；注释写明与 NoteLume 的 1420 分开）；Modify `app/src-tauri/tauri.conf.json`（`build.devUrl` 同步为 `http://localhost:1520`）；Modify `README.md`（开发服务器地址同步）；Modify `CHANGELOG.md`（本条目）。
**Why:** NoteLume 的 dev server 也固定在 1420，两个应用同时打开时会抢端口；本项目改到 1520 后两边可以同时跑。
**验证:** 用 Vite 的 `loadConfigFromFile` 加载 `vite.config.ts`，得到 `VITE_PORT=1520 STRICT=true`；`tauri.conf.json` 读回 `TAURI_DEVURL=http://localhost:1520`；`npm test` 37 文件 / 292 tests 全绿（`TEST_EXIT=0`）；`Get-NetTCPConnection -LocalPort 1520 -State Listen` 显示端口空闲，验证时启动的 Vite 进程没有残留。`docs/plans/2026-10-24-m0-m1-editor-core.md` 里的 1420 是当时的计划记录，未改。

## 2026-11-10 — 定中文名「澄章」，写进 README

**Files:** Modify `README.md`（标题 `LogLume · LumeLog` 改为 `LogLume · 澄章`；简介里 `LogLume 既是……` 改为 `LogLume（中文名「澄章」）既是……`；README 里不再出现 `LumeLog` 字样，`com.lumelog.desktop`、`lumelog-core` 等标识与 crate 名保持原样）；Modify `CHANGELOG.md`（本条目）。
**Why:** 用户定下产品中文名为「澄章」。此前 README 标题沿用 `LumeLog` 作副名，没有中文名，和参考的 NoteLume README（`NoteLume · 文溯`）写法不一致。
**验证:** 纯文档改动，未跑测试。`Select-String` 核对「澄章」出现在 README 第 1、11 行，`LumeLog` 字样 0 处；`git diff --stat -- README.md` 为 +2 / -2。

## 2026-11-10 — 重写 README，对齐 NoteLume 的章节与语气

**Files:** Modify `README.md`（按 https://gitee.com/hackerSnail/note-lume 的 README 结构重写：居中标题与一句话定位、简介对比 VS Code / Notepad++ / Sublime / Notepad--、功能亮点、快速开始（平台产物表、从源码运行命令、构建与测试）、快捷键表、技术栈、目录结构、配置、贡献指南、许可证；只写文字，不放图片、徽章、视频和 English 段落；仓库链接与 clone 地址统一为 `https://github.com/HackerSnail/LogLume`，目录名同步 `cd LogLume`；「适合谁用」把嵌入式 / HIL 工程师与普通开发者并列，去掉主次措辞）；Modify `CHANGELOG.md`（本条目）。
**Why:** 原 README 是能力清单加构建说明，没有产品定位和上手路径；用户要求参照 NoteLume 的 README 重写，并明确现在只要文字、链接用 GitHub、两类用户同等重要。
**验证:** 纯文档改动，未跑测试。`Select-String` 检查 README 中 `![` / `<img` / badge / 图片后缀 0 处；`Test-Path` 核对 `docs/features.md`、`docs/test-checklist.md`、`docs/claude.md`、`app/src-tauri/tauri.conf.json`、`app/frontend/src/keymap.ts` 均存在；默认快捷键 6 个与 `keymap.ts` 的 `DEFAULT_BINDINGS` 一致；`git diff --stat -- README.md` 为 +82 / -63。

## 2026-11-10 — 修复 macOS 符号链接路径下的 Git 状态探测

**Files:** Modify `app/src-tauri/src/gitinfo.rs`（新增 `repo_relative_path()`：把 `repo.workdir()` 与传入文件路径都 `canonicalize()` 后再 `strip_prefix`；`probe_repo` 的文件状态、`last_commit_for` 的树路径查找、`git_stage_and_commit` 的 `index.add_path` 三处统一改用它；新增 `#[cfg(unix)] probe_handles_symlinked_workdir_path` 回归测试：通过符号链接打开仓库仍能识别未跟踪文件）；Modify `CHANGELOG.md`（本条目）。
**Why:** 运行 `cargo test --workspace` 时 `gitinfo::tests::init_probe_commit_roundtrip` 失败（`file_status` 为 `None`，预期 `未跟踪`）。macOS 的 `TMPDIR=/var/...` 是 `/private/var/...` 符号链接，libgit2 返回规范化后的 workdir，原代码直接 `strip_prefix` 匹配不上，导致文件状态、最近提交、暂存提交都可能定位不到文件。首次执行还遇到 `web_atoms` 构建脚本产物目录为空的本地缓存问题，`cargo clean -p web_atoms` 后恢复正常，与源码无关。
**验证:** `cargo test --workspace` 全绿（384 passed / 0 failed，含新增回归测试）；`npm run build`（`tsc --noEmit` + vite build）通过；`npx vitest run` 37 文件 / 289 tests 全绿；`cargo clean -p web_atoms` 后不再出现构建脚本产物缺失。

## 2026-11-10 — 补 README、同步推送 Gitee 与合并解析

**Files:** Add `README.md`（项目定位、能力清单、技术栈、目录结构、环境要求、安装/运行/构建/测试命令、macOS 原生菜单与窗口说明、双仓库推送约定）；Modify `CHANGELOG.md`（本条目）；前序提交 `c50b3a3` 含合并远程语法高亮系列后的解析：删除 `app/frontend/src/main.ts` 中与远程 `contextmenu.ts` 重复的简易中文右键菜单、恢复 `styles.css` 原有 `.app-menu` 样式、同步 `package-lock.json` 新增语言包依赖；`e56015f` 为远程 `main` 的三方合并提交。
**Why:** 用户 clone Gitee 仓库后看到仍停在 `a5b4877`，因为此前只推送了 GitHub；README 缺失导致项目无法按说明运行。同时补齐 Gitee 远程并推送，使两个仓库一致。
**验证:** `npm ci --dry-run` 通过；`npx tsc --noEmit` 通过；`npm test` 37 文件 / 289 tests 全绿；`cargo check -p lumelog-app` 通过；`git ls-remote origin refs/heads/main` 与 Gitee `main` 均核对提交一致。

## 2026-11-09 — 自实现 Astro / HCL(Terraform) / Zig 高亮

**Files:** Modify `app/frontend/src/language.ts`（新增 `astro`/`hcl`/`zig` 三个 `simpleMode` 模式：Astro 覆盖 `---` frontmatter、HTML 标签/属性/注释、`{}` 表达式；HCL 覆盖 `resource/data/...`、块标签、`key = value`、字符串与 `${}` 插值、heredoc、注释；Zig 覆盖关键字/基础类型/`@builtin`/error set/多行 `\\` 字符串/数字/注释；`.astro/.hcl/.tf/.tfvars/.zig/.zon` 自动识别）；Modify `app/frontend/src/language.test.ts`（映射与三语言示例）；Modify `app/frontend/src/docKind.ts`（同步非日志）。
**Why:** npm 上没有可用的 CodeMirror 6 Astro/HCL/Zig 包；用户要求自己实现，因此用 `simpleMode` 写真实 tokenizer，不拿近似语言冒充。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 289 tests 全绿；`npm ci --dry-run` 通过。

## 2026-11-09 — 补 Godot 场景/资源高亮（.tscn / .tres / .godot）

**Files:** Modify `app/frontend/src/language.ts`（新增 `godot` 模式：`[gd_scene]`/`[node]`/`[resource]` 等 section、键值、`ExtResource/SubResource`、`Vector2/Color/Transform2D` 等值类型、字符串/数字/布尔/注释；`.tscn/.tres/.godot` 自动识别）；Modify `app/frontend/src/language.test.ts`（映射与 `.tscn` 示例）；Modify `app/frontend/src/docKind.ts`（tscn/tres/godot 同步为非日志）。
**Why:** 用户要求补 Godot 场景/资源文件；它们是 Godot 自定义文本格式，GDScript 模式不能覆盖。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 289 tests 全绿；`npm ci --dry-run` 通过。

## 2026-11-09 — 补 GDScript（Godot）高亮

**Files:** Modify `app/frontend/src/language.ts`（新增 `gdscript` 模式：基于 `simpleMode` 实现关键字、内置类型/函数、注解、`$NodePath`、`%Unique`、单/双/三引号字符串、数字、注释；`.gd/.gdscript` 自动识别）；Modify `app/frontend/src/language.test.ts`（映射与 GDScript 示例）；Modify `app/frontend/src/docKind.ts`（gd/gdscript 同步为非日志）。
**Why:** 用户澄清「gdot 做游戏的」指 Godot 的 GDScript，不是 Graphviz DOT；npm 上没有现成的 CodeMirror 6 GDScript 包，因此用 `simpleMode` 实现真实语法，不用其他语言冒充。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 289 tests 全绿；`npm ci --dry-run` 通过。

## 2026-11-09 — 补 Graphviz DOT 高亮（社区包 @viz-js/lang-dot）

**Files:** Modify `app/frontend/package.json` + `package-lock.json`（新增 `@viz-js/lang-dot@1.0.5`）；Modify `app/frontend/src/language.ts`（新增 `dot` 模式，`.dot/.gv` 自动识别）；Modify `app/frontend/src/language.test.ts`（映射与 `digraph` 解析断言）；Modify `app/frontend/src/docKind.ts`（dot/gv 同步为非日志）。
**Why:** 用户点名 Graphviz DOT 这类小众语言；此前 `.dot/.gv` 会静默回落 PlainText。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 289 tests 全绿；`npm ci --dry-run` 通过。

## 2026-11-09 — 二次扩充语言覆盖：GraphQL / Solidity / Liquid / Angular / WASM + 20 余种 legacy 语言

**Files:** Modify `app/frontend/package.json` + `package-lock.json`（新增 `cm6-graphql@1.0.0`、`@replit/codemirror-lang-solidity@6.0.2`、`@codemirror/lang-liquid@6.3.3`、`@codemirror/lang-angular@0.1.4`、`@codemirror/lang-wast@6.0.2`、`graphql@16.11.0`、`@codemirror/lint@^6.9.7`）；Modify `app/frontend/src/language.ts`（新增 GraphQL/Solidity/Liquid/Angular/WASM 与 Dockerfile/GNU Assembly/OCaml/F#/SML/CoffeeScript/Crystal/D/Elm/Fortran/Groovy/Julia/Pascal/Puppet/Pug/Scheme/Tcl/Visual Basic/LaTeX/Nginx/WebIDL/Properties；新增按文件名识别 Dockerfile/CMakeLists.txt/nginx.conf/Jenkinsfile/Gemfile/Rakefile/Vagrantfile）；Modify `app/frontend/src/editor.ts` + `main.ts`（AUTO 改为 `autoModeIdForPath`，传入完整路径）；Modify `app/frontend/src/language.test.ts`（映射、文件级识别、20+ 语言解析断言）；Modify `app/frontend/src/docKind.ts`（同步新增扩展名为非日志）。
**Why:** 用户反馈「语言还是少了」；本轮按可用 legacy 模式与社区包做二次扩展，并补上无扩展名文件的识别。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 289 tests 全绿；`npm ci --dry-run` 通过。
**仍缺:** Astro、HCL/Terraform、Zig 在 npm 上无可用 CM6 语言包（查询失败），暂不近似接入。

## 2026-11-09 — 补 Verilog / VHDL 高亮

**Files:** Modify `app/frontend/src/language.ts`（新增 `verilog`/`vhdl` 模式；`.v/.sv/.svh/.vh` → Verilog，`.vhd/.vhdl` → VHDL）；Modify `app/frontend/src/language.test.ts`（扩展名映射与解析断言）；Modify `app/frontend/src/docKind.ts`（同步为非日志）。
**Why:** 用户询问 Verilog/VHDL 是否支持；此前 `.v/.vhd` 会静默回落 PlainText。SystemVerilog 用 Verilog 模式近似。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 287 tests 全绿。

## 2026-11-09 — 引入社区语言包：PHP / Vue / Svelte / SCSS / Sass / Less

**Files:** Modify `app/frontend/package.json` + `package-lock.json`（新增 `@codemirror/lang-php@6.0.2`、`@codemirror/lang-vue@0.1.3`、`@replit/codemirror-lang-svelte@6.0.0`、`@codemirror/lang-sass@6.0.2`、`@codemirror/lang-less@6.0.2`）；Modify `app/frontend/src/language.ts`（新增 php/vue/svelte/scss/sass/less 模式；PHP 以 HTML 为 base 语言，Sass 区分缩进语法）；Modify `app/frontend/src/language.test.ts`（扩展名映射 + 六种语言解析断言）；Modify `app/frontend/src/docKind.ts`（vue/svelte 同步为非日志）。
**Why:** 上一条交付说明 PHP/Vue/Svelte 无现成包；用户要求引入社区包补齐常用前端/后端语言。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 287 tests 全绿；`npm ci --dry-run` 通过（lock 与 package.json 一致）。
**环境备注:** 本机 npm 11 解析 `pdfjs-dist` 的 `@napi-rs/canvas` 可选依赖时仍报 `Invalid Version`；本次临时移除 pdfjs 的 `optionalDependencies`、清理 lock 中 canvas 条目后完成安装，再恢复 node_modules 内 pdfjs 元数据。CI（Node 20）应不受影响，`npm ci` 校验已通过。

## 2026-11-09 — 补齐常用语言高亮并修正 JSX/TSX 方言

**Files:** Modify `app/frontend/src/language.ts`（新增 `jsx`/`tsx` 方言；补 Go、C#、Kotlin、Scala、Dart、Objective-C、Swift、Ruby、Lua、Perl、Haskell、Erlang、R、Clojure、Protobuf、CMake；扩展名映射同步；`clike` 用单模块多方言复用）；Modify `app/frontend/src/language.test.ts`（新增映射、JSX/TSX 与 `.ts` 泛型差异、16 种新语言解析冒烟）；Modify `app/frontend/src/statusbar.test.ts`（去掉硬编码下拉索引，按 value 断言）；Modify `app/frontend/src/docKind.ts`（同步新增语言扩展名为非日志，避免 AI 面板误判）。
**Why:** 审查发现 `.jsx` 使用未开 JSX 的 JS 解析器、`.ts` 反而开启 JSX（`<T,>` 泛型可能被误判）；Go/C#/Kotlin/Swift/Ruby 等常用语言落到 PlainText。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 287 tests 全绿。

## 2026-11-09 — 修复 AI 面板在非日志文件上使用日志专用文案/动作

**Files:** Add `app/frontend/src/docKind.ts`（`isLogDocument(path)`：代码/配置/数据/文档类扩展名判为非日志，`.log/.txt/无扩展名` 判为日志）+ `docKind.test.ts`；Modify `app/frontend/src/aipanel.ts`（空态标题/说明、模式下拉、placeholder、system prompt 按 `setDocKind(isLog)` 切换；非日志禁用「归纳错误模式」「总结查询结果」，explain 改「解释选中内容」）；Modify `app/frontend/src/aitasks.ts`（`buildExplainMessages` 新增 `isLog`，非日志使用文件语气与 `FILE_SYSTEM_PROMPT`）；Modify `app/frontend/src/main.ts`（`refreshPanels` 同步文档类型；右键 AI 子菜单按类型裁剪；`runAiScenario` 对非日志的 errors/query 明确阻断）；Modify `app/frontend/src/aipanel.test.ts`（新增非日志文案/禁用模式用例）。
**Why:** 用户截图指出：当前文件不是日志时，AI 面板仍显示「针对当前日志提问」并提供日志专用动作，属于文案与功能错配。
**验证:** `npx tsc --noEmit` 通过；全量 `npx vitest run` 37 文件 / 285 tests 全绿。

## 2026-11-09 — 修复 gitpanel 测试在 Node 26 下的 localStorage 缺失

**Files:** Modify `app/frontend/src/gitpanel.test.ts`（为测试注入内存版 `localStorage`：`Map` 实现 `Storage` 接口，经 `Object.defineProperty(globalThis, "localStorage", ...)` 安装，`beforeEach` 的 `localStorage.clear()` 恢复可用）。
**Why:** Node 26 在未传 `--localstorage-file` 时全局 `localStorage` 为 undefined，且 vitest 的 jsdom 不透明源下 jsdom 自带的 `Storage` 会抛错；上一提交的全量测试唯一失败即 gitpanel 12 例，全部卡在 `beforeEach` 的 `localStorage.clear()`。该失败与右键菜单无关，但会掩盖真实回归。
**验证:** `npx vitest run src/gitpanel.test.ts` 12 passed；全量 `npm test` 36 文件 / 281 tests 全绿；`npx tsc --noEmit` 通过。

## 2026-11-09 — 全覆盖右键菜单（对齐 NoteLume）+ 合入 AI 自定义模型

**依据：** 用户要求「所有右键参考 NoteLume 重绘，AI 要能自定义模型」。NoteLume 右键体系见 `src/main.js` 的 `placeMenu`/`makeMenuItem`/`showTreeMenu`/`attachEditorContextMenu`/`openEditContextMenu`/`openTabContextMenu`/`installGlobalContextMenu`，视觉见 `src/style.css` 的 `.cv-menu/.tree-menu/.cv-menu-item/.cv-menu-sep`。开工前先把已完成的 `origin/feat/ai-custom-model`（96cf458）fast-forward 合入 main，保留其「自定义」预设、手动填写模型与地址/模型分字段校验。

### Task 1. 通用右键菜单模块
**Files:** Add `app/frontend/src/contextmenu.ts`（单例 fixed 菜单、`clampMenuPosition` 视口内收、hover 子菜单、mousedown/Esc/wheel/resize 关闭、↑↓/Home/End/Enter 键盘导航；`CtxRow = 菜单项 | 分隔线 | 子菜单`）；Add `app/frontend/src/contextmenu.test.ts`（5 例：定位收边、点击执行、disabled 不执行、Esc/外部关闭、子菜单展开）；Modify `app/frontend/index.html`（新增 copy/cut/paste/select-all/external/bookmark/format/sort/follow/filter 图标）；Modify `app/frontend/src/styles.css`（`.ctx-menu` 190px/60vh/4px 内边距/`--r-md`/`--shadow-3`，行 28px/6px 圆角/hover 填充，层级高于模态）。
**Why:** 此前全站没有任何 `contextmenu` 处理，右键会弹 WebView2 原生菜单（返回/刷新/检查），和 NoteLume 的自绘菜单观感完全不一致。

### Task 2. 分区接入
**Files:** Modify `app/frontend/src/main.ts`（`installContextMenus` 单一 document 委托：编辑器→剪贴板+行操作/格式化/书签/AI/视图子菜单；只读列表→复制选中行/AI 解释/错误归纳/查询面板/跟随尾部；CAN·解析·CSV 表格→复制单元格/整行/在日志中定位；MF4 表格→复制单元格/整行；PDF 查看区→复制选中文本；标签页与侧栏文档→关闭/关闭其他/关闭全部/复制路径/在文件管理器中显示；input/textarea/contenteditable→撤销/剪切/复制/粘贴/全选；其余区域→压制原生菜单且不弹自绘）；Modify `app/frontend/src/tabs.ts`（`.tab` 写入 `data-doc-id`）；Modify `app/frontend/src/listview.ts`（`selectLine()` 让右键行先成为选区）；Modify `app/src-tauri/src/commands.rs`（`reveal_in_folder`：Windows `explorer /select,`、macOS `open -R`、Linux `xdg-open`，不存在返回 `[not_found]`）、`app/src-tauri/src/lib.rs`（注册）；Modify `app/frontend/src/ipc.ts`（`revealInFolder`）。
**Why:** 右键菜单必须落到日志/报文场景：编辑器与只读列表共用 AI 三场景，CAN/解析表格复用源行跳转，标签/侧栏复用既有 `handleClose` 的保存确认，未保存文档不会静默关闭。

**验证:** `npx tsc --noEmit` 通过；`npm run build`（tsc + vite）通过；`npx vitest run src/contextmenu.test.ts src/listview.test.ts src/tabs.test.ts` 23 passed；全量 `npx vitest run` 281 tests 中 269 passed，唯一失败为既有 `gitpanel.test.ts`（Node 26 + jsdom 29 下全局 `localStorage` 为 undefined，12 例均卡在同一 `beforeEach`，与本次改动无关）；`cargo check -p lumelog-app` 通过。
**未做 / 未验:** 未在真实 Tauri 窗口逐一右键点击走查（无交互桌面会话）；`reveal_in_folder` 未在 Windows 实际调用验证；`navigator.clipboard.readText()` 在 WebView2 的粘贴权限未实测（失败时 toast 提示，不静默）。

## 2026-11-09 — AI 自定义模型（feat/ai-custom-model，未合 main）

**依据：** NoteLume `src/ai-settings.js` 的预设 + `custom` 与 `customMemory`（切到预设再切回「自定义」时恢复已填地址/模型；`activePresetId` 只是高亮，不做地址回退），以及 `validateAiConfig` 的「缺少协议头 / 地址非法 / 模型为空」分档报错。LogLume 沿用既有的 `[ai]` 配置（`base_url`/`model`），不新增 schema。

### Task. 设置弹层的「自定义」项与行内校验
**Files:** Modify `app/frontend/src/aisettings.ts`（预设表加 `id`；新增「自定义」按钮与选中态；`customMemory` 保存切走时的地址/模型；`activePresetId` 只决定高亮；`baseUrlProblem`/`hostnameOf` 做协议头、空白、`new URL`、主机名检查；`validate` 改为返回字段 + 文案并写入 `.ai-err`；模型框始终可手填，拉取失败的行内提示明确「可直接手填模型名」）；Modify `app/frontend/src/styles.css`（`.ai-preset.active` 复用 `--accent`/`--accent-soft`，`.ai-err` 复用 `--danger`，未新增 token）；Modify `app/src-tauri/src/ai.rs`（`validate_config` 区分「缺少协议头」与「有协议但无主机名」，补单测）；Add `app/frontend/src/aisettings.test.ts`（5 例：自定义并列、切换保值、回显不含 Key、三类行内错误、拉取失败仍可手填）。
**与 NoteLume 一致:** 「自定义」与预设同排、当前地址不在预设里就高亮自定义；切走再切回保留已填值；输入框始终可手填模型名；地址/模型分字段报错。
**有意不同:** 没有按 host 分格的 Key 存储（LogLume 仍只有一个只写 Key）；未做 Ollama 探测/拉取与自动加载模型列表；模型候选仍用 `datalist`，测试连接按钮沿用既有「先保存再联网」流程。
**验证:** `npm test` 276 passed / 35 文件；`npm run build`（`tsc --noEmit` + vite）通过；`cargo test -p lumelog-app ai::tests` 17 passed。真实窗口（CDP `:9222` + DPI 感知截图）：预设行含 6 项（含自定义），保存 `https://gw.example.com/v1` + `my-model` 后关闭重开原样回显且「自定义」高亮、Key 框为空；缺协议头/`https://`/空模型分别显示对应行内红字并把焦点移到该字段，未调用 `ai_config_set`；验证写入的临时 `config.toml` 已删除。
**未做:** 未接真实自定义服务商做联网对话（无 Key）；未做自定义项的独立命名（配置里只留 base_url/model）。

## 2026-11-09 — AI 助手移植（feat/ai-assist，未合 main）

**依据：** NoteLume `src-tauri/src/ai.rs`（SSE 流）、`src/ai-settings.js`（按 host:port 明文存 key）、`src/ai-tasks.js`（提示词/上下文上限）、`src/ai-inline.js`（选区悬浮条）、`src/ai-panel.js`（对话/历史）。LogLume 按「设置与凭据 → 基础对话/流式 → 日志场景」三块落地；默认关闭，用户显式开启并填写接口后才联网。

### Task 1. 设置与凭据
**Files:** Add `app/src-tauri/src/ai.rs`（`read_ai_config`/`write_ai_config` 对 `config.toml` 的 `[ai]` 段字符串级读改写并保留其他段；`validate_config`：启用时 base_url 必须 http(s)、model 非空、温度 0–2；`is_loopback`；`AiConfigView` 只返回 `hasKey`，Key 永不回传前端；`ai_config_get`/`ai_config_set`，`api_key: None` 保持原值、`""` 清除）；Modify `app/src-tauri/src/commands.rs`（`read_config_text`/`write_config_text` 提为 `pub(crate)`）、`app/src-tauri/src/lib.rs`（注册）；Modify `app/frontend/src/ipc.ts`（`AiConfigView` + 错误码 `ai_disabled/ai_not_configured/ai_bad_url/ai_auth/ai_rate_limited/ai_http/ai_network` 及中文文案）；Add `app/frontend/src/aisettings.ts`（预设 DeepSeek/智谱/Kimi/OpenAI/Ollama；从关到开必须勾选「会向该地址发送选中的内容」；Key 只写不回显、单独「清除」；明文存储提示）；Modify `index.html`（`i-spark`）、`styles.css`、`main.ts`（顶栏入口、命令面板、`initAiConfig`）。
**边界:** 不硬编码任何 Key，Key 只在 Rust 侧拼 `Authorization: Bearer`；默认 `enabled=false`；未启用/未配置时所有出网命令返回 `[ai_disabled]` / `[ai_not_configured]`，前端显示引导卡而非静默失败。凭据与 NoteLume 一样是本机明文（无系统钥匙串），弹层内明确写出「以明文写入 config.toml」。

### Task 2. 对话 / 流式
**Files:** Modify `app/src-tauri/src/ai.rs`（`ai_chat_stream`：POST `/chat/completions`、`stream:true`，按行解析 `data:`、`[DONE]`、`delta.content`、`reasoning_content`；预检错误直接 reject，远端错误以 `kind:"error"` 事件返回；`ai_chat_cancel(req_id)` 用 `AtomicBool` 置位；`ai_models_list` 拉 `/models` 并过滤非对话模型；`ai_save_text` 上限 2MB；连接 10s / 总计 300s）；Modify `lib.rs`（注册）；Modify `app/frontend/src/ipc.ts`（`aiChatStream/aiChatCancel/aiModelsList/listenAiEvents/aiSaveText`）；Add `app/frontend/src/aipanel.ts`（AI 对话面板：未启用引导、发送前显示「将发送：N 行 → host」、增量渲染、`<details>` 推理、停止、复制、另存 `.md`、内存历史；Task 4 收成 inspector 内的单一区块）；Modify `styles.css`、`main.ts`。

### Task 3. 日志场景
**Files:** Add `app/frontend/src/aitasks.ts`（解释选中行 / 归纳错误模式 / 按查询条件总结；上限 200 行、40k 字符；system prompt 要求只依据给定行、引用 L 行号、区分事实与推测）；Modify `app/frontend/src/listview.ts`（点击 / Shift+点击行选择、`normalizeSelection`）；Modify `app/frontend/src/main.ts`（`lastQuery` 记录已应用查询；三套上下文构建；`runAiScenario`；命令面板三条命令；补 `AiPanelDeps.runScenario`）；Modify `app/frontend/src/aipanel.ts`（场景动作与 `isBusy`；Task 4 中三个按钮改为 composer 的模式选择）；Modify `styles.css`（`.ai-scenes`、`.list-sel`）。
**边界:** 解释只带选区 ±3 行；错误扫描复用 `search_run` 正则，收满 200 条唯一行即取消，并在提示词里写明「扫描在样例上限处停止，实际更多」；查询总结只取已应用查询的前 200 条命中并标注截断；无选区 / 无查询 / 文档未就绪 / AI 回复中 都先 toast 说明，不发起请求。

**验证:** `cargo test --workspace` 全绿（app lib 182 passed，含 ai 模块配置读写/校验、SSE 解析、以及 4 例本机真实 socket 流式：增量 + `[DONE]`、401→`ai_auth`、429→`ai_rate_limited`、停止后不再渲染第二个增量）；`cargo check --workspace` 通过；`npm test` 268 passed / 34 文件（`aipanel.test.ts` 5 例：默认关闭引导、出机提示、增量渲染、错误码展示、停止调用 `ai_chat_cancel`；`aitasks.test.ts` 10 例，含 200 行扫描截断标注）；`npm run build`（`tsc --noEmit` + vite）通过。
**未做 / 未验:** 没有可用 Key，**未接真实服务商**，联网路径只对本机 mock SSE 验证（TLS 与各家实际返回未覆盖）；未做 NoteLume 的选区悬浮改写条、Agent 工具调用、多会话存档、图片输入、Ollama 拉取模型；未在真实窗口做完整点击走查（本轮仅类型检查 + jsdom + Rust socket 测试），顶栏/面板的实际观感需要在有 Key 时手动确认；历史只在内存，关闭应用即丢；429 只提示，不自动重试/退避；没有多 provider 切换，切换靠手动改 base_url/model 与预设。
**分支:** `feat/ai-assist`，未合 main。

### Task 4. 单一面板形态（对齐 NoteLume inspector 中的 AI 区块）
**Files:** Modify `app/frontend/src/aipanel.ts`（去掉独立 dock / 三个场景按钮；改为 `section.ai-panel`：标题行「✦ AI + 状态徽标 + 新对话 + 设置 + 折叠箭头」、对话流、底部 compose 卡片（textarea + `select.ai-mode`（对话/解释选中行/归纳错误模式/总结查询结果）+ 模型名 + 停止 + 发送）；`history` 只存 user/assistant，system 每轮按场景注入，切场景不清空；`runScenario(ctx)` 把场景输入作为该轮 user 消息渲染；`reportBlocked` 在对话流内显示本地失败原因）；Modify `app/frontend/src/main.ts`（AI 挂到既有 inspector、`showAiPanel`/`toggleAiPanel` 复用 inspector 的折叠与宽度；上下文构建失败改用 `BlockedReason` 抛到面板内；命令面板保留「打开/聚焦 + 三个场景 + 设置」）；Modify `app/frontend/src/styles.css`（`.insp-body` 自然高度且最多 50%，AI 占剩余；`.ai-compose` 卡片、`.ai-head/.ai-fold/.ai-icon/.ai-bar`；复用既有 token，无新颜色）；Modify `app/frontend/src/aipanel.test.ts`（重写为 8 例：默认关闭、面板内提示、纯对话、切场景保留历史且 system/上下文顺序正确、模式选择、已启用时阻塞提示、停止、折叠）。
**与 NoteLume 一致:** AI 是 inspector 的底部区块，宽度/折叠跟随 inspector；只有一个会话流，三个日志动作是 composer 的模式；空状态与输入卡片层级同截图。
**有意不同:** 顶部多一个「未启用」徽标与面板内状态行（凭据/联网状态必须显式）；空状态保留「前往 AI 设置…」按钮；模式用原生 select 而非自绘菜单；场景输入完整展开为 user 气泡（NoteLume 的 ask 只发摘要）。
**验证:** `npm test` 271 passed / 34 文件（`aipanel.test.ts` 8 例全过）；`npm run build` 通过；真实窗口截图确认 inspector 底部面板完整（标题行/空状态/compose/发送圆钮，停止按钮空闲时隐藏）；修复 `.ai-stop[hidden]` 被 `display:grid` 覆盖的问题。
**未做:** 未打开真实服务的完整点击走查（无 Key）；未做 NoteLume 的 ask 菜单快捷键与流内「插入回文档」；历史仍只在内存。
**分支:** `feat/ai-assist`，未合 main。

## 2026-11-09 — 删除远端（feat/git-remote-remove）

**依据：** 用户要求把删除远端做成编辑弹层里的独立危险操作，不放在同步行上；确认文案必须说清“只移除本地配置，不删服务器仓库/分支”，并要求输入远端名二次确认。

### Task. 后端 `git_remote_remove`
**Files:** Modify `app/src-tauri/src/gitinfo.rs`（`git_remote_remove(root, name) -> Result<Vec<GitRemoteInfo>, String>`：空名 `[git_invalid_name]远端名不能为空`，不存在 `[git]远端不存在：{name}`，失败 `[git]移除远端失败：{e}`；成功后返回剩余远端。内部 `repo.remote_delete`，不发起任何网络请求，不触碰服务器端仓库/分支；补 `remote_remove_reports_remaining_and_rejects_unknown`）；Modify `app/src-tauri/src/commands.rs`（async + `spawn_blocking`）、`app/src-tauri/src/lib.rs`（注册）。
**Why/边界:** 与 `git remote remove` 语义一致——删除 `remote.<name>.*` 配置、`refs/remotes/<name>/*` 本地跟踪引用，以及指向它的 `branch.*.remote` / `branch.*.merge`（libgit2 `remote_delete` 的实际行为，真实窗口已验证）。只有一个远端时同样允许删除，删完即“未配置远端”。

### Task. 前端危险入口与二次确认
**Files:** Modify `app/frontend/src/ipc.ts`（`gitRemoteRemove`）；Modify `app/frontend/src/promptdialog.ts`（新增 `danger?: {label, run}`：独占一行、前面有分隔线、红色左对齐、默认不聚焦、不与“保存/确定”同排；`run` 返回 true 才关闭，false/null 保持打开，抛错沿用 `.prompt-form-err` 行内显示，处理中连同危险按钮一起禁用）；Modify `app/frontend/src/styles.css`（`.prompt-danger-row` / `.prompt-danger-btn`）；Modify `app/frontend/src/gitpanel.ts`（`editRemote` 底部“移除这个远端…”，`removeRemote` 嵌套二次确认：标题“移除远端 {name}？”，文案明确“只移除本地配置，不会删除远端服务器上的仓库或分支，也不会发起网络请求。本地跟踪分支（如 origin/main）会一并移除，下次获取时重建。”，并要求严格输入远端名，错名行内报错）。删除成功后 `load()` 让同步区回到“未配置远端 + 添加远端”；失败时嵌套弹层保持打开并显示错误，同步区不变。
**Why:** 一键删除风险太高；入口与保存分离，避免误触。删除只是本地配置操作，因此失败时不做任何乐观更新。

**验证:** `cargo test --workspace` 363 passed / 1 ignored / 0 failed（app crate 161，含新增 1 例）；`cargo check --workspace` 通过；`npm test` 250 passed（32 文件，promptdialog 7 + gitpanel 12）；`npm run build` 通过。真实窗口（CDP `:9222`）：编辑 origin → 危险按钮独立成行、焦点仍在地址输入 → 点击弹出二次确认（文案/placeholder `origin`）→ 空值与错名均行内拦截 → 输入 `origin` 后删除，两个弹层关闭、同步区变“未配置远端 / 添加远端”。仓库侧确认 `remote.origin.*`、`refs/remotes/origin/main` 已清除，随后按快照恢复 `remote.origin.url/fetch`、`branch.main.remote/merge` 与 `refs/remotes/origin/main`，刷新面板回到 `origin · feat/git-remote-remove`。
**未做:** 远端改名；不在删除前联网校验服务器端是否仍存在（按需求不发起网络请求）。

## 2026-11-09 — 新建分支 / 远端地址对话框（feat/git-dialogs）

**依据：** NoteLume `src/prompt-dialog.js`（约 420px、radius 10、`0 12 40` 阴影、遮罩、Enter/Esc、行内错误）与 `src/git-panel.js` 的新建分支 / 远端编辑入口。

### Task. 通用文本输入弹层
**Files:** Add `app/frontend/src/promptdialog.ts`（`promptDialog({title, message, fields, extra, confirmLabel, cancelLabel, onSubmit})`：多字段、可插 select/checkbox 等额外控件、Enter 提交、Esc 取消、逐字段行内校验、提交中锁表单、`onSubmit` 抛错时保持打开并显示错误、关闭后焦点还原）；Add `app/frontend/src/promptdialog.test.ts`（5 例）；Modify `app/frontend/src/styles.css`（`.prompt-overlay/.prompt-box/.prompt-field/.prompt-btn` 等，420px/radius 10/`0 12 40`/遮罩）。
**Why:** 之前只有 `ask` 确认框，没有文本输入，所以新建分支、远端编辑只能标“未实现”。`window.prompt` 在 Tauri webview 中不可靠，后续所有文本输入统一复用这个弹层。

### Task. 新建分支
**Files:** Modify `app/src-tauri/src/gitinfo.rs`（`git_branch_create(root, name, start_point, checkout)`：按 git ref 规则 + 重名校验；起点缺省 HEAD；`checkout` 冲突时删除刚建的分支并报 `[git_dirty]`，不动工作区；补 `branch_create_validates_names_and_applies_safe_checkout`）；Modify `app/src-tauri/src/commands.rs`、`app/src-tauri/src/lib.rs`（async + `spawn_blocking` 注册）；Modify `app/frontend/src/ipc.ts`（`gitBranchCreate`）；Modify `app/frontend/src/gitpanel.ts`（分支菜单底部“新建分支…”，名称行内校验、起点下拉 = HEAD + 最近 10 个提交、“创建后立即切换”默认勾选）。
**Why/边界:** 名称规则前后端同一套，重名与非法名在输入处拦下，不靠后端抛错兜底；`[git_dirty]` 时新分支被删除，HEAD 与本地改动保持原样；起点不可解析时报 `[git]找不到起点 …`。

### Task. 远端添加 / 编辑
**Files:** Modify `app/src-tauri/src/gitinfo.rs`（`git_remotes`、`git_remote_add`、`git_remote_set_url` + `validate_remote_name`/`validate_remote_url`，补 `remote_add_edit_and_validation`）；commands/lib/ipc 同风格注册；Modify `app/frontend/src/gitpanel.ts`（无远端时同步区出现“添加远端”，有远端时点击 `origin · branch` 打开“编辑远端 origin”）。
**边界:** 只写仓库配置，不联网；地址接受 https/http/ssh/git/file、scp 形 `user@host:path`、本地绝对路径，其余行内拒绝；远端名不允许空格/控制字符/`~^:?*[\@{}/`，不以 `-` 或 `.` 开头；重名两端都拒绝。

**验证:** `cargo test --workspace` 362 pass / 0 failed（其中 app crate 160，含新增 2 例）；`cargo check --workspace` 通过；`npm test` 246 pass（32 文件）；`npm run build` 通过。真实窗口（CDP `:9222`）：新建 `verify/dialogs-1` 时行内拦住 `bad name`（空格）与重名 `feat/git-dialogs`，成功后 toast、HEAD 切到新分支且未提交改动保留；把 origin 改成 `https://example.com/plug-test.git`（行内拦住 `ftp:/nope`，`git remote get-url` 确认写入），再改回 gitee 原地址。测试分支与远端地址均已恢复。

**未做:** 删除远端（prompt 只有确认/取消两个动作，删除需要独立的危险操作位；本轮不加假入口）；远端改名（`set-url` 只改地址）；分支起点自由输入任意 rev（下拉只提供 HEAD 与最近 10 个提交）。

## 2026-11-09 — Git 写操作 / 分支 / 远端 / 冲突补齐（feat/git-commands）

**依据：** NoteLume `src/git-panel.js`（变更行工具、graph 行的 checkout/revert、分支菜单、同步区的 fetch/pull/push 与 ahead/behind、冲突行、merge bar）与 `src-tauri/src/git_builtin.rs`（revert、merge、upstream、checkout safe/force 语义）。

### Task. Rust 侧新增 git2 写命令（17 个 IPC）
**Files:** Modify `app/src-tauri/src/gitinfo.rs`（`git_stage_path`（删除文件走 `index.remove_path`）、`git_unstage_path`（`reset_default` 到 HEAD，unborn 则移除条目）、`git_discard_path(root, rel, confirmed)`（未确认直接拒绝；untracked/staged-new 删文件并移索引，tracked 写回 HEAD blob）、`git_branches`、`git_checkout_branch(root, name, force)`（默认 safe，冲突时不覆盖并报 `[git_dirty]`；force 仅供 UI 二次确认后）、`git_checkout_commit(root, id, force)`（分离 HEAD 提示写进返回文案）、`git_revert_commit`（脏工作区/中间状态拒绝；冲突则 hard reset 回滚）、`git_remote_status`（ahead/behind、upstream、detached）、`git_fetch`/`git_pull`/`git_push(set_upstream)`（网络命令走 `spawn_blocking`）、`git_merge_state`/`git_merge_commit`/`git_merge_abort`、`git_conflicts`/`git_resolve_conflict(ours|theirs)`；并补 `stage_unstage_discard_roundtrip`、`branches_checkout_safe_and_force`、`checkout_commit_detached_and_revert`、`fetch_push_and_remote_status`（本地 bare 远端）、`conflicts_can_take_a_side_or_abort` 五个测试；Modify `app/src-tauri/src/commands.rs`（透传 17 个命令 + `git_err` 把 `[code]message` 拆成结构化 `IpcError`，既有 `git_*` 也改用同一映射）；Modify `app/src-tauri/src/lib.rs`（注册全部新命令）。
**Why:** 之前面板对 NoteLume 的写能力只能「说明缺失」。这些操作都能用内置 libgit2 完成；凭据只走系统 git 的 `credential.helper` 或 SSH agent，取不到时回调明确报错（`[auth]`），没有任何硬编码 token，也不会静默失败。丢弃文件改动在前后端各设一道闸：UI 必须 `ask` 确认，命令必须收到 `confirmed=true`。
**边界处理:** 路径拒绝绝对路径与 `..`；safe checkout 失败原样保留本地改动并给出 `[git_dirty]` 说明，force 路径只在用户二次确认后调用；分离 HEAD 下 pull/push 直接报 `[git_detached]`；无上游 push 报 `[no_upstream]`，UI 再询问是否首次推送并建立上游；快进/合并被本地改动阻止时报 `[git_dirty]`；合并冲突写入 `MERGE_HEAD` 并在 UI 切换成 merge bar，未解决冲突时 `git_merge_commit` 拒绝；revert 冲突整体回滚；换行差异不参与测试比较（Windows checkout 应用 EOL 过滤）。
**验证:** `cargo test`（158 pass / 0 fail，含新增 5 例）；`cargo check --workspace` 通过；`npm test` 237 pass（31 文件，gitpanel 由 4 例增至 6 例）；`npm run build`（`tsc --noEmit` + vite）通过。
**未实现（不做假按钮）:** 新建分支、添加/编辑远端、冲突文本的「编辑」跳转、`--force-with-lease` 推送。新建分支与远端编辑需要 NoteLume 那样的文本 prompt，LogLume 目前只有 `ask` 确认框，没有输入对话框；冲突「编辑」需要把文件交给编辑器打开，gitpanel 尚未拿到 open-file 钩子；force push 出于安全不提供。
**未验:** 真实 GitHub/Gitee 远端的 fetch/pull/push 认证路径（测试只覆盖本地裸仓库；`credential.helper` 分支未在真实网络触发）；真实窗口的冲突/合并 UI 尚未用 CDP 截图确认（由 jsdom 用例覆盖渲染与调用）。

## 2026-11-09 — 检查器 Git 小节按 NoteLume 重做（feat/git-inspector）

**依据：** NoteLume `src/git-panel.js` 的 `createGitPanel` / `renderHead` / `renderChanges` / `renderGraph` / `showDiff` / `showCommit`，以及 `src/style.css:4522-5080` 的 `.nl-git-*` 数值。NoteLume 的 Git 不是「几行属性」，而是一块 280px 宽、可折叠、带图历史与 diff 预览的面板：head（分支 + `N 项改动/工作树干净` + 刷新）／30px 提交框（textarea 自动增高 ≤160、Ctrl+Enter、accent 提交按钮）／「变更」折叠列表（24px 行、16px `M/N/D/R/?/C` 徽标、kind+path 的 diff 标题）／「图形」折叠历史（14px 泳道 SVG、HEAD 分支 pill、作者在右）／复用的 diff 盒（11px mono、`+`/`-`/`@@`/文件头着色、320px 上限）／提交详情复用同一 diff 盒（提交/摘要/作者/时间/变更文件）。空态分别是「未检测到 Git 仓库 + 初始化仓库」、`没有改动`、`尚无提交`、`无差异`；读取失败整块换成「读取 Git 状态失败：…」；刷新时机为打开面板、刷新按钮、init/commit 后。

### Task. 后端补齐只读命令 + 全量提交
**Files:** Modify `app/src-tauri/src/gitinfo.rs`（新增 `git_status`（含 untracked、不含 ignored、上限 1000）、`git_log`（parents/author/time）、`git_commit_files`、`git_diff_file`（`HEAD` 与工作区或指定提交对首父比较，untracked 合成 `/dev/null` patch）、`git_stage_all_and_commit`（`index.add_all(["*"])` + `write_tree` → `repo.commit`，无改动返回「没有可提交的更改」；保留 `git_probe`/`git_init`/`git_stage_and_commit` 原实现），并补 `status_log_diff_and_commit_all` 测试）；Modify `app/src-tauri/src/commands.rs`（`git_status`/`git_log`/`git_commit_files`/`git_diff_file`/`git_commit_all`）；Modify `app/src-tauri/src/lib.rs`（注册上述 5 个命令）。
**Why:** 旧面板只有 `git_probe` 的仓库根/分支/当前文件状态/最近提交，无法画变更列表、历史、diff；这些都能用内置 `git2` 只读完成，不引入 PATH 依赖或 shell。新面板的「提交」走 `git_commit_all`，语义是 `git add -A`（与 NoteLume 一致），旧 `git_commit`（只暂存当前文件）保留但不再由 UI 调用。

### Task. 前端 Git 面板按 NoteLume 形态重建
**Files:** Add `app/frontend/src/gitpanel.ts`（`mountGitPanel(box, path, hooks)`：head / 提交框（草稿按 repo root 保留、首次提交内联身份、Ctrl+Enter）／「变更」与「图形」折叠（localStorage 保留）／泳道 SVG（首父继承 lane、merge 开侧道）／HEAD 分支 pill／diff 与提交详情共用底部盒、竞态 token 防旧请求覆盖）；Add `app/frontend/src/gitpanel.test.ts`（4 个 jsdom 用例：非仓库 + 初始化、变更/历史/折叠/diff/提交详情、空仓库 + 草稿 + Ctrl+Enter 提交、读取失败占位）；Modify `app/frontend/src/ipc.ts`（`GitFileChange` / `GitCommit` / `GitCommitFile` 与 5 个包装）；Modify `app/frontend/src/main.ts`（删除旧 `fillGitSection` + `openCommitDialog` + `commitButton`，改为 `mountGitPanel`）；Modify `app/frontend/src/styles.css`（新增 `.git-head/.git-btn/.git-fold/.git-item/.git-badge-*/.git-graph/.git-diff/.git-commit-detail` 全套，`+`/`-` 行底色沿用 NoteLume 的 `rgba(56,161,105,.16)` / `rgba(229,62,62,.16)`；删除已无引用的 `.commit-msg`，保留仍被查找/替换框复用的 `.commit-box/.commit-field/.commit-actions`）；Modify `app/frontend/index.html`（sprite 补 `i-refresh`/`i-check`/`i-branch`）。
**Why:** 对齐项不止配色：区块顺序、折叠小标题（11px/600/大写/0.5px 字距/24px 行）、提交框 30px + 12–13px 字号、变更/历史行 24px、徽标 16px、泳道 14px、作者靠右 11px 截断、HEAD 分支 pill、diff 11px mono + 320px 上限与四类行色、提交详情键列 40px，以及全部空态/加载/错误文案与刷新时机。功能和数据全部来自真实 git2 命令，没有假造条目。
**验证:** `npm test` 235 pass（31 文件，含新增 4 例）；`npm run build`（`tsc --noEmit` + vite）通过；`cargo check --workspace` 通过；`cargo test -p lumelog-app gitinfo` 4 pass；CDP 连真实窗口（`:9222`，分支 `feat/git-inspector`）：head 显示分支 + `8 项改动`、提交框 placeholder `提交信息（N 项变更，Ctrl+Enter 提交）`、变更 8 行徽标 M/?、历史 30 行 394 段泳道线 + HEAD pill、点变更打开 `修改：app/frontend/index.html` 的 24 行 diff（`+`/`-`/`@@` 着色）、点提交打开 `提交 <short>` 详情与变更文件、折叠→`aria-expanded` + localStorage、刷新后草稿保留、清空后提交按钮禁用。
**未实现（需新 IPC / Rust，未做假 UI）:** 单文件 stage/unstage/discard；checkout/revert；分支列表与切换；remote fetch/pull/push/merge 与 ahead/behind；冲突的「用本地/用远端/编辑」操作；同步区引擎徽标。NoteLume 首次提交用两个文本 prompt 收 user.name/email，LogLume 没有文本 prompt 组件，改为「仅在仓库身份缺失时」在提交框下显示两个内联输入（提交后写入本仓库配置），属于已知形态偏差。
**未验:** 空仓库/非仓库/冲突的真实窗口截图未单独构造（空仓库与非仓库由 jsdom 用例覆盖，冲突只验了行染色的渲染，Rust 侧未造冲突仓库）；真实窗口验的是当前仓库有变更、有历史的状态。提交动作已用真实面板跑通：写入提交信息 → 提交按钮 → toast `已提交 32082ed`、工作树变 `工作树干净`、变更变 `没有改动`、历史首行换成本次提交，随后 `git status` 为空。

## 2026-11-09 — 工控入口收进标题栏下拉菜单（feat/ui-industrial-menu）

**依据：** 用户反馈 LogLume 不只面向工控用户，报文/测量/解析不应平铺在标题栏。NoteLume 没有下拉菜单，形态按其浮层规范推导（`--bg` 底色、1px `--border`、`--r-md`、`--shadow-2`、26px 条目 + `--hover`、分隔线、右对齐 hint 位）。

### Task. 通用动作留在标题栏，工控功能归入一个下拉
**Files:** Modify `app/frontend/src/main.ts`（新增 `MenuRow`/`toggleAppMenu`/`closeAppMenu`/`industrialRows`：单个浮层菜单，`role=menu/menuitem`，↑↓/Home/End/Enter/Esc 键盘可达，点外部或窗口 resize 关闭，Esc 回焦触发器；标题栏改为 打开 / 查询 / 查看 / 脚本 / 工控菜单，删除 CAN 与 MF4 的独立图标按钮；脚本保留直连按钮，理由是通用逐行变换、非工控专属且高频；菜单末项「全部命令…」带 `Ctrl+Shift+P` hint 并调用 `openPalette`）；Modify `app/frontend/src/styles.css`（`--z-menu:60` 与新规则 `.app-menu/.menu-item/.menu-hint/.menu-sep`、触发器 `aria-expanded` 高亮）；Modify `app/frontend/index.html`（sprite 新增 `i-menu`）。
**Why:** 标题栏只放跨场景能力（打开、查询、查看、脚本），工控三组（报文 / 测量 / 插件解析）收进一个图标菜单；菜单只是新增入口，`buildCommands()` 未改，命令面板原有全部命令仍在。菜单项内含子入口（BLF 打开、DBC 导入、CSV/JSONL 导出、重载插件），不再另起一行。
**验证:** `npm test` 231 pass（30 文件）；`npm run build`（`tsc --noEmit` + vite）通过；CDP 连真实窗口（`:9222`）：菜单在触发器下方 4px 展开（232×322）、条目/分隔线/hint 正常，↑↓ 移动、Esc 关闭并回焦触发器、点空白关闭，命令面板仍为 57 条且含「报文面板 / 解析当前文档为报文 / 导入 DBC / 测量数据」。
**未验:** BLF / DBC / 导出项点击依赖系统文件对话框，仅按原函数路径接入，未逐一实机点过；菜单在窗口高度极窄时的位置只做了视口内 clamp，未实测。

## 2026-11-09 — 完全对齐 NoteLume 真实样式（feat/ui-notelume，第 2 版）

**依据：** NoteLume 官方 master 归档。`git clone` 被 GitHub HTTP/2 传输中断两次（`RPC failed; curl 92` / `early EOF`），改用 `https://codeload.github.com/HackerSnail/NoteLume/zip/refs/heads/master` 下载（15,969,200 字节）解压到 `%TEMP%\NoteLume-fresh`；`src/style.css` SHA-256 `5D6189CE595E8D5305CDC25C697307334F153E7B218BDEE7621A2C99DF04FF38`，与此前阅读的副本逐字节一致，差异表数值均取自该文件行号与 `src/source-editor.js:36-59`。第一版是「参考后自创」，被否；本版逐项照搬真实值。

### Task. token 变量级替换 + 外壳/控件全量对齐
**Files:** Modify `app/frontend/src/styles.css`（1) 三主题改用 NoteLume 原名与精确 hex——`--bg-primary/--bg-secondary/--text-primary/--text-secondary/--border-color/--accent-color/--code-bg/--pre-bg/--quote-bar/--hover`，light `#24292e/#8a9099/#e4e6e9/#2f6feb`、dark `#1e2127/#171a1f/#d8dee6/#7b828d/#2b3038/#5b8cff`、vampire（Dracula）`#282a36/#21222c/#f8f8f2/#6272a4/#44475a/#bd93f9`，补 `--highlight-*` 7 色与 vampire `::selection`；旧语义名 `--bg/--bg-panel/--fg/--muted/--border/--accent/--selection/--shadow-1..3/--overlay` 全部改为指向新源变量的别名，组件规则零改名的前提下整体换色。2) 控件基线去掉 `:focus-visible` 3px 光环与 hover `scale(.97)`——NoteLume focus 只改边框色、按钮 hover 只换底色；按钮 26px、padding 0 8、radius 6。3) 外壳按实测量：`.appbar` 内容驱动高 42px（padding 8 12 + 26 控件）、13px、`--bg-panel`，`.icon-only` 26×26 纯图标，窗口按钮 34×28（图标 13px，close hover `#e81123`），`.app-name` 12px/600 去品牌圆点；标签条 30px、标签 12px/padding 4 6 4 10/radius 6 6 0 0/上限 220；侧栏与检查器各 280px、padding 10、无左右边框；`.panel-title` 12px/600/uppercase/字距 .5px/muted；侧栏行 24px/radius 4/active 透明 + 左 3px 主题色条；检查器 frontmatter 行 flex/gap 8/12px、key 用 accent 等宽 + `:`、标签 `--hover` 底 accent 字 radius 4、输入 20px 透明底仅 focus 描边；编辑器 14px/line-height 1.7（`fontTheme` 的 FONT_BASE=14 本已一致，只改 CSS 口径）、`.cm-content` padding 8px 0、gutter 透明 + 右 1px 边线、active line 透明、active gutter 与 selection 用 `--hover`；`.listview` 等宽 20px 行高；MF4/CAN 表格回全网格 1px（`padding 4px 8px`、表头底 2px 600、去斑马纹）；查询面板改两行流式（`gap 6 12`、操作区 nowrap、`.query-cond` 四列 `84 84 1fr 26`）；palette 浮层 `--bg` + radius 10 + shadow-3、输入用 `--hover` 底；状态栏 30px/12px + 20px 幽灵 select；toast `--bg` + radius 6 + shadow-2；三向合并弹窗 420px/padding 16 18/gap 12/flex-column/按钮 12px padding 5 14；`.jump-panel` 改成 NoteLume 查找栏（`--bg-panel` + 1px + radius 8 + `0 4 16` 阴影 + padding 8）；`.line-hl` 改 `rgba(255,205,95,.45)`；文字过渡时长统一 100/120/150ms 且一律 ease/ease-out）；Modify `app/frontend/src/main.ts`（工具栏主区与工具区全部改 icon-only（`mkBtn("", 中文提示, fn, "i-xxx")`），删除 `appbarSep()` 分组竖线；检查器 Git 区块填充前清掉占位 class `insp-empty`，避免 24px/12px 内距污染整块）。
**Why:** 旧版「参考后自创」的偏差集中在四类：① 色彩是近似值而非变量级同源（light 文字/边框/主题色全偏冷偏暗）；② 控件保留自作主张的焦点光环与 hover 缩放，NoteLume 两者都没有；③ 标题栏文字按钮 + 分组竖线 + 品牌圆点是 LogLume 自创形态；④ 编辑器 12.5px/正文 12px 内距与 NoteLume 14px/1.7 + 8px 不同。改为直接复用 NoteLume 的变量名与组件结构，主题切换只需替换 12 个源变量，后续不再各走一套。
**验证:** `npm test` 231 pass（30 文件）；`npm run build`（`tsc --noEmit` + vite）通过；`cargo check --workspace` 通过；CDP 连真实窗口（`:9222`）vampire 与 light 两轮截图：工具栏 icon-only 无竖线、窗口按钮 34×28、图标按钮 26×26、状态栏 30px、标签连体、检查器 key 为 accent 等宽、查询面板两行不竖排；编辑器 14px、`.cm-content` 8px 0、gutter 右 1px 边线均实测吻合。
**未验 / 无法照搬:** ① `.listview` 行高被 `listview.test.ts:28` 的 `ROW_HEIGHT=20` 锁定，只能用 20px 定高行，NoteLume 源码模式 1.7 倍行高无法套到虚拟列表（编辑器已对齐 1.7）；② 日志编辑器不启用行换行（长行横向滚动是产品语义），NoteLume 的软换行视觉不适用；③ 状态栏/表格里的 `select` 保持系统原生绘制（NoteLume 自身 select 同为原生外观，仅给 `--hover` 底 + 1px 边）；④ CAN 表格 / MF4 表格 / PDF 视口在 NoteLume 无对应形态，按同一套规则推导：1px `--border` 网格、`padding 4px 8px`、表头 sticky + 2px 底 + 600、hover 用 `--hover`、视口底色 `--bg` 且只用 1px 边线不加卡片阴影，推导依据为 NoteLume 表格规则与其「浮层才用阴影」的原则；⑤ 查询面板在 530px 中心区曾把中文按钮挤成竖排，已用 `flex-wrap` + `white-space:nowrap` 修好，属于 LogLume 独有布局的推导而非照搬。

## 2026-11-09 — 界面重做：参考 NoteLume 的桌面外壳（feat/ui-notelume）

**依据：** `docs/plans/2026-11-09-ui-notelume-redesign.md`（读 NoteLume `src/style.css` / `index.html` 后按区域列出的施工图）。纯前端样式与 DOM 钩子，Rust 零改动。

### Task. 三主题 token + 控件基线 + 标题栏/侧栏/标签条/检查器/内容区/查询面板/状态栏/弹层
**Files:** Modify `app/frontend/src/styles.css`（三主题源变量重写：三层色阶 `bg/bg-panel/bg-elevated`、`accent-soft`/`selection`/`shadow-1..3`/`overlay`、圆角与 4px 间距/字号/时长/z-index token，旧变量名保留为别名；`:where()` 零特异性控件基线覆盖 button/input/select/textarea + `:focus-visible` + `::selection`；`.appbar` 40px + 三组按钮 + 分组竖线 + 品牌圆点，窗口按钮 46×32 无圆角；侧栏 280 / 检查器 288、去掉左右边框改底色分区、30px 行 + 选中 3px 竖条 + `side-foot`；标签条 34px、active 页签与编辑区连体、新增 `.tab-x`；检查器 84px key 列、去掉逐行下划线、标签胶囊；编辑器/虚拟列表 12.5px/20px、gutter 透明、正文 12px 左内距；CAN/MF4 表格去竖分隔线 + 斑马纹 + 2px 表头；查询面板 28px 控件 + 条件网格；状态栏 28px + 幽灵下拉 + 20px 跟随胶囊；palette/模态/toast/恢复条统一 `bg-elevated + shadow-3 + r-lg`，90–160ms 过渡）；Modify `app/frontend/index.html`（内联 SVG sprite，14 个 `symbol`，`currentColor` 描边）；Modify `app/frontend/src/main.ts`（`icon()`/`appbarSep()`，`mkBtn` 支持 icon-only；工具条分三组：打开/查询/报文/测量/查看｜脚本/解析｜侧栏/信息/主题；窗口按钮换 sprite；侧栏标题计数 + `side-foot` 包裹「崩溃恢复 / 快捷键设置」；`side-name`；查询面板 opts/actions 分组）；Modify `app/frontend/src/tabs.ts`（16×16 `.tab-x`，复用 `requestClose` 并 `stopPropagation`）。
**Why:** NoteLume 的精致来自统一的最小替换单元（1 套 token / 1 套图标 / 4 档圆角 / 3 档阴影 / 1 种 hover），不是单个炫技样式。LogLume 旧外壳的硬伤：原生控件无基线（系统边框与字体混进自定义面板）、工具条 10 个等权文字按钮、标题栏与工具条无视觉关系、边框泛滥、浅色底色差仅 1.6%、全站只有 1 条 transition。控件基线用 `:where()` 保持零特异性，避免压过 35KB 既有组件规则。
**验证:** `npm test` 231 pass（30 文件）；`npm run build`（`tsc --noEmit` + vite）通过；`cargo check --workspace` 通过（纯前端改动未被牵连）；浏览器（vite :1420）浅色与暗色两轮截图确认标题栏三组、侧栏层级、状态栏、toast 正常；`listview.ts` 的 `ROW_HEIGHT=20` 与 `.can-hrow` 20px 未动。
**未验:** 查询面板/CAN/MF4 表格在真实报文下的观感需人工过（截图只覆盖了文本文档）；浅色主题实机只看过 vite 页面。

### 收口. 标题栏窗口按钮高度（实机验证后）
**Files:** Modify `app/frontend/src/styles.css`（`.appbar button` 的 28px 高度按特异性压过 `.win-btn` 声明的 32px，新增 `.appbar .win-btn { height: 32px }`）。
**Why:** CDP 实测窗口按钮只有 46×28，比设计少 4px 可点高度；声明值被覆盖却不报错，只能靠量 rect 发现。
**验证:** CDP 连真实 Tauri 窗口（`:9222`）打开 `sample_gbk.log`：`.win-btn` 46×32、`.tab-x` 16×16、编辑器 `12.5px/20px`、检查器 13 行、状态栏在 y=692；`npm test` 231 pass；`npm run build` 通过；`cargo check --workspace` 通过。

## 2026-10-31 — Plan 46 替换预览（feat/replace-preview）

**依据：** `docs/specs/2026-10-31-replace-preview-design.md`（同类盘点第二梯队之四）。纯前端，Rust 零改动。

### Task. `replacetools.ts` 纯函数 + 预览/替换面板
**Files:** Create `app/frontend/src/replacetools.ts`、`replacetools.test.ts`（11）；Modify `app/frontend/src/main.ts`（palette「查找并替换（预览）…」→ `openReplacePreview`：查找/替换串（字面/正则 + 大小写）、范围取当前选区或整篇（打开时定格）、预览列表（行号 + 200 字符行摘要，渲染上限 1000、计数全量）、「全部替换」单次 dispatch 替换整个范围（一步撤销）后 toast 计数并关面板）。
**Why:** 行号计数不能用"匹配内数换行"——跨行间隔里的换行会漏（首版 `[1,1]` 应为 `[1,2]`），改为按扫描游标推进；literal 模式替换用函数形式（`() => repl`）让 `$` 失义，regex 模式保留 `$1` 语义；零长匹配 `lastIndex++` 跳过防死循环。
**验证:** `npx vitest run src/replacetools.test.ts` 11 pass（literal 元字符转义、大小写两态、行号/摘要、零长守卫、literal `$` 不具义、regex `$1` 组引用、长行截断、坏 pattern 传播、escapeRegex 全集）；`npx tsc --noEmit` 净（首版返回对象漏 `ok` 字段已修）；`npm test` 231 pass（30 文件，基线 220）+ `npm run build` 通过。
**未验:** 预览→替换→撤销一步还原的实机链路需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 45 CSV/分隔日志列表视图（feat/csv-view）

**依据：** `docs/specs/2026-10-31-csv-view-design.md`（同类盘点第二梯队之二，复用解析 dock 基建）。core 新模块 + 命令 + dock 扩展。

### Task. `csv.rs` 切分 + `csv_run` 命令 + 解析 dock 内置模式
**Files:** Create `crates/lumelog-core/src/csv.rs`（`split_line(line, delim)`：RFC 4180 子集——双引号段内分隔符失效、`""` 字面引号、尾 `\r` 去除；首版闭合引号分支用 `chars.next()` 吞掉了后面的分隔符，改 peek 修复）；Modify `app/src-tauri/src/dto.rs`（`CsvBatchJson{rows, columns?}`）、`commands.rs`（`csv_run`：DocLines 流式、首行作表头时首批带列名、列上限 64 超出并入末列、行上限 50 万、空行 skipped、取消共用注册表——首版把借用的 `state` 传进 spawn_blocking 报 E0521，改 `app.state::<AppDocs>()`）、`lib.rs` 注册；Modify `app/frontend/src/ipc.ts`（`csvRun` + `CsvBatch`）、`main.ts`（dock 加分隔符/表头控件行；插件下拉首项「内置：分隔符表格」；`applyParserColumns` 内置分支显隐控件；`onCsvRunClick` 流式推 store、列标签来自表头批或随行宽增长、50 万行上限提示；palette「分隔符表格（CSV/TSV）…」直达）。
**Why:** 行形状复用 `ParserRowJson{line, cells}`——ParserPanel/RowStore/行号回跳/取消注册表全零改动，内置视图与解析插件共用同一条表格链路；切分进 core 是为了 RFC 4180 规则可脱离 Tauri 单测。
**验证:** `cargo test -p lumelog-core csv::` 4 pass（普通/空字段、引号段与 `""` 转义、CRLF 尾、Tab/竖线）；`cargo test --workspace` 全绿 + clippy 净；`npx tsc --noEmit` 净；`npm test` 220 pass + `npm run build` 通过。
**未验:** CSV/TSV 日志进表格、点行回跳的实机链路需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 44 Find in Files：目录级多文件搜索（feat/find-in-files）

**依据：** `docs/specs/2026-10-31-find-in-files-design.md`（同类盘点第二梯队之首）。core 新模块 + 命令 + 前端面板。

### Task. `fif.rs` 扫描引擎 + `fif_run/fif_cancel` 命令 + 结果面板
**Files:** Create `crates/lumelog-core/src/fif.rs`（`FifMatcher::build`（literal 大小写两态 / regex 编译错误透传）+ `scan_dir`：栈式递归、跳过点目录/.git/target/node_modules/符号链接/64MiB 大文件、每文件头 64KB `encoding::detect` + `decode_all` 整体解码逐行匹配、命中行截断 500 字符、批满 200 回调、命中即时收敛 `truncated`、`cancelled` 每文件检查；命中路径相对 root 且 `\`→`/`）；Modify `app/src-tauri/src/dto.rs`（`FifHitJson/FifBatch/FifStatsJson`）、`commands.rs`（`fif_run` spawn_blocking + begin/end_search 取消注册表照 filter_run 模式，root 非目录 `invalid_argument`；`fif_cancel`）、`lib.rs` 注册；Modify `app/frontend/src/ipc.ts`（`fifRun/fifCancel` + 类型）、`main.ts`（`openFindInFiles` 自持面板：目录（预填活动文档目录）+ 浏览 + 查找串 + 字面/正则 + 大小写 + 查找/停止 + 状态行 + 结果列表（渲染上限 1000 条），命中点击 `openPath` 后 `revealSourceLine`（新标签即活动页，编辑器/只读列表各有 reveal）；palette 加「在文件中查找…」）；Modify `app/frontend/src/styles.css`（`.fif-*`）。
**Why:** 编码检测/解码放 core——GBK/GB18030 台架日志的命中与打开文档一致是 LumeLog 对 N++ 的差异化；扫描复用 `regex` 与 `encoding_rs`（core 既有依赖），app 不新增依赖。
**验证:** `cargo test -p lumelog-core fif::` 3 pass（literal 大小写两态 + GBK 文件命中（样本经 encoding_rs 编码生成——13 字节小样本 chardetng 不置可否，改用 ~80 字节）、regex 截断即时收敛（首版按文件收敛致 300>10 已修）、大文件/点目录/target 跳过、cancelled 清零）；`cargo test --workspace` 全绿 + clippy 净（`&vec!` 改数组引用）；`npx tsc --noEmit` 净；`npm test` 220 pass + `npm run build` 通过。
**未验:** 目录搜索→点命中→跨模式定位的实机链路需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 43 文件关联 + 单实例（feat/file-assoc）

**依据：** `docs/specs/2026-10-31-file-assoc-design.md`（同类盘点第一梯队之四）。

### Task. `launch.rs` + single-instance 插件 + bundle 关联配置
**Files:** Create `app/src-tauri/src/launch.rs`（`from_argv` 过滤程序名与 `-` 开头参数；`collect()` 进程启动存 OnceLock；`launch_args` 命令）；Modify `app/src-tauri/Cargo.toml`（`tauri-plugin-single-instance = "2"`）、`lib.rs`（插件须第一个注册：回调 `emit("second-instance-open", paths)` + 主窗口 `set_focus`——首版漏 `use tauri::Manager` 编译错已修；argv 组装 clippy 改 `to_vec()`；`launch::collect()` 先于 Builder）；Modify `app/src-tauri/tauri.conf.json`（`bundle.fileAssociations` 注册 `.log`，Editor 角色——首版中文 description 令 WiX light.exe 报 LGHT0311 代码页 1252 错误，description 改 ASCII）；Modify `app/frontend/src/ipc.ts`（`launchArgs()`）、`main.ts`（启动 `openLaunchArgs()` 逐个非 quiet 打开命令行文件；监听 `second-instance-open` 逐个打开）。
**Why:** 双击文件与二次启动都归 argv 一条通路：首实例走 `launch_args`，二次实例走插件事件，前端只有一个 `openPath` 消费口；.blf/.asc 打开语义是 CAN 面板而非文本，不进关联。
**验证:** `cargo test -p lumelog-app launch::` 1 pass（argv 过滤）；`cargo test --workspace` 全绿 + clippy 净；`npx tsc --noEmit` 净 + `npm test` 220 pass；**`tauri build` 双 bundle 产出**（NSIS 5.68 MiB + MSI 8.99 MiB，fileAssociations 配置合法且 WiX/NSIS 注册不报错）。
**未验:** 双击 .log 打开、二次启动唤起窗口并加载新文件需 Windows 实机装 NSIS 包人工过。

## 2026-10-31 — Plan 42 JSON/XML/SQL 格式化（feat/formatters）

**依据：** `docs/specs/2026-10-31-formatters-design.md`（同类盘点第一梯队之三）。纯前端，Rust 零改动。

### Task. `formatters.ts` 纯函数 + palette 四条命令
**Files:** Create `app/frontend/src/formatters.ts`、`formatters.test.ts`（8，jsdom——XML 需 DOMParser）；Modify `app/frontend/src/main.ts`（`applyFormatter(kind)`：选区（空 = 整篇）取文 → 纯函数变换 → 单次 dispatch 替换，校验失败 toast 不改文本；palette 加「JSON：格式化/压缩、XML：格式化、SQL：排版」四条）。
**Why:** JSON 直接 parse/stringify（错误消息自带位置；大整数 >2^53 roundtrip 失真为已知限制）；XML 用 DOMParser 而非手写解析器——转义/CDATA/PI 全部白得，代价是 doctype 内部子集不保真；SQL 只做词法级排版（字符串/注释内不动、关键字大写、主子句与逗号列表换行、括号深度缩进），不做方言级解析。
**验证:** `npx vitest run src/formatters.test.ts` 8 pass（JSON 格式化/压缩/坏输入；XML 属性重转义/注释/自闭合/内联文本 trim/坏输入拒绝；SQL 关键字大写但字符串注释原样、子句换行、括号深度缩进、JOIN 三词前缀、双引号转义）——首版三处错误：代码段只按空白切词把 "a," 粘成一词（标点独立成词后修复）、括号分支 depth++ 与 push 顺序、内联文本漏 trim；`npx tsc --noEmit` 净；`npm test` 220 pass（29 文件，基线 212）+ `npm run build` 通过。
**未验:** 对真实日志 JSON 选区操作的手感需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 41 宏绑定快捷键（feat/macro-keys）

**依据：** `docs/specs/2026-10-31-macro-keys-design.md`（同类盘点第一梯队之二）。纯前端，Rust 零改动。

### Task. `macrokeys.ts` + 快捷键弹窗宏分区 + 键盘分发
**Files:** Create `app/frontend/src/macrokeys.ts`、`macrokeys.test.ts`（4）；Modify `app/frontend/src/keymap-ui.ts`（`KeymapModalOpts` 加 `macros/onMacroSet`；动作行后渲染「宏」分区（录制/清除，无默认键）；`recording` 放宽为 string（宏行 `macro:<名>` 前缀），录制查重跨动作/宏两张表——首版 `actionOwner` 查找漏排除自身已修，`apply(self)` 需 `as ActionId` 收窄）；Modify `app/frontend/src/main.ts`（`macroBindings` 存 `localStorage["lumelog.keymap.macros.v1"]`（宏名 → 规范化 accel，复用 keymap 的 normalize/validate/F3·Ctrl+F 保留规则）；`registerShortcuts` 在动作查空后 `macroForAccel` 命中即 `playMacro(1, ops)`；已保存宏以 `宏：<名>` 进命令面板、hint 显示绑定键；删宏连带删绑定；`openKeymapSettings` 传宏表与持久化回调）。
**Why:** 绑定不进 config.toml `[keymap]`——Rust 侧按 13 个动作 id 校验会丢弃动态宏名（unknown），且宏本体在 localStorage，绑定随宏走；查重必须跨动作/宏两张表，否则同一键两处抢。
**验证:** `npx vitest run src/macrokeys.test.ts` 4 pass（坏 accel/保留键/重名 accel 首到先得/空名丢弃/往返；conflictMacro 排除自身；macroForAccel 映射）；`npx tsc --noEmit` 净；`npm test` 212 pass（28 文件，基线 207）+ `npm run build` 通过。
**未验:** 录制绑定→按键触发宏需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 40 工作区会话恢复（feat/session-restore）

**依据：** `docs/specs/2026-10-31-session-restore-design.md`（同类盘点第一梯队之首；后端 `doc_list` 是运行态查询，跨重启归前端存储）。纯前端，Rust 零改动。

### Task. `session.ts` 纯函数 + 开/关/激活三处快照 + 启动恢复
**Files:** Create `app/frontend/src/session.ts`、`session.test.ts`（4）；Modify `app/frontend/src/main.ts`（`saveSession()`：`tabs.list()` 开序 + `tabs.active()` 快照整表落 `localStorage["lumelog.session.v1"]`（normalize 去重保序/过滤空串/上限 50/active 不在集合置 null），挂在打开成功、handleClose 尾部、tabs onActivate 三处——每次开/关/切都写，崩溃也不丢；`restoreSession()` 启动序列末尾逐个 `openPath(path, {quiet: true})`，缺失/损坏文件静默跳过，完成后 toast「已恢复 N 个文档（M 个已缺失）」并激活记录页；`openPath` 加 `opts.quiet`）。
**Why:** LumeLog 无 untitled 缓冲，路径即会话；未保存改动由崩溃恢复影子另行负责，两者互不越界。恢复用 quiet 跳过错误弹窗——启动时连弹 N 个"文件不存在"不可接受。
**验证:** `npx vitest run src/session.test.ts` 4 pass（去重保序/上限/active 校验、坏数据、往返）；`npx tsc --noEmit` 净；`npm test` 207 pass（27 文件，基线 201）+ `npm run build` 通过。
**未验:** 开几个文档→重启→标签恢复且激活页正确需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 39 IME 误提交守卫（跨平台适配，fix/ime-guard）

**依据：** test-checklist §4 最后一项 deferred（WKWebView/Safari 需叠 `keyCode!==229`）。纯前端，Rust 零改动。

### Task. `isIMEEvent` helper + 全部 Enter 提交点/快捷键录制器接管
**Files:** Modify `app/frontend/src/shell.ts`（`isIMEEvent`：`isComposing === true || keyCode === 229`——Safari/WKWebView 在 `compositionend` 之后才发提交用 Enter，`isComposing` 已是 false，229 是唯一可靠信号；结构化参数保持 headless 可测）；Modify `app/frontend/src/main.ts`（5 处 Enter 路径换守卫：标签输入、PDF 搜索、跳转行、转到行 Ctrl+G、palette 回车）；Modify `app/frontend/src/keymap-ui.ts`（快捷键录制 capture 阶段整段跳过 IME 事件——中文输入法开着录制会把 229/Process 录成快捷键或误关弹窗）；Modify `app/frontend/src/shell.test.ts`（+1 describe：两信号分别命中、普通键放行）。
**Why:** 逐点自查时发现守卫不一致：5 处 Enter 只有 `isComposing`（Safari 上不够），PDF 搜索完全没守卫，快捷键录制器最险（capture 阶段无差别吞事件）。统一走一个 helper 而不是各处复制条件，后续新输入框只引一个名字。
**验证:** `npx vitest run src/shell.test.ts` 7 pass；`npx tsc --noEmit` 净；`npm test` 203 pass（26 文件，基线 201）+ `npm run build` 通过。
**未验:** 真机 WKWebView/Safari 的中文输入法合成链路需 macOS 打包后实测（test-checklist §4 注明）。

## 2026-10-31 — Plan 38 书签跨会话持久化（feat/bookmarks-session）

**依据：** `docs/specs/2026-10-31-bookmarks-session-design.md`（Plan 28 spec §3 遗留项）。纯前端，Rust 零改动。

### Task. `bookmarks-store.ts` 纯函数 + handle 行号接口 + mountDoc 接线
**Files:** Create `app/frontend/src/bookmarks-store.ts`、`bookmarks-store.test.ts`（4）；Modify `app/frontend/src/editor.ts`（handle 加 `bookmarkLines()`（锚点 → 1-based 行号升序）与 `loadBookmarkLines(lines)`（越界丢弃、行号 → 行首锚点经既有 `setBookmarks` effect 批量装载）；`OpenEditableOpts.onBookmarksChanged(lines)` 在 toggle/clear 后回调，跳转不回调）；Modify `app/frontend/src/main.ts`（`localStorage["lumelog.bookmarks.v1"]` 读写；mountDoc 打开后 `loadBookmarkLines(已存行号)`，变更时整表替换该路径条目、空表删键）。
**Why:** 跨会话存**行号**而非字符偏移——磁盘上一次编辑就让偏移失效，行号才是稳定标识（N++ 同款语义）；文件变短后越界行号装载时丢弃。整表替换而非增量 diff，回调只带当前集合，逻辑最短；每次变化即落盘，崩溃也不丢。
**验证:** `npx vitest run src/bookmarks-store.test.ts src/editor.test.ts` 17 pass（parse 坏 JSON/去重排序/非正数与浮点丢弃/上限 200/往返；loadBookmarkLines 越界钳制 + 锚点就位 + bookmarkLines 回读；toggle/clear 触发 onBookmarksChanged 行号正确）；`npx tsc --noEmit` 净；`npm test` 201 pass（26 文件，基线 196）+ `npm run build` 通过。
**未验:** 打书签→关文档→重开仍在的跨会话链路需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 37 后台流式索引：threaded doc_open + 8 MiB tick（feat/bg-index）

**依据：** `docs/specs/2026-10-31-background-index-design.md`（M1 遗留欠账，test-checklist §4）。core/shell/前端三层改动。

### Task. `open_deferred` + `index_step` + 后台线程 + 占位推进
**Files:** Modify `crates/lumelog-core/src/doc/line_index.rs`（`extend_u16`：偶对齐增量扫描 + 1 字节跨块 carry，奇数块边界不丢码元；`set_file_size`、`empty()`）；Modify `crates/lumelog-core/src/doc/file.rs`（`open` 重构为 `open_deferred` + step 循环，CLI/reload 语义不变；`index_step(chunk)` 按块推进 `indexed_bytes/index_done`，UTF-16 走 extend_u16；`try_append` 半截索引直接 NoChange；新 `IndexStep` 与 `indexed_bytes()/index_done()`）；Modify `app/src-tauri/src/commands.rs`、`dto.rs`（`doc_open` readonly 分支 `open_deferred` 后 spawn `doc-index-N` 线程逐 8MiB 块索引，每步短暂持锁 + Channel 发 tick（含 `indexed_lines` 新字段），关闭后的文档把余量索完（zombie 有界、tick 被前端忽略）；edit 模式原地循环索完（≤0.12s）语义同 v1；`total_lines: null` + `line_count_estimate = size/32`；reload tick 补字段）；Modify `app/frontend/src/ipc.ts`（`IndexProgress.indexedLines`）；Modify `app/frontend/src/main.ts`（`onIndexProgress` 重写：非 done tick 推进 `indexed` 占位分界并 120ms 节流刷新活动列表，done tick 校正 `ds.totalLines` + 状态栏 + 检查器；mountList 对延迟打开 indexed 初值 0）。
**Why:** 打开 1GB 只读日志原本要等全程建索引（P3 654ms）才首屏；占位行/refresh/Channel 前端在 Task 11 就位，只差 shell 线程化。UTF-16 增量扫描必须处理块边界劈开码元——1 字节 carry 让奇数块与全量 build_aligned 逐字节一致（测试钉死）。后台线程不设取消标记：关闭后的文档把剩余索完（有界），tick 被前端忽略，省一套生命周期 plumbing。
**验证:** `cargo test -p lumelog-core -- deferred extend_u16` 6 pass（extend_u16 奇数块流式 == build_aligned 全量、carry 跨块、deferred+step 与同步 open 行数/chunk_at 抽样一致、部分索引越界行 LineOutOfRange、半截索引 try_append NoChange、UTF-16 奇尾字节、空文件即 done）；`cargo test --workspace` 全绿 + `clippy -D warnings` 净；`npx tsc --noEmit` 净；`npm test` 196 pass + `npm run build` 通过。
**未验:** 1GB 日志打开即首屏、占位行随滚动推进的手感需 `npm run tauri dev` 人工过；部分索引下 filter_run 只覆盖已索引行（用户通常在索引完成后操作，未加阻断）。

## 2026-10-31 — Plan 36 发布物验证：Windows 打包 + P6 体积实测（chore/bundle-verify）

**依据：** `docs/test-checklist.md` §3 剩余可本地验证项。零代码改动（只修 CI 工作流一处调用）。

### Task. 本地 tauri build + P6 实测 + release.yml 修正
**Files:** Modify `.github/workflows/release.yml`；Modify `docs/test-checklist.md`（§1 P6 填数、§3 勾两项）。
**Why:** 打包验证时发现两处坑：① bundles 目录里躺着的其实是 10/24 M1 的老产物（时间戳核对才暴露，`npm run tauri build` 从 frontend 跑实际 panic 但 PowerShell 管道把退出码吞了——tauri-cli 的配置探测只看 cwd 与子目录，`src-tauri` 是 frontend 的兄弟目录不可见）；② release.yml 同款写法在 CI 也会踩。修法：从仓库根调 `app/frontend/node_modules/.bin/tauri`（配置向下可探测，beforeBuildCommand 仍解析到 frontend 的 package.json）。
**验证:** `tauri build`（仓库根）产出 NSIS `LumeLog_0.1.0_x64-setup.exe` **5.66 MiB**、MSI **8.95 MiB**（16:17 新鲜产物；裸 exe 21,252,608 B，含 wasmi+git2），P6 门槛 ≤15MB 达标约 2.6 倍余量，数字已填 test-checklist §1；前端 vite build 的 >500KB chunk 告警为既有现象（pdfjs chunk）。CI 三平台矩阵与 Gitee 发布上传须在 Actions 实跑，仍留 §3 未勾。
**未验:** macOS/Linux bundle、Actions 实跑、Gitee 发布（须 GITEE_TOKEN 与人工授权）。

## 2026-10-31 — Plan 35 Git 内置化（git2）+ 暂存并提交（feat/git-commit）

**依据：** `docs/specs/2026-10-31-git-commit-design.md`（用户点名：做 add/commit 且要内置 git）。`gitinfo.rs` 重写，命令层/前端扩展。

### Task. `gitinfo.rs` 换 git2 + `git_commit` 命令 + 提交对话框
**Files:** Modify `app/src-tauri/Cargo.toml`（`git2 = "0.20"`，libgit2 编译期内置）；Rewrite `app/src-tauri/src/gitinfo.rs`（探测走 `Repository::discover`；分支：head() shorthand，空仓库经 HEAD 符号目标抠 `refs/heads/<名>`，分离 HEAD 特判；文件状态 `status_file` 标志位 → 纯函数 `status_label`（暂存列优先，叠加未暂存改动时缀「另有…」）；最近提交 revwalk 逐提交比对该路径在父树中的 oid；`identity` 带出仓库/全局配置的 user.name/email；`git_stage_and_commit`：index add 当前文件 → write_tree → HEAD 为父（空仓库无父）`commit(Some("HEAD"),…)`，身份解析 纯函数 `resolve_identity`（显式参数 → 配置 → 报「缺少提交者身份」；姓名邮箱只填一半整体回退配置）；CLI 版 porcelain 解码与 run_git 全部删除）；Modify `app/src-tauri/src/commands.rs`（`git_commit` 命令，git_init 返回值适配）、`lib.rs` 注册；Modify `app/frontend/src/ipc.ts`（`identity` 字段 + `gitCommit` 封装）；Modify `app/frontend/src/main.ts`（file_status 非空时 Git 小节给「暂存并提交…」按钮；`openCommitDialog` 遮罩对话框：信息 textarea 必填 + 姓名/邮箱预填 identity，成功 toast 短 hash 并刷新小节）；Modify `app/frontend/src/styles.css`（`.commit-box/.commit-msg/.commit-field/.commit-actions`）。
**Why:** 内置 git 按用户要求换 libgit2——不依赖 PATH、错误结构化（不再解析 CLI 文本）；身份解析抽纯函数是因为集成测试会被开发机全局 git 配置污染，显式/配置/缺省三档只能单测。
**验证:** `cargo test -p lumelog-app gitinfo::` 3 pass（status_label 各组合；tempdir 集成 init→探测未跟踪→显式身份提交→状态转干净 + last_commit 命中新提交；resolve_identity 三档）；`cargo test --workspace` 全绿（14 个 result 全 ok）+ `clippy --workspace --all-targets -D warnings` 净；`npx tsc --noEmit` 净；`npm test` 196 pass + `npm run build` 通过。体积账：release `lumelog-app.exe` 18,904,576 → 20,553,728（git2 约 +1.6MB）。
**未验:** 真实仓库提交后与外部 git log/status 核对、对话框观感需 `npm run tauri dev` 人工过；libgit2 不跑钩子、不支持 GPG 签名（spec §3）。

## 2026-10-31 — Plan 34 检查器 Git 小节：仓库探测 / 初始化（feat/inspector-git）

**依据：** `docs/specs/2026-10-31-git-inspector-design.md`（NoteLume 检查器 Git 块对齐，用户在 Plan 33 后点名）。新增 Rust 模块，前端接线。

### Task. `gitinfo.rs` 探测/初始化 + 命令 + 检查器小节
**Files:** Create `app/src-tauri/src/gitinfo.rs`（`run_git` 参数数组不过 shell；`porcelain_file_status` 纯函数把 `status --porcelain` 首行 XY 映射中文（??/已忽略/已暂存×4/未暂存修改删除/其余原样）；`git_probe`：rev-parse → symbolic-ref → status → log -1 文件级，"not a git repository" 归为无仓库、其余失败归 `unavailable`；`git_init`）；Modify `app/src-tauri/src/commands.rs`、`lib.rs`（`git_probe/git_init` 两条命令注册，dir 取 `path.parent()`）；Modify `app/frontend/src/ipc.ts`（`GitInfo/GitLastCommit` 类型 + 封装）；Modify `app/frontend/src/main.ts`（updateInspector 追加 Git 小节壳，`fillGitSection` 异步探测回填——token + `dataset.path` 双重防旧结果覆盖；无仓库给「初始化仓库」按钮，ask 确认后 `gitInit` 并重探）；Modify `app/frontend/src/styles.css`（`.insp-git-init`）。
**Why:** 走 git CLI 而非 git2——零新依赖、不碰轻量定位；只读 + init 与参考项目对齐，add/commit 属版本管理工作流，塞进检查器反而越界；探测在激活/保存/重载时 on-demand 触发，不进热路径，无超时的风险可接受（spec §3 记录）。
**验证:** `cargo test -p lumelog-app gitinfo::` 3 pass（porcelain 各分支；tempdir 集成：无仓库探测 → init → 重探出分支/未跟踪 → add+commit 后文件状态转未改动、last_commit 出 hash/主题——无 git CLI 的环境自动跳过集成腿）；`cargo test --workspace` 全绿 + `cargo clippy --workspace --all-targets -- -D warnings` 净（首版 `len() > 0` 违规已改 `!is_empty()`）；`npx tsc --noEmit` 净；`npm test` 196 pass + `npm run build` 通过。
**未验:** 真实仓库下激活/保存后小节刷新、init 后按钮转信息行的观感需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 33 检查器：文档属性分区 + 文档标签（feat/inspector-tags）

**依据：** `docs/specs/2026-10-31-inspector-tags-design.md`（用户截图 NoteLume 检查器，红框标「文档属性」「标签」两块）。Rust 侧零改动。

### Task. `doctags.ts` 纯函数 + 检查器分区 + 标签块
**Files:** Create `app/frontend/src/doctags.ts`、`doctags.test.ts`（6）；Modify `app/frontend/src/main.ts`（信息栏拆「文档属性」「标签」两小节；属性补「大小」「修改时间」——`DocState` 加 `size/mtime`，打开与外部重载两个写入点落值，tail 增长不回刷为已知限制；标签块 chips + 输入框，回车 `addTag`、× `removeTag`，操作即 `persistTags()` 落 `localStorage["lumelog.doc-tags.v1"]`，重复/满额 toast）；Modify `app/frontend/src/styles.css`（`.insp-section/.insp-tags/.insp-tag(-x)/.insp-tag-input`）。
**Why:** 标签键用文件路径而非 docId——标注属于文件，跨会话与重开都在；大小/修改时间不进 `TabEntry`（只有 docId/path），从打开时刻的 `DocInfo` 落进 `DocState` 最省事，重载点已有 info 可顺手刷新。
**验证:** `npx vitest run src/doctags.test.ts` 6 pass（normalize 截断、add 去重/满额/非法、remove 清空键、parse 坏 JSON/坏条目/上限钳制、序列化往返）；`npx tsc --noEmit` 净；`npm test` 196 pass（25 文件，基线 190）+ `npm run build` 通过。
**未验:** 标签增删后重启仍在（跨会话链路）、分区观感需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 32 宏补遗：方向键/选区录制修复 + 跳词动作（feat/macro-selection-words）

**依据：** `docs/specs/2026-10-31-macro-selection-words-design.md`（收 Plan 30 留下的三块限制）。Rust 侧零改动。

### Task. `editortools.ts` 动作模型扩展 + `editor.ts` 捕获/键位拦截/重放
**Files:** Modify `app/frontend/src/editortools.ts`（`MoveBy` 加 `word-left/word-right`；`MacroOp.move` 加 `select?`；新增 `{kind:"del-word",dir}`；isMacroOp 校验同步）；Modify `app/frontend/src/editor.ts`（**修录制 bug**：核对 CM 源码发现光标命令的 userEvent 是 `select`，Plan 29 spec 写的 `input.move` 只在自家测试合成事务里出现——真实方向键从未进过宏；监听器改为 `input.move` 与 `select` 双路由，`select` 按锚点不变 + `classifyMove` 单步判据录 `{move,select:true}`，点击（锚点变）/跳页不录；keymap 在 defaultKeymap 之前加同键位绑定拦 Ctrl+←→（Mod/Alt 两套、含 mac 映射与 shift 处理）与 Ctrl+Backspace/Delete——CM 的 `deleteGroupBackward` 与 Backspace 事件同名，无法从事务区分，只能键位拦截；拦截期间 `suppressCapture` 标志防同一 dispatch 被 select/delete 捕获重复记录；重放：del-word 走 deleteGroup 系、word 走 cursorGroup 系、select 移动走 select 系命令、行首行尾 dispatch 保留锚点；重放 delete 时选区非空则删整个选区，"选中一段再输入"（录制为 delete+insert 对）得以还原；录制期事务涉及多选区直接跳过）；多光标明确不做，理由记录在 spec §3（动作流按主光标建模，忠实重放需逐光标重放再合并，与变更映射/撤销强耦合）。
**验证:** `npx vitest run src/editortools.test.ts src/editor.test.ts` 31 pass（新增：jsdom keydown 走键位拦截录 del-word 并重放出 "hello "；shift 选区 ×2 + 替换输入的录制形状与重放全文 "Xllo world"；序列化往返覆盖 word/select/del-word）；既有 29 个不回归（Plan 30 测试的合成 `input.move` 事务走 captureMove 路径不变）；`npx tsc --noEmit` 净；`npm test` 190 pass（24 文件，基线 188）+ `npm run build` 通过。
**未验:** 实机方向键/选区/跳词录制手感需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 31 宏播放变体：重复 N 次 / 运行到文件尾（feat/macro-run-variants）

**依据：** `docs/specs/2026-10-31-macro-run-variants-design.md`（Plan 30 续作，补齐 N++ 的两个播放入口）。Rust 侧零改动。

### Task. `editortools.ts` 次数解析 + `editor.ts` playMacroToEnd + 命令面板
**Files:** Modify `app/frontend/src/editortools.ts`（`parseRepeatCount` 纯函数：纯数字且 ≥1 才收、钳到 `MACRO_PLAY_MAX` = 1 万，其余 null）；Modify `app/frontend/src/editor.ts`（重放循环从 handle 字面量抽成模块级 `replayOps(view, ops, times)`——`playMacroToEnd` 不能引用尚不存在的 `handle`，首版 `handle.playMacro(1)` 直接 TS2304；`playMacroToEnd()` 连续 `replayOps(recorded, 1)`，每次后比较文档长度与光标，两者都不变即停，返回实际播放次数，上限 1 万次兜底插入型宏）；Modify `app/frontend/src/main.ts`（命令面板加「宏：重复播放 N 次…」（onFreeText 输入次数，非法 toast）与「宏：运行到文件尾（无进展即停）」（播放完 toast 次数，无宏 toast））。
**Why:** "运行到文件尾"以文档长度 + 光标为无进展判据：下移、插行这类宏能按预期推进到尾部；排序/大小写不改长度且光标不动，播一次即停，与 N++ 以光标为准的行为相近，spec §3 已记录。
**验证:** `npx vitest run src/editortools.test.ts src/editor.test.ts` 29 pass（parseRepeatCount 合法/非法/钳制；下移宏运行到文件尾在最后一行停住、返回真实次数 2、空宏返回 0）；`npx tsc --noEmit` 净；`npm test` 188 pass（24 文件，基线 185）+ `npm run build` 通过。
**未验:** 实机播放手感与次数输入观感需 `npm run tauri dev` 人工过。

## 2026-10-31 — Plan 30 宏高级形态：编辑动作抽象 + 跨会话持久化（feat/macro-advanced）

**依据：** `docs/specs/2026-10-31-macro-advanced-design.md`（Plan 29 宏录制的续作）。Rust 侧零改动。

### Task. `editortools.ts` 动作模型 + `editor.ts` 捕获/重放 + 命令面板
**Files:** Modify `app/frontend/src/editortools.ts`（`MacroOp` 扩为四类：insert；delete 带 dir——backward 修 Plan 29 把 Backspace 重放成向后删的问题；move，`classifyMove` 纯函数按前后行列坐标归类，仅同行 ±1 列、相邻行、Home/End 可录，跳词/翻页/跨行折行不录；line，命名行操作；`serializeMacros`/`parseMacros` 逐条校验、坏宏丢弃，上限 50 个宏/名 100 字/每宏 1 万操作）；Modify `app/frontend/src/editor.ts`（updateListener 把 `input.move` 路由到新增的 `captureMove`——须放在 `u.docChanged` 分支外，纯移动不改文档；`handle.lineOp` 录制中记 `{kind:"line",op}`，重放共用抽出的 `applyLineOpToView`；`playMacro(times, ops?)` 支持显式 ops 与四类动作：backward 向光标前删、move 走 CodeMirror 命令或行首行尾 dispatch；handle 加 `macroOps()` 只读取已录制序列）；Modify `app/frontend/src/main.ts`（`localStorage["lumelog.macros.v1"]` 读写，启动加载；`openCommandList` 加 `onFreeText`——列表为空时回车提交输入文本，宏命名复用列表面板；命令面板加「宏：保存为…/运行已保存宏/删除已保存宏」三条，同名覆盖、删除即落盘）。
**Why:** 字节级宏重放完全依赖光标停在同样的相对位置，把移动与行命令做成命名动作后，"到行首再插入"这类序列才能跨内容复用；持久化选 localStorage 而非脚本那样的 `$APP_CONFIG` 文件，是因为宏体量小，且 UI 偏好已有同路。
**验证:** `npx vitest run src/editortools.test.ts src/editor.test.ts` 26 pass（classifyMove 各分支与不可录移动、序列化往返/坏数据/三项上限、extractMacroOps 方向；集成：录制 插入+移动+前删+行操作 → 重放全文一致、Backspace 重放向光标前删、`playMacro` 显式 ops、`macroOps()`）。首版两处错误已修：监听器的 move 捕获误放在 `u.docChanged` 分支内（纯移动永不触发）；测试里合成的插入事务没带 selection，光标没动导致移动不成立。`npx tsc --noEmit` 净；`npm test` 185 pass（24 文件，基线 175）+ `npm run build` 通过。
**未验:** 保存→重启→运行已保存宏的跨会话链路、箭头键实机录制手感，需 `npm run tauri dev` 人工过。

## 2026-10-30 — Plan 29 编辑器工具三件套：宏录制/概览条/函数列表（feat/editor-tools）

**依据：** `docs/specs/2026-10-30-editor-tools-design.md`（spec §5 缓议项开工）。Rust 侧零改动。

### Task. `editortools.ts` 纯函数 + `editor.ts` 接线 + 泛化列表面板
**Files:** Create `app/frontend/src/editortools.ts`、`editortools.test.ts`（8）；Modify `app/frontend/src/editor.ts`、`app/frontend/src/main.ts`、`styles.css`。
- **宏录制**：捕获用户输入事务（input.type/replace、delete.backward/forward），`iterChangedRanges` 折叠为 `{delete,count}|{insert,text}` 操作序列（上限 1 万）；播放从当前光标顺序重放（与 N++ 键盘宏同级的相对重放脆弱性，spec §1 明确记录）；handle `startRecording/stopRecording/isRecording/playMacro`（停止后宏保留可重复播放）；命令面板 3 条。
- **概览条（文档地图）**：编辑器右缘 36px canvas——`overviewBuckets` 分桶绘制非空行灰度、viewport 半透明窗框、点击/拖拽 `lineAtY` 跳行；`docChanged/viewportChanged/geometryChanged` rAF 合并重绘；行数 >50 万只画视口框（性能护栏）；开关默认开，面板切换。
- **函数列表**：`SYMBOL_PATTERNS` 按内置模式 id 的正则表（js/ts/python/rust/java/c/markdown/sql），`extractSymbols` 每行首命中；面板复用 openPalette 重构出的泛化 `openCommandList(placeholder, cmds, domId)`（符号即 Command：hint 行号、run revealLine）；无规则/只读 → toast。
**验证:** `npx vitest run src/editortools.test.ts` 8 pass（宏折叠与多 range 顺序、分桶边界/退化输入、y↔行双向映射、python/rust/markdown 符号提取、未知模式空表——修了 `lineAtY` 直传行号与 heading 取第二捕获组两处首版错误）；editor 集成 +2（录制→计数→重放插入"X"、符号形状）；`npx tsc --noEmit` 净；`npm test` 175 pass（24 文件，基线 165/23）+ `npm run build` 通过。openPalette 重构为泛化列表面板（行为不变，palette 测试回归）。
**未验:** 宏重放手感、概览条拖拽、函数列表观感需 `npm run tauri dev` 人工过。（附带清理：上一提交混入的临时文件 `npm-out2.txt` 已删除。）

**依据：** `docs/specs/2026-10-30-bookmarks-design.md`（Plan 27 spec §5 开工第一项；§5 盘点：列选择模式已随 `rectangularSelection()` 交付，宏录制/文档地图/函数列表继续缓议）。Rust 侧零改动。

### Task. `editorops.ts` 纯函数 + `editor.ts` StateField/gutter + palette
**Files:** Modify `app/frontend/src/editorops.ts`、`editorops.test.ts`（+2）；Modify `app/frontend/src/editor.ts`（`bookmarksPos` StateField：**排序字符偏移锚点**，`tr.changes.mapPos` 随编辑跟随；`bookmarkDeco` 行背景装饰（compute 派生）；独立 `cm-bookmark-gutter`（`lineMarker` 按锚点命中行返回 ● marker）；模块级 CM 命令 `toggleBookmarkCmd/nextBookmarkCmd/prevBookmarkCmd/clearBookmarksCmd` 与 keymap F2/Shift-F2/Ctrl-F2（与 app 级 keymap 无冲突）；handle 加 `toggleBookmark/nextBookmark/prevBookmark/clearBookmarks` 与只读 `bookmarkPositions(view)` 测试钩子）；Modify `app/frontend/src/main.ts`（命令面板加 4 条书签命令）；Modify `app/frontend/src/styles.css`（gutter 宽度/marker/书签行背景）。
**Why:** 锚点存字符偏移并用 changes 映射，增删行后书签自动跟行移动——存行号则每次编辑都要重算；纯函数拆出是为了环绕逻辑可脱离 CodeMirror 测试。
**验证:** `npx vitest run src/editor.test.ts src/editorops.test.ts` 20 pass（toggle 有序增删、next/prev 环绕、空表 null；经真实 EditorView 的 toggle→锚点断言→环绕跳转→清除）；`npx tsc --noEmit` 净（坑：`GutterMarker` 属 `@codemirror/view` 而非 search 包）；`npm test` 165 pass（23 文件，基线 162）+ `npm run build` 通过。
**限制（spec §3）：** 书签为会话内状态，随文档关闭丢失；跨会话持久化需挂会话/恢复文件，后续按需。

**依据：** `docs/specs/2026-10-30-editor-parity-design.md`。盘点结论：查找/替换（`@codemirror/search` 面板）、转到行（Ctrl+G）、行复制/移动/删除（defaultKeymap）已在，缺口为行批处理、换行切换（原常开）、字号缩放、选区匹配高亮。Rust 侧零改动。

### Task. `editorops.ts` + `editor.ts` Compartments + palette 命令
**Files:** Create `app/frontend/src/editorops.ts`、`editorops.test.ts`（11）；Modify `app/frontend/src/editor.ts`（`OpenEditableOpts.wrap` 初值；`wrapConf/fontConf` 两个 Compartment（换行与字号，运行时切换不丢撤销/滚动）；`highlightSelectionMatches()` 选区匹配高亮；Ctrl+滚轮字号缩放（`domEventHandlers` 截获防浏览器页面缩放）；handle 加 `setWrap/isWrap/lineOp/zoomFont/fontReset`，`lineOp` 用单次 dispatch 保证一步撤销，空选区 = 整篇）；Create `app/frontend/src/editor.test.ts`（+2：整篇排序/反转/去重、换行开关）；Modify `app/frontend/src/main.ts`（`editorWrapOn` 持久化 `lumelog.ui.wrap` + `activeEditor()`；命令面板新增 13 条：切换自动换行、字体 ±/重置、行排序升/降、去重、反转、大小写、Trim、去空行、合并为一行；`openEditable` 传 wrap 初值）。
**Why:** 行操作做成纯函数 + 单 dispatch 是为了一步撤销与可测性；换行原是常开静态扩展，与 N++ 的可切换行为不符；字号缩放不持久化与 N++ 会话级行为一致。
**验证:** `npx vitest run src/editorops.test.ts src/editor.test.ts` 15 pass（9 种行操作含不变形、字号钳制 9–28、整篇排序/反转/去重经真实 EditorView、换行开关三态）；jsdom 缺 `Range.getClientRects`（`highlightSelectionMatches` 依赖），测试里 `beforeAll` 打桩；`npx tsc --noEmit` 净；`npm test` 162 pass（23 文件，基线 148/22）+ `npm run build` 通过。
**未验:** Ctrl+滚轮缩放与选区行操作的实机手感需 `npm run tauri dev` 人工过。书签/列选择/宏录制不在本 plan（spec §5）。

### Task 2. 文档收尾
**Files:** Modify `docs/features.md`（新增对齐条目；插件接口条目从「待做」移入「已交付」、删过期提案注记；修复编辑器条目误顶脚本引擎标题的结构问题）。
**验证:** 纯文档改动，未动代码，不涉及测试。

**依据：** `docs/specs/2026-10-30-pdf-select-thumbs-design.md`（Plan 22/24 的配套增量）。Rust 侧零改动。

### Task. TextLayer 文本层 + 缩略图栏
**Files:** Modify `app/frontend/src/pdfview.ts`（纯函数 `thumbScale`（0.05–4 钳制）；`render()` 后叠 pdf.js `TextLayer`（CSS 像素 viewport，与设备像素 canvas 的 CSS 显示尺寸对齐；fire-and-forget，旧层在下次渲染时整体替换、`textLayer !== layer` 防旧层回写）；`initThumbs(rail, onGoPage)`：每页一个 cell，`IntersectionObserver`（rootMargin 200px）懒渲染 88px 宽缩略图，`setThumbCurrent` 边框跟随当前页；load/destroy 清 rail 与 observer）；Modify `app/frontend/src/main.ts`（dock 里 `.pdf-body` 横向容器包缩略图栏 + 渲染区，pdf 模式下 load 后 `initThumbs`、点击跳页，工具条加「缩略图」显隐切换，默认开）；Modify `app/frontend/src/styles.css`（`.textLayer` 最小样式——pdfjs 6 不自动注入：absolute、`color: transparent`、`::selection` 半透明 accent、`user-select: text`；`.pdf-body/.pdf-thumbs/.pdf-thumb(-current)`）。
**Why:** TextLayer 的 viewport 必须用 CSS 像素 scale——canvas 是设备像素尺寸再 CSS 缩放显示，文本层跟 CSS 尺寸对齐才能选得准；缩略图懒渲染避免大 PDF 一次性渲染上百页。
**验证:** `npx vitest run src/pdfview.test.ts` 6 pass（新增 `thumbScale` 钳制/退化页；既有测试不回归——构造后仍是 1 个 canvas、destroy 后 0）；`npx tsc --noEmit` 净（坑：pdfjs 6 的 `TextContent` 类型要求 `styles` 与可空 `lang`，类型从 `pdfjs-dist/types/src/display/api` 深路径导入）；`npm test` 148 pass（22 文件）+ `npm run build` 通过；Rust 零改动。
**未验:** 文本选择的对齐精度与缩略图懒加载观感需 `npm run tauri dev` 人工过（jsdom 无排版）。

**依据：** `docs/specs/2026-10-30-pptx-text-design.md`。PPT 真渲染（版式/主题/图片）明确不做，本增量以文本提取收口 features.md 的 Office 条目；.ppt 老二进制格式不支持。

### Task. `viewers.rs` 接入 pptx
**Files:** Modify `app/src-tauri/src/viewers.rs`（`ViewerKind::Pptx`；`open_pptx()`：zip 收集 `ppt/slides/slide<N>.xml` **按 N 数值排序**（字典序会把 slide10 排到 slide2 前），每张幻灯片前插 `── 幻灯片 N ──` 分隔行，`<a:p>` 段落 → 行、`<a:t>` 跨 run 拼接；段落/文本上限沿用，超限截断标记；无 slides 条目 → `invalid_argument`）；新增共享解析器 `xml_paragraph_texts(xml, p_tag, t_tag)` 并把 docx 提取重构到其上（消除两份几乎相同的 quick-xml 循环；行为差异：docx XML 截断从报错改为容忍已解析部分——与 pptx 一致），上限统一走 `apply_text_caps`）；Modify `app/frontend/src/main.ts`（查看对话框 filter 加 `pptx`，导出走既有 TXT 分支）。
**验证:** `cargo test -p lumelog-app viewers::` 8 pass（新增：幻灯片数值排序 1/2/10、段落切分与分隔行、空幻灯片（`<a:p/>`）单空行、TXT 导出同源、无 slides 条目拒绝；既有 docx 测试在共享解析器重构后不回归）；`cargo test --workspace` 全绿 + `clippy -D warnings` 净；`npm test` 147 pass + `npm run build` 通过。
**未验:** 真实 pptx（图片/表格/备注页）只出文本，观感需 `npm run tauri dev` 人工过。

**依据：** `docs/specs/2026-10-30-pdf-search-design.md`（Plan 22 真渲染的配套增量）。Rust 侧零改动。

### Task. `pdfview.ts` 文本层搜索 + 命中高亮 + dock 搜索 UI
**Files:** Modify `app/frontend/src/pdfview.ts`（纯函数 `matchItem`（item 内大小写不敏感命中起点，含重叠命中）与 `hitRect`（内联 pdf.js `Util.transform` 矩阵乘法，命中框 = item 宽度按字符比例横向切分，设备坐标 ÷ dpr 得 CSS 像素）；`PdfView` 加每页 `getTextContent()` 缓存、`searchAll(query, onProgress)`（逐页全文替换式搜索）、`gotoHit(index)`（切页渲染 + 滚动定位）、`clearSearch()`、`.pdf-page-wrap > .pdf-hits` 覆盖层（渲染后按当前 viewport 重画命中框，缩放/翻页跟随，当前命中强调色）；load 时清 per-doc 缓存与命中）；Modify `app/frontend/src/main.ts`（pdf 工具条加查找输入 + 命中数 + ◀▶ + ✕：Enter 全文搜索跳第一条、同查询只循环命中、Esc 清除，换文档重置搜索状态）；Modify `app/frontend/src/styles.css`（`.pdf-page-wrap` 相对定位 + `.pdf-hit`/`.pdf-hit-current` 命中框）；Modify `app/frontend/src/pdfview.test.ts`（+2：匹配含重叠命中/空查询、矩形比例切分与 dpr 换算——首版断言手算漏了 item x 偏移随缩放，已按矩阵乘法结果修正）。
**Why:** 不用 `PDFFindController`——它绑死 `PDFViewer` 全套组件会替换现有 canvas 渲染路径；`getTextContent()` + 几何换算代码量 1/5。跨 item 匹配与字形度量近似是明确记录的限制（spec §3）。
**验证:** `npx vitest run src/pdfview.test.ts` 5 pass；`npx tsc --noEmit` 净；`npm test` 147 pass（22 文件）+ `npm run build` 通过。
**未验:** 真实 PDF 的搜索观感（CJK item 切分、命中框近似偏差）需 `npm run tauri dev` 人工过。

**依据：** `docs/specs/2026-10-30-plugin-wasm-impl-design.md`（立项 `2026-10-30-plugin-wasm-proposal.md` 建议路线 B：wasmi 解释器）。插件接口三增量至此全部交付。

### Task. wasmi 宿主 + 列表/运行分派
**Files:** Create `app/src-tauri/src/wasmi_host.rs`（`WasmPlugin`：wasmi 2.0 实例化 + `StoreLimitsBuilder.memory_size(16MB)` + 每次调用重置 fuel 5×10⁸（单次死循环被截断）；朴素 wasm ABI——插件导出 `memory/alloc/meta/parse/finish`，i64 打包 `(ptr<<32)|len` 指向插件内存内的 UTF-8 JSON，`parse(chunk, base_line)` 喂 256KB 完整行块、行号约定 `base_line + 块内换行计数`，EOF 调 `finish` 冲刷尾记录；`run_wasm_parser`：`DocLines` 逐行累积 → `parse` → 512 行/批发帧，`RunCtx` 统一取消/deadline/错误处理）；Modify `app/src-tauri/src/plugins.rs`（`ParserPluginInfo/ParserColumnJson/ParserRowJson` 加 Deserialize；`list_parser_plugins`/`find_parser_plugin` 扩到 `*.js|*.wasm`，wasm 走 wasmi 实例化 + `meta()` 且元数据过 `validate_parser_info` 形状校验；id 去重/文件名序/单文件失败不阻塞沿用）；Modify `app/src-tauri/src/commands.rs`（`parser_run` 按扩展名分派 js/wasm）；Modify `app/src-tauri/Cargo.toml`（`wasmi 2.0`；dev-dep `wasm-encoder 0.262`）；`lib.rs` 注册。
**Why:** ABI 用朴素 wasm 而非 wit-bindgen——首版把 ABI 面压到最小，JSON 进出与前端 `ParserRow` 同构（表格/导出零改动），wit 冻结推迟到有第二实现时；wasmi（解释器）按立项比选，体积约为 wasmtime 的 1/10。
**验证:** `cargo test -p lumelog-app wasmi_host::` 2 pass——fixture 用 `wasm-encoder` 程序化构建 wasm 模块（无需 wasm 工具链；坑：函数体需显式 `End`、data 段偏移的 LEB128 手写 2048/4096）：常量行插件列表出数 + `parser_run` 出行（尾块 1 行 + finish 1 行）、空输出插件 lines 计数正确、坏 wasm 报错不阻塞其它插件；`cargo test --workspace` 全绿 + `clippy -D warnings` 净；`npm test` 142 + `npm run build` 通过（前端零改动）。体积核对：release `lumelog-app.exe` 基线 16,732,160 → 含 wasmi 18,904,576（+2.07MB，符合立项预估 2–3MB）。
**未验:** 真实 Rust 编译的 wasm 插件（cargo 模板见 `docs/specs/2026-10-30-plugin-wasm-impl-design.md` §3）走通"编译→丢进 plugins→表格出数"需人工过。

**依据：** `docs/specs/2026-10-30-pdf-render-design.md`；立项文档比选后选路线 C（pdf.js，无原生库分发成本）。增量1 的文本提取保留为 TXT 导出/`rows()` 按需能力。

### Task 1. Rust 会话改造 + 字节命令
**Files:** Modify `app/src-tauri/src/viewers.rs`（会话加 `pdf_path`；`open_pdf` 不再在打开时提取——提取失败的 PDF 仍可渲染；`ensure_pdf_lines()`：`rows()`/`export()` 按需提取（catch_unwind 兜 panic 面）；`ViewerSession/get()` pub(crate) 供命令层）；Modify `app/src-tauri/src/commands.rs`（`viewer_pdf_bytes`：返回 `tauri::ipc::Response` 原始字节——JSON 数组会让 64MB 膨胀 33%）；`lib.rs` 注册。
**验证:** `cargo test -p lumelog-app viewers::` 6 pass（新语义：畸形 PDF **open 成功**、`rows()`/`export()` 才报 `invalid_argument`；好 PDF 按需提取内容与 TXT 导出回归）；`cargo test --workspace` 全绿 + `clippy -D warnings` 净。字节命令是薄层（会话路径 → fs read → Response），路径与读取由会话测试覆盖。

### Task 2. `pdfview.ts` + 前端桥
**Files:** Modify `app/frontend/package.json`（`pdfjs-dist@6`）；Create `app/frontend/src/pdfview.ts`、`pdfview.test.ts`（3）；Modify `app/frontend/src/ipc.ts`（`viewerPdfBytes(id): Promise<ArrayBuffer>`，错误翻译与 `call` 同路）。
`PdfView`：动态 `import("pdfjs-dist")`（主包零增长）、worker 经 `?url` 静态 import 随本模块进 pdf chunk、`getDocument({data})` 直收后端字节；`render(page, scale)` 用 DPR 缩放 canvas，旧 RenderTask `cancel()` 防翻页竞态；纯函数 `clampPage/stepZoom`（×1.25，0.5–4）单独导出可测。文档销毁用 `cleanup()`（pdfjs-dist 6 的类型里 PDFDocumentProxy 无 destroy）。
**验证:** `npx tsc --noEmit` 净；`npx vitest run src/pdfview.test.ts` 3 pass（页码钳制边界、缩放上下限、未 load/destroy 后 render 为 no-op 且零错误）。

### Task 3. dock 两态切换（`main.ts` + 样式）
**Files:** Modify `app/frontend/src/main.ts`（`buildViewerDock` 加 pdf 工具条（◀/页码输入/共 N 页/▶、缩放下拉 0.5–4 + ＋/－（`stepZoom`）+ 适应宽度）与 `.pdf-host` 宿主；`setViewerMode("pdf"|"table")` 两态互切（表格控件隐藏、导出按钮文案 CSV↔TXT）；`openViewerFile` kind==="pdf" 时 `viewerPdfBytes` → `pdfView.load` → 首页渲染；`renderViewerPdf` 同步页码/标签并记录 `viewerPdfBaseWidth`（适应宽度的基准）；dock 收起/切回表格即 destroy）；Modify `app/frontend/src/styles.css`（`.pdf-host` 滚动容器 + `.pdf-canvas` 页面卡片阴影）。
**Why:** `render` 返回渲染后 CSS 宽度，`适应宽度` 才能从任意缩放换算基准页宽；表格路径在 pdf 模式下整体让位，避免隐藏的虚拟表格继续响应滚动。
**验证:** `npx tsc --noEmit` 净；`npm test` 145 pass（22 文件）+ `npm run build` 通过；主 chunk 521.5KB（Plan 15 基线 506.9，增量来自 Plan 20/22 的 UI 代码），pdfjs 落独立异步 chunk（103.9KB）+ worker 按需资产（1.26MB），主包约束满足。另清掉误入上一提交的临时文件 `npm-out.txt`。
**未验:** 真实多页 PDF 的翻页/缩放观感、CJK 字体渲染需 `npm run tauri dev` 人工过。

## 2026-10-30 — Plan 21 PDF 查看增量1：纯 Rust 文本提取（feat/pdf-text）

**依据：** `docs/specs/2026-10-30-pdf-viewer-proposal.md` 建议的分步立项增量1（文本提取先行），延续 Plan 19 查看器体系。真渲染增量（pdf.js/pdfium）仍待需求反馈另立项。

### Task. `viewers.rs` 接入 PDF 文本提取
**Files:** Modify `app/src-tauri/src/viewers.rs`（`ViewerKind::Pdf`；`open_pdf()`：`pdf-extract 0.12` 提取全文 → 按行落文本行会话（与 docx 同一 `docx_lines` 路径，沿用段落/文本上限与截断标记），`catch_unwind` 兜畸形 PDF 的 panic 面 → `invalid_argument`；`rows()`/`export()` 分派改为按「文本行是否存在」而非 kind，pdf 与 docx 共用单列「内容」与 TXT 导出）；Modify `app/frontend/src/main.ts`（查看对话框 filter 加 `pdf`；导出按 `kind === "xlsx"` 分 CSV/TXT）。
**Why:** 提取文本无版面，落进 docx 同款"单列文本 + 行号"视图零新增 UI；扫描件（无文本层）会得到空行会话，不为它做 OCR。
**验证:** `cargo test -p lumelog-app viewers::` 6 pass（新增：手造最小单页 PDF——对象/xref/偏移量程序化拼装——提取两行文本、TXT 导出同源、畸形输入返回错误而非 panic）；`cargo test --workspace` 全绿 + `clippy --workspace --all-targets -- -D warnings` 净；`npm test` 142 pass + `npm run build` 通过。
**未验:** 真实 PDF（CJK 字体/扫描件）提取质量需 `npm run tauri dev` 人工过。

**Files:** Create `docs/specs/2026-10-30-pdf-viewer-proposal.md`、`docs/specs/2026-10-30-plugin-wasm-proposal.md`；Modify `docs/features.md`（两条待做挂立项文档链接）。
**Why:** 剩余两项此前只有一句推迟理由，缺可比选的立项材料。PDF 给出三路线比选（pdfium 真渲染 / 纯 Rust 文本提取 / 前端 pdf.js），建议拆两步：文本提取先行（复用 Plan 19 查看器，半天级），真渲染默认 pdf.js（无原生分发成本、体积 1/3）；Wasm 宿主给出四路线比选，建议 wasmi 起步（体积约 wasmtime 的 1/10，wit 接口与运行时解耦，预留切换），附 wit 心智稿、沙箱边界与体积/门槛风险。两份均为预研，未批准实现；决策点（文本先行与否、路线选择、15MB 体积硬门槛）单列待拍板。
**验证:** 纯文档改动，未动代码，不涉及测试。

## 2026-10-30 — docs：test-checklist §4 拖放/最近文件欠账标记已还清

**Files:** Modify `docs/test-checklist.md`。
**Why:** Plan 20 已交付拖放打开与最近文件，deferred 清单对应条目标记完成，避免双份追踪。
**验证:** 纯文档措辞修改，未动代码，不涉及测试。

## 2026-10-30 — Plan 20 拖放打开 + 最近文件（feat/drop-recent）

**依据：** spec `docs/specs/2026-10-30-drop-recent-design.md`；计划 `docs/plans/2026-10-30-drop-recent.md`。偿还 test-checklist §4 记录的 M1 欠账（拖放打开、最近 20 文件菜单未接线）。

### Task 1. Rust 最近文件存储（`recent.rs` + `doc_open` 挂钩）
**Files:** Create `app/src-tauri/src/recent.rs`（`recent.json` 存 `["path",…]`，`record_recent` 去重置顶 + 截断 20 + tmp→rename 原子写；`load_recent` 缺失/损坏 JSON → 空表；`clear_recent`；命令 `recent_list`（读时过滤已不存在路径）/`recent_clear`）；Modify `app/src-tauri/src/commands.rs`（`doc_open` 成功后记录——对话框/拖放/palette 全部打开入口自动覆盖）；`lib.rs` 注册。
**Why:** 记录取后端挂钩而非前端逐入口上报，覆盖面完整且不依赖 UI 层记得调用；文件是 advisory 状态，任何读写失败都不影响打开主流程。
**验证:** `cargo test -p lumelog-app recent::` 4 pass（缺失/损坏 → 空、去重置顶 + 第 21 条挤最旧、clear 后可再记录且无 tmp 残留、落盘形态为纯字符串数组）；`cargo test --workspace` 全绿 + `clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. 前端（拖放 + palette 最近条目）
**Files:** Modify `app/frontend/src/ipc.ts`（`recentList/recentClear`）、`ipc.test.ts`（+1 typeof）、`app/frontend/src/main.ts`（`initRecent/refreshRecent/clearRecentList`：启动读一次、`openPath` 成功后刷新；`initDragDrop()`：动态 `import("@tauri-apps/api/webview")` 的 `onDragDropEvent`，`enter/over` 显示全屏遮罩、`drop` 顺序 `openPath`（沿用 busy 单飞，首个失败停批）、非 Tauri 环境降级；`buildCommands()` 顶部注入 `recent-<i>` 条目（标题=文件名、hint=完整路径，最多 10 条）+「清除最近文件记录」——id 前缀 `recent-` 在 keymap 动作空间之外）；Modify `app/frontend/src/styles.css`（`.drop-overlay`：fixed 全屏、`pointer-events:none` 不抢拖拽）。
**Why:** Tauri v2 webview 拿不到 File 路径，必须走 webview 级 drag-drop 事件；属性窄化不进嵌套 async 闭包，drop 的 paths 先捕获再进闭包（tsc 实际报错后修正）。
**验证:** `npx tsc --noEmit` 净；`npm test` 142 pass（21 文件）+ `npm run build` 通过。
**未验:** 真实拖放与 palette 跳转需 `npm run tauri dev` 人工过（headless 无拖拽）。

## 2026-10-30 — Plan 19 文档查看器 增量1：xlsx 表格 + docx 文本（feat/doc-viewer）

**依据：** spec `docs/specs/2026-10-30-doc-viewer-design.md`；计划 `docs/plans/2026-10-30-doc-viewer.md`。对应 `docs/features.md` 待做第 2 条。范围裁剪：PDF（需 pdfium 级渲染引擎，体积/分发代价大）与 PPT（版式复杂、文本提取价值低）推迟；插件接口增量3（Wasm host）同步推迟——需引入 wasmtime 级依赖与"轻量"定位冲突，且 JS 沙箱插件已覆盖高亮与逐行解析。

### Task 1. Rust 查看器会话（`viewers.rs`）
**Files:** Create `app/src-tauri/src/viewers.rs`（`ViewerSessions`：id→会话上限 4；`viewer_open` 按扩展名分流——xlsx/xlsm 走 `calamine::Xlsx`（BufReader<File> 常驻），docx 用 zip + quick-xml 提取 `word/document.xml` 段落（跨 `w:r` 拼接 `w:t`、`<w:p/>` 空段计一行、单条目解压 ≤64MB、段落 ≤20 万/文本 ≤64MB 超限截断标记）；`rows()`：xlsx 物化 Range 后窗口跳取（limit ≤1000），窗口统一列宽（最远非空列、≤64 列），单元格字符串化（整数浮点去尾零、Bool→TRUE/FALSE、DateTime→`YYYY-MM-DD HH:MM:SS`、Error→`#<err>`），列字母表头；docx 单列「内容」；`export()`：xlsx 全表 CSV（UTF-8 BOM、无表头、RFC 引号转义、上限 1,048,576 行、tmp→rename）+ docx TXT）；Modify `app/src-tauri/src/commands.rs`（`viewer_open/viewer_rows/viewer_close/viewer_export_csv`；会话托管为 `Arc<Mutex<ViewerSessions>>`，导出 async + spawn_blocking 防大表卡 IPC 线程）；`lib.rs` 注册）；Modify `Cargo.toml`（`calamine 0.37`+chrono、`zip 9`(deflate)、`quick-xml 0.37`——0.42 移除了 `BytesText::unescape` 故回退；dev-dep `rust_xlsxwriter`）。
**验证:** `cargo test -p lumelog-app viewers::` 5 pass（xlsx：sheet 列表/窗口行/整数与日期格式化/统一列宽补空/越界拒绝；docx：跨 run 拼接与空段；未知扩展名 `viewer_unsupported`；会话上限 4 + close 幂等释放；CSV 与表格同源 + BOM/引号、TXT 导出；列字母 A/Z/AA/BL）。fixture 用 `rust_xlsxwriter` 现写（日期单元格必须带日期 num-format，calamine 才会读成 DateTime 而非裸序列号）+ `zip` 现写 docx。`cargo test --workspace` 全绿 + `clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. 命令 + 前端桥
**Files:** Modify `app/frontend/src/ipc.ts`（`ViewerInfo/ViewerRow/ViewerPage/ViewerExportStats` + `viewerOpen/viewerRows/viewerClose/viewerExportCsv`；错误码 `viewer_unsupported` 进联合与中文表）；Modify `app/frontend/src/ipc.test.ts`（+2）。
**验证:** `npx tsc --noEmit` 净；`npx vitest run src/ipc.test.ts` 23 pass。

### Task 3. 前端 dock（`main.ts` + 样式）
**Files:** Modify `app/frontend/src/main.ts`（工具栏「查看」按钮 + 文件对话框；`buildViewerDock()`（sheet 下拉 + 「加载后续 1000 行」 + 导出）；`openViewerFile()/toggleViewerDock()`（四个底部 dock 互斥，收起即 close 会话）；`loadViewerRows()`：按窗口拉取 + `viewerToken` 丢弃旧响应 + 状态行 `文件 · N/总 行 · 已截断`；`exportViewer()` 按 kind 出 CSV/TXT save 对话框；复用 `ParserPanel/RowStore`，行号列不接跳转）；Modify `app/frontend/src/styles.css`（`#viewer-dock` 并入 dock 高度契约选择器）。
**Why:** xlsx/docx 的行数据 `ViewerRow{line,cells}` 与 `ParserRow` 同构，直接复用增量2 的虚拟表格，零新表格代码。
**验证:** `npx tsc --noEmit` 净；`npm test` 141 pass（21 文件）+ `npm run build` 通过。
**未验:** 真实 xlsx/docx 文件的查看与导出观感需 `npm run tauri dev` 人工过。

### Task 4. 文档收尾
**Files:** Modify `docs/features.md`（待做第 2 条注记：xlsx/docx 已交付，PDF/PPT 推迟及原因）。
**验证:** 纯文档改动，未动代码，不涉及测试。

## 2026-10-30 — Plan 18 插件接口 增量2：QuickJS 数据解析插件（feat/plugin-parser）

**依据：** spec `docs/specs/2026-10-30-plugin-parser-design.md`；计划 `docs/plans/2026-10-30-plugin-parser.md`。接 Plan 17，覆盖 `docs/features.md` 待做第 1 条的「冷门日志与报文格式」；Wasm host 为增量3。

### Task 1. 解析器元数据加载（`plugins.rs` + `parser_plugins_list`）
**Files:** Modify `app/src-tauri/src/plugins.rs`（共享校验助手 `check_id/check_name/check_extension` 抽出供两类插件复用；`ParserColumnJson/ParserPluginInfo/ParserPluginsReply`；`load_parser_metadata()`：rquickjs 沙箱执行 `*.js` 一次、读顶层 `plugin` 对象（`var` 走 global、`const/let` 走 script.rs 同款回退 eval）、校验 id/name/extensions/columns（key 1–32 `[A-Za-z0-9_]` 不重复、label 1–64、列 1–32）且 `parseLine` 必须为函数；`list_parser_plugins()`：文件名序、单文件失败不阻塞、id first wins、单文件 5s 超时 + 全表 15s 预算；命令 `parser_plugins_list`）；Modify `app/src-tauri/src/script.rs`（`MEMORY_LIMIT/STACK_LIMIT/CONSOLE_SHIM/catch_message` 改 `pub(crate)` 供复用）；`lib.rs` 注册。
**Why:** 元数据（id/列定义）必须执行才能拿到，但只执行一次且不调用 `parseLine`；列定义在前端建表格需要 Rust 侧先验形状。15s 预算防「一个死循环插件拖死整个列表」。
**验证:** `cargo test -p lumelog-app plugins::` 13 pass（新增：合法元数据、坏形状 4 例各自报错带文件名、顶层 `const plugin` 可读到、坏 JS 不阻塞其它、id 重复 first wins、`.json` 不混入解析器列表）；`cargo test --workspace` 全绿 + `clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. 流式执行 + 命令（`run_parser_plugin` + `parser_run/parser_cancel`）
**Files:** Modify `app/src-tauri/src/plugins.rs`（`ParserRowJson{line,cells}`/`ParserStats{rows,lines,skipped,cancelled,error}`；`CELLS_SHIM`：行对象→列序字符串数组的转换放 JS（`String(number)` 保持 JS 语义），不支持的值类型返回 `null` → Rust 置空 + 一次性 console warning；单元格截断 4096 字符；`run_parser_plugin()`：独立沙箱（64MiB/1MiB 栈/300s + interrupt handler）、`DocLines` 逐行调 `parseLine(line, ctx)`、512 行/批 emit、`find_parser_plugin()` 按 id 后端定位文件；`read_columns()` 运行时复读列 key）；Modify `app/src-tauri/src/commands.rs`（`parser_run`：can_parse 式异步双通道 + `on_console` 第三通道、`begin_search/end_search` 取消注册、`spawn_blocking` + `catch_unwind` 兜底"解析运行器内部异常"；`parser_cancel`）。
**Why:** 前端只传插件 id 不传路径（防注入）；取消注册复用全局 cancel 表；值转换放 JS 避免 Rust 重写 JS 数字格式化。
**验证:** `cargo test -p lumelog-app plugins::` 17 pass（端到端：行→cells 顺序/number→"1"/对象列置空+一次性 warning、null 跳过计数、cancel 恰停 1 行、JS 抛错带行号、console.log 透传、按 id 定位/未知 id `plugin_not_found`）；`cargo test --workspace` 全绿 + `clippy -D warnings` 净。

### Task 3. 前端桥（`ipc.ts` + 错误码）
**Files:** Modify `app/frontend/src/ipc.ts`（`ParserColumn/ParserPluginInfo/ParserPluginsReply/ParserRow/ParserStats` + `parserPluginsList/parserRun/parserCancel`（双通道 + `onConsole` 照 canParse）；错误码 `plugin_not_found`/`plugin_bad_manifest` 进 `IpcErrorCode` 与中文表）；Modify `app/frontend/src/ipc.test.ts`（+2）。
**验证:** `npx tsc --noEmit` 净；`npx vitest run src/ipc.test.ts` 21 pass。

### Task 4. `ParserPanel`（新 `parserpanel.ts`）
**Files:** Create `app/frontend/src/parserpanel.ts`、`parserpanel.test.ts`（5）；Modify `app/frontend/src/styles.css`（`#parser-dock` 并入 `#can-dock` 的高度契约选择器）。
`RowStore`（纯数据累加器，同 FrameStore）+ `ParserPanel`：列模型由插件 `columns` 动态生成（首列固定「行号」）、自写虚拟滚动镜像 canpanel（`ROW_HEIGHT` + spacer + 可视窗 + rAF 合并重绘）、行点击回传 1-based 源行、`setStatus` 状态行；无过滤/导出/列显隐（spec §4）。CSS 复用 `can-*` 类，两表观感一致。
**Why:** canpanel 的列定义/过滤是 CAN 专用的，mf4-table 无虚拟化，均不可直接复用；取 canpanel 骨架裁剪是最小改动路径。
**验证:** `npx vitest run src/parserpanel.test.ts` 5 pass（列头动态渲染、批量 push 累积、行点击回传、状态行、destroy 后不再响应；rAF 合并用「等一个完整 rAF tick」的 flush 消除 jsdom 16ms 定时器抖动）+ `npx tsc --noEmit` 净。

### Task 5. dock 接线（`main.ts`）
**Files:** Modify `app/frontend/src/main.ts`（工具栏「解析」按钮；`buildParserDock()`（插件下拉 + 解析/停止 + 重载 + 清空 + 控制台区）；`toggleParserDock()`（与报文/测量 dock 三向互斥，收起即停跑）；`loadParserPlugins()`（按活动文档扩展名预选、错误汇总 toast + console.warn）；`applyParserColumns()` 切插件即重建 store/列；`onParserRunClick()`：parserToken 丢弃旧响应、onDone 出汇总文案；`appendParserConsole()` 200 行上限；handleClose 停跑）。
**Why:** 解析结果是一次性内存态，dock 隐藏/文档关闭都直接停跑，不做按文档缓存。
**验证:** `npx tsc --noEmit` 净；`npm test` 139 pass（21 文件）+ `npm run build` 通过。
**未验:** dock 实际交互（放示例插件解析、点行跳转）需 `npm run tauri dev` 人工过。

### Task 6. 文档收尾
**Files:** Modify `docs/features.md`（待做第 1 条注记更新：增量2 已交付、剩余 Wasm host 与表格过滤/导出增强）。
**验证:** 纯文档改动，未动代码，不涉及测试。

## 2026-10-30 — Plan 17 插件接口 增量1：声明式语法高亮插件（feat/plugin-syntax）

**依据：** spec `docs/specs/2026-10-30-plugin-syntax-design.md`；计划 `docs/plans/2026-10-30-plugin-syntax.md`。对应 `docs/features.md` 待做第 1 条（插件接口分三增量：声明式高亮 → QuickJS 数据解析 → Wasm host，本 plan 只做增量1）。

### Task 1. Rust 插件仓库（`plugins.rs` + `syntax_plugins_list`）
**Files:** Create `app/src-tauri/src/plugins.rs`（manifest 结构 `SyntaxPluginJson/SyntaxRuleJson`（serde camelCase + `deny_unknown_fields` 防字段拼错静默失效）、`validate()`（id/name/扩展名/关键词/lineComment 字符集与上限、tag 限 7 个枚举、规则 ≤32、文件 ≤256KB、目录 ≤64 个）、`load_syntax_plugins()`（文件名序、坏 JSON 单文件报错不阻塞、id 重复后到者跳过）、`plugins_dir()`、命令 `syntax_plugins_list`）；Modify `app/src-tauri/src/lib.rs`（mod + 注册）。
**Why:** 插件不执行任何代码，校验收在 Rust 侧（重逻辑原则）；正则编译校验放前端（JS `RegExp` 与 Rust `regex` 方言不同，见 Task 2）。
**验证:** `cargo test -p lumelog-app plugins::` 8 pass（合法 manifest、非法 tag、未知字段、坏 JSON 不阻塞其它、id 重复后文件名排序后到者跳过、extensions/keywords 上限、非 .json 忽略、目录缺失返回空）；`cargo test --workspace` 全绿 + `clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. 前端插件注册表（`language.ts` + `ipc.ts`）
**Files:** Modify `app/frontend/src/language.ts`（`type ModeId = ModeChoice | \`plugin:${string}\``、`pluginModeId()`、`registerPluginLanguages()`（整表替换，坏正则单条跳过并回报 warning）、`autoModeId()`（内置扩展名优先、插件兜底）、`syntaxModes()`（内置 21 项 + 插件）、`resolveLanguage` 收 `ModeId` 并先查插件表）、`app/frontend/src/ipc.ts`（`SyntaxPlugin/SyntaxPluginsReply` + `syntaxPluginsList()`）；Modify `app/frontend/src/language.test.ts`（+3）、`app/frontend/src/ipc.test.ts`（+1 typeof）。
**Why:** Rust 只验 shape，JS 正则方言（如 lookahead）由前端 `new RegExp(src, "y")` 编译把关；插件模式 id 带 `plugin:` 前缀，与内置 id 空间不相交，状态栏与 `applyMode` 无需特判。
**验证:** `npx vitest run src/language.test.ts` 10 pass（插件解析出 `LanguageSupport` 且可 parse、AUTO 内置优先不被劫持、坏正则跳过且 warning 含插件名、`syntaxModes` 内置在前插件在后且空重载后消失、未知 `plugin:x` → null）+ `tsc --noEmit` 净。

### Task 3. 接线（`statusbar.ts` + `editor.ts` + `main.ts`）
**Files:** Modify `app/frontend/src/statusbar.ts`（`SyntaxModeOption`、`setSyntaxModes()` 重建下拉且保住仍在列表中的当前选中、`onMode` 回调签名放宽为 `(mode: string) => void`）、`app/frontend/src/editor.ts`（`setMode(mode: ModeId | null)`、首语言走 `autoModeId(opts.ext)`）、`app/frontend/src/main.ts`（`initSyntaxPlugins()`：启动加载 + `pluginsInFlight` 合并连点 + 汇总 toast/console.warn，末尾 bootstrap 处 `void initSyntaxPlugins()`；`applyMode` 收 string 并在 AUTO 时走 `autoModeId`；命令面板新增「重载语法插件」palette-only 条目，不占 keymap 动作位）；Modify `app/frontend/src/statusbar.test.ts`（+1）。
**Why:** 插件加载晚于 `Statusbar` 构造，下拉必须可重建；重载只影响新开文档与手动切换，不重建已打开编辑器。
**验证:** `npx tsc --noEmit` 净；`npm test` 132 pass（20 文件；新增 statusbar 重建下拉/保选中/回传 `plugin:<id>`）+ `npm run build` 通过。

### Task 4. 文档收尾
**Files:** Modify `docs/features.md`（待做第 1 条加增量1 交付注记：manifest 路径、字段摘要、增量2/3 边界）。
**验证:** 纯文档改动，未动代码，不涉及测试。
**未验:** 插件实际高亮观感需 `npm run tauri dev` 放一个示例 JSON 人工过（自动化只覆盖到解析器挂载与下拉）。

## 2026-10-30 — Plan 16 编码扩展：EUC-JP / EUC-KR / KOI8-R / KOI8-U（feat/encoding-extension）

**依据：** spec `docs/specs/2026-10-30-encoding-extension-design.md`；计划 `docs/plans/2026-10-30-encoding-extension.md`。对应 `docs/features.md` 待做第 3 条（原文把 Big5、Shift-JIS 列为缺口是笔误，两者 v1 已交付）。

### Task 1. `EncodingLabel` 四标签 + 检测双 pass
**Files:** Modify `crates/lumelog-core/src/encoding/mod.rs`、`crates/lumelog-core/tests/encoding_proptest.rs`。
`EncodingLabel` 加 `EucJp/EucKr/Koi8R/Koi8U`（`as_str`/`from_label` 含 `EUCJP` 等无连字符别名/`encoding()` 映射到 `encoding_rs::EUC_JP|EUC_KR|KOI8_R|KOI8_U`）；`label_from_encoding` 加四个映射（含 `KOI8_U→Koi8U`——chardetng 对俄文一律报 KOI8-U，俄文字母在两变体码位相同，解码正确）；`detect()` 在带 `cn` hint 判定为 `Gbk|Gb18030` 时用同一 head 无 hint 复核，且只接受 `EucJp|EucKr`。proptest `label_pool` 补 4 项。
**Why:** 探针实测（`guess_assess`，1KB 样本）：EUC-KR/EUC-JP 带 `cn` hint 判成 GBK、无 hint 判对且 plausible；GBK/GB18030 中文样本无 hint 仍是 GBK——双 pass 不会翻转中文判定。KOI8 系 hint 判定即 KOI8-U，直接映射即可，不加则俄文永远兜底 GB18030。`bom_len`/`has_bom`/`IncrementalDecoder`/`encode_all` 零改动：四编码均无 BOM、无 U+FFFD 码点，走既有 legacy `?` 分支。
**验证:** `cargo test -p lumelog-core` 95 pass（新增 roundtrip×4、emoji→单字节 `?` 无 `&#` 引用、别名 6 组、EUC-KR/EUC-JP 检出、俄文检出 KOI8-U；既有 `detect_gbk_sample_is_chinese`/`detect_falls_back_when_result_not_in_label_set` 不回归）；`cargo test --workspace` 全绿（app 117 / can 23 / core lib 95 / proptest 8）；`cargo clippy --workspace --all-targets -- -D warnings` 净。检测判定过程曾以临时探针 `tests/encoding_detect_probe.rs` 验证，结论记录于 spec §1.1 后删除，不入仓。

### Task 2. 前端编码菜单 13 项
**Files:** Modify `app/frontend/src/encoding-menu.ts`（`ENCODINGS` 末尾追加 EUC-JP/EUC-KR/KOI8-R/KOI8-U，display = label）、`app/frontend/src/ipc.test.ts`（`encoding_menu_labels_match_spec` 断言 9 → 13 项）。
**Why:** 状态栏下拉、`changeEncoding` 链路都从 `ENCODINGS` 派生，加表即可全链路生效；label 直传 `EncodingLabel::from_label`（Rust），三个无连字符别名只做容错不进菜单。
**验证:** `npm test` 127 pass（20 文件，断言更新无新增用例）+ `npm run build` 通过；Rust 侧本轮无改动。

### Task 3. 文档收尾
**Files:** Modify `docs/specs/2026-10-24-lumelog-v1-design.md`（§5.1 支持集合补 4 项 + 检测补充说明）、`docs/features.md`（条目移入已交付，注明 Big5/Shift-JIS 原为笔误、UTF-32 不做）、`docs/test-checklist.md`（§2 冒烟补 EUC-KR/EUC-JP/KOI8 样例行）。
**验证:** 纯文档改动，未动代码，不涉及测试。

## 2026-10-30 — Plan 15 语法高亮语言扩展（feat/syntax-languages）

**依据：** spec `docs/specs/2026-10-30-syntax-languages-design.md`；计划 `docs/plans/2026-10-30-syntax-languages.md`。对应 `docs/features.md` 待做第 2 条。

### Task 1+2. 注册表 + 语言包（`language.ts`）
**Files:** Modify `app/frontend/package.json`/`package-lock.json`（新增 `@codemirror/lang-javascript|python|html|css|xml|markdown|sql|rust|java` 与 `@codemirror/legacy-modes`）、`app/frontend/src/language.ts`；Create `app/frontend/src/language.test.ts`（7）。
新增 `AVAILABLE_MODES`（21 项，id 沿用 auto/plain/log/ini/json/c）、`MODE_LABELS`、`EXT_MODES`（扩展名→id）、`modeIdForExt(ext)`（同步纯函数，未知 → null）、`resolveLanguage(mode)`（`import()` + `Map` 缓存 + `inFlight` 合并并发）；`log`/`ini` 仍走本地 `StreamLanguage` + `streamHighlight`，lezer 语言与 5 个 legacy 流模式都靠 `editor.ts` 已挂载的 `defaultHighlightStyle`（fallback）着色，故未新增 `HighlightStyle`。
**Why:** 原实现把模式 id 当扩展名用（`applyMode` 传 `mode` 给 `modeForExtension`），加语言就得让两个字符串集合保持一致；静态引入 9 个语法包会把首屏主 chunk 从 623KB 推到 1MB 量级，与轻量定位冲突。
**验证:** `npx vitest run src/language.test.ts` 7 pass（扩展名映射 39 组、`AVAILABLE_MODES` 除 auto/plain 外全部解析出 `LanguageSupport` 防注册表漂移、`plain/auto/null` → null、二次调用同一实例、`javascript` 与 `typescript` 用 `interface Foo { a: number }` 的 error 节点区分方言）。

### Task 3. `editor.ts` + `main.ts` 异步接线
**Files:** Modify `app/frontend/src/editor.ts`（`buildState` 改收已解析的 `LanguageSupport | null`；`openEditable` 先 `await resolveLanguage(modeIdForExt(opts.ext))`；`setMode(mode: ModeChoice | null)` 内部异步，`++modeToken` 守卫旧回包，`destroy()` 置 `destroyed` 后不再 dispatch）、`app/frontend/src/main.ts`（`applyMode`：`auto` → `modeIdForExt(extOf(path))`，`plain` → null，其余传 id）；Create `app/frontend/src/editor.test.ts`（3，`vi.mock("./ipc")`）。
**Why:** 动态加载让模式切换变异步，连切语法时先发的慢包必须输给后发的包；view 已销毁后 dispatch 会抛错。
**验证:** `editor.test.ts` 3 pass（按扩展名挂载 python；python→json 连切最终为 json、再切回 python；destroy 后回包的语言不生效）。

### Task 4. 状态栏显示名 + 收尾
**Files:** Modify `app/frontend/src/statusbar.ts`（`mkSelect(cls, labels, values?)` 支持显示名与取值分离，下拉用 `MODE_LABELS`，`onMode` 回传 id）、`app/frontend/src/statusbar.test.ts`（+1）、`docs/features.md`（语法条目移入已交付）。
**Why:** 20 种语言再靠 `toUpperCase()` 生成显示名会出现 `JAVASCRIPT` 这类文本；取值必须仍是模式 id。
**验证:** `tsc --noEmit` 净；`npm test` 127 pass（20 文件，基线 116/18）；`npm run build` 通过，主 chunk `dist/assets/index-D8No6Jyb.js` 506.9KB（基线 623.3KB，json/cpp 一并拆出），语言落在独立 chunk（legacy 模式为具名 `yaml/toml/shell/diff/powershell-*.js`）。Rust 侧本轮零改动（`git status` 只有 `app/frontend` 与 `docs`），`cargo test --workspace` / `clippy` 无回归面。
**未验:** 各语言实际着色效果需 `npm run tauri dev` 人工过一遍（jsdom 无排版，只验了解析器与挂载）。

## 2026-10-26 — docs：定位改为 Notepad++ 替代编辑器

**Files:** Modify `docs/claude.md`。
**Why:** 定位表述更新：由“下一代日志与 CAN 报文查看器”改为“跨平台开源 Notepad++ 替代编辑器”——保留 Notepad++ 的操作习惯、宏能力与文本体验，原生内置工控大日志、多编码、DBC/CAN 报文解析模块，面向嵌入式、HIL 测试工程师及普通开发者；删除简介引言行，定位只在「项目定位」一节保留一处。
**验证:** 纯文档措辞修改，未动代码，不涉及测试。

## 2026-10-26 — docs：立项表述改为对标超越 Notepad++

**Files:** Modify `docs/claude.md`。
**Why:** 定位表述按项目方口径替换：不是“另一个 Notepad++”，而是面向工控和嵌入式测试的下一代日志与 CAN 报文查看器，通用编辑能力对标 Notepad++，大日志、工控编码、DBC 解析、跨平台超越之；简介行同步。原“通用文件编辑查看器”句式废止，功能清单指针不变（features.md 已单列）。
**验证:** 纯文档措辞修改，未动代码，不涉及测试。

## 2026-10-26 — docs：插件接口条目补充冷门语言解析要求

**Files:** Modify `docs/features.md`。
**Why:** 待做的插件接口条目原句只写“支持用户扩展解析器”，未覆盖冷门语言场景；补明冷门编程语言的高亮/解析与冷门日志、报文格式都应能经插件补入，不改主程序。
**验证:** 纯文档措辞修改，未动代码，不涉及测试。

## 2026-10-26 — docs：定位改通用文件编辑查看器，功能清单拆到 features.md

**Files:** Modify `docs/claude.md`；Create `docs/features.md`。
**Why:** 产品定位从“工业调试专用轻量编辑器”改为“通用文件编辑查看器”，新增 PDF/PPT/docx/xlsx 等常见文档格式查看与导出的规划条目；`claude.md` 原规划功能清单（30 余行）整体迁到 `docs/features.md`（按已交付/待做分节，`↳` 交付细节原样保留），`claude.md` 只留指针，正文收敛为定位/痛点/技术栈/同类差异/Git 约定。
**验证:** 通读两文件确认清单内容无删改、`[features.md](features.md)` 相对链接指向存在文件；纯文档改动，未动代码，不涉及测试。

## 2026-10-26 — Plan 14 Roadmap MF4 波形（增量2，feat/roadmap-mf4-chart）

**依据：** spec `docs/specs/2026-10-26-roadmap-mf4-chart-design.md`；计划 `docs/plans/2026-10-26-roadmap-mf4-chart.md`。

### Task 1+2. `mf4_series` 桶化 + 命令 + IPC
**Files:** Modify `app/src-tauri/src/mf4.rs`（`MAX_SERIES=8`/`MAX_BUCKETS=4000`；`Mf4SeriesJson{has_time_axis,from_sec,to_sec,bucket_sec,times,series}`、`Mf4SeriesEntryJson{index,name,unit,degraded,min,max,first,last}`（均 `Vec<Option<f64>>`）；`series()`：同 `records` 规则（同数据组 + `is_time_channel()`），文本/未知类型→`invalid_argument`；窗口未给时用主通道首末样本解析；`aligned_signal_chunks(&[master]+channels, 65536)` 逐块取同下标值，桶号 `((t-from)/bucket_sec).floor().clamp(0,n-1)`，逐桶累积 min/max/first/last，空桶 `None`；全 `null` + `has_time_axis=false` 的无时间轴路径）；`commands.rs`/`lib.rs`（`mf4_series` 命令，`buckets` 缺省 2000）；`ipc.ts`/`ipc.test.ts`（`Mf4Series/Mf4SeriesEntry` + `mf4Series`，typeof 8）。
**Why:** 波形必须保尖峰且不让整信号进前端；`aligned_signal_chunks` 提供同下标对齐，比逐通道重扫稳定；假定“同组等采样”已在注释写入（混采样留后续 `Raster`）。
**验证:** `cargo test -p lumelog-app mf4::` 12 pass（新增桶数/包络/first-last/空桶/尖峰 999 保留/跨组与文本拒绝）；`cargo test --workspace` app 117 / core 89 / can 23；`clippy --workspace --all-targets -- -D warnings` 净；`npm test` 103 + `run build` 通过。

### Task 3. 波形数学（`mf4-chart.ts` 纯函数）
**Files:** Create `app/frontend/src/mf4-chart.ts`（`clampWindow`（全范围/最小窗宽 `fullSpan/1e6` 或 `1e-6`）、`zoomAt`（锚点时间不变）、`panBy`（两端夹紧）、`bucketIndex`（`t==end` 归末桶、零宽窗口归 0）、`nearestBucket`（跳空桶，全空返回 -1）、`xOf`、`yOf`（归一化；min==max 落中线、NaN→NaN））、`mf4-chart.test.ts`（6）。
**Why:** 交互手感靠窗口数学，先以纯函数钉住（jsdom 无真像素，像素级留给手工验）。
**验证:** `npm test` 109 pass（17 文件）+ `run build` 通过。

### Task 4. `Mf4Chart`（双层 canvas + 交互）
**Files:** Modify `app/frontend/src/mf4-chart.ts`（`Mf4Chart`：base + overlay 两张 canvas、tooltip `div`；`ResizeObserver` + DPR（`setTransform` 只设一次）、`requestAnimationFrame` 合并重绘；底图网格/时间刻度/每序列 min–max 竖线 + 桶间细连线（10 色、归一化）；工具条层级：`setData/setWindow/setBusy/onWindowChange/destroy`；wheel（`passive:false`、1.25^…、光标为锚点）、pointer 拖拽（`setPointerCapture`）、dblclick 复位、hover 十字线 + tooltip（`nearestBucket` 的首值）；`getContext` 为空时安全降级（不抛错、只回调））、`styles.css`（`.mf4-chart*`：相对布局、叠层 canvas、tooltip；`mf4-chart.dom.test.ts`（3：双层与尺寸、60ms 节流只触发一次 + dblclick 复位、destroy 后不再响应）。
**Why:** hover 高频重绘只碰 overlay；DPR 只 `setTransform` 一次避免累积缩放；jsdom 无 canvas 实现时保证交互测试仍可跑。
**验证:** `npm test` 112 pass（18 文件）+ `run build` 通过。

### Task 5. dock tab + `main.ts` 注入
**Files:** Modify `mf4-ui.ts`（「表格 / 波形」tab；`hasTimeAxis===false` 时波形 disabled；波形模式只允许数值通道且上限 8，切回表格恢复 32；`setSeries()` 记住全范围并重置窗口；图表窗口文案 + 「应用到表格」（写入起/止并重查）+ 「复位」；`emitSeries()` 在无窗口时发 `null` 窗口让后端自行解析全范围；`destroy()` 释放图表监听）、`mf4-ui.test.ts`（+2：切 tab 发 `onSeriesQuery`/文本通道禁用/应用到表格后 `onQuery` 窗口一致；无时间轴 tab disabled）、`main.ts`（`mf4Series` 注入 + `mf4SeriesToken` 丢弃旧响应 + `closeMf4` 递增 token 并 `destroy()`）、`ipc.ts`（`onSeriesQuery` 允许 `null` 窗口）。
**Why:** 波形窗口独立（缩放不惊动分页），仅在「应用到表格」时同步；首帧无窗口时由后端解析全范围，避免前端猜 0/0。
**验证:** `npm test` 114 pass（18 文件）+ `run build` 通过（49 modules）。

### 终审修复波（0 Critical / 5 Important / 5 Minor）
**Files:** `mf4-chart.ts`（**I1** `setData` 不再重定义 `full`/重置窗口：首帧才定全范围，「响应只换数据」——修正首次缩放后无法再缩小/平移/双击复位；`setFullRange` 独立；底图按 `data.from/from.to` 裁剪并把 `min/max` 均缺的桶断线（不再画成`lo/hi` 满幅假尖峰）；**I3** 滚轮方向改为“向上=放大”（`1.25^(deltaY/100)`）；**I2 配套** 新增 `pointercancel`/`lostpointercapture` 复位拖拽）；`mf4-ui.ts`（**I2** 切波形时把文本/未知/时间主通道从选择中剔掉并重新渲染，`emitSeries` 再次过滤防混选；状态行在波形模式显示 `已选 N/8`；tab 移到工具栏上方，两种模式不跳动）；`mf4.rs`（**I4** 仅在 `from/to` 缺一才扫主通道首末；**I5** 主通道与选择锁定到同一 `channel_group_index`（对齐假定与注释一致）；**I6** 窗口倒置/空 → 返回空桶而非虚构 span）；`styles.css`（`#mf4-dock{overflow:hidden}`、`.mf4-chart(-host){min-height:0}`）。新增前端测 2（缩放响应不改变全范围 + dblclick 仍回全范围；表格选文本通道→切波形自动剔除），Rust 12 测不回归。
**Why:** I1 是导航性失效（只能单向放大）；缺值桶会被画成满幅假噪声；混选文本会令整次波形请求 `invalid_argument`。
**Parked:** 图例/点击隐藏序列、波形页的 `⚠` 与“无样本”文案、tooltip 用桶首值而标题是光标时刻（最多差一桶）、`buckets` 固定 2000 而非按像素宽、resize 后不重采样。
**验证:** `cargo test -p lumelog-app mf4::` 12 pass + `clippy --workspace --all-targets -- -D warnings` 净；`npm test` 115 pass（18 文件）+ `run build` 通过。

### Parked 清理（波形 5 项）
**Files:** `app/frontend/src/mf4-chart.ts`（**M1** 图例：每序列颜色点 + 名称，点击显隐（`hidden` 集合、断线重绘）；`degraded` 序列前缀 `⚠` 与 tooltip 说明；**M2** 底图在“无可见有限值”时居中显示「无可绘制数据」（全 `degraded`）或「该区间无样本」；**M3** tooltip 标题改为**桶时间**（与实际取值 `first[b]` 同源，不再“光标时刻 vs 桶首值”错位）；隐藏序列不进 tooltip；**M4/M5** 新增 `onResize`（宽度变化 >10% 才触发）、`destroy` 清防抖定时器）；`mf4-ui.ts`（`seriesBuckets()` = `clamp(宽 × dpr × 2, 200, 4000)`；`queueSeries()` 150ms 防抖用于 resize/tab 切换；`destroy` 清定时器）；`styles.css`（`.mf4-chart-legend*`、色点、隐藏态划线）。
**Why:** 图例是 spec §4 明确项；`⚠`/「无样本」是 spec §5 要求的状态面；tooltip 时间必须与取值同源；桶数按像素宽才能兼顾清晰度与体积；窗口缩放后旧桶宽已失真。
**验证:** `npm test` 116 pass（18 文件，`mf4-chart.dom` +1 图例显隐、`mf4-ui` 增加 buckets 区间断言）+ `run build` 通过；Rust 侧本轮无改动（mf4 12 测 + clippy 上轮已验证）。

## 2026-10-26 — Plan 13 Roadmap MF4 测量数据查看器（feat/roadmap-mf4-viewer）

**依据：** spec `docs/specs/2026-10-26-roadmap-mf4-viewer-design.md`；计划 `docs/plans/2026-10-26-roadmap-mf4-viewer.md`（增量1：元数据 + 通道 + 分页记录表 + CSV 导出；波形为增量2）。

### Task 1. MSRV 1.89 + `falcon_mdf` + MF4 会话/通道
**Files:** Modify `Cargo.toml`/`app/src-tauri/Cargo.toml`（`rust-version 1.87→1.89`；`falcon_mdf = { version = "0.7", default-features = false, features = ["mmap"] }`）、`Cargo.lock`、`.github/workflows/ci.yml`（工具链注释）；Create `app/src-tauri/src/mf4.rs`（`Mf4Sessions`（id→会话，上限 4）、`open_session/close_session/list_channels`、`Mf4InfoJson/Mf4ChannelJson/Mf4ChannelsPage/Mf4Kind`、错误分类 `mf4_not_mf4/mf4_encrypted/mf4_unsupported/io`、`kind_of` 按 `data_type` Debug 字串判定）、`commands.rs`（3 个 `#[tauri::command]`）、`lib.rs`（`mod mf4` + `manage` + 注册）；`MAX_COLUMNS/MAX_LIMIT/session.file/path` 临时 `#[allow(dead_code)]`（T2/T3 使用后剥）。
**Why:** MF4 不能走文本/行索引链路 → 独立会话 + dock；`falcon_mdf` 类型只出现在 `mf4.rs`（可换库）；只开 `mmap` 避免 rayon/arrow 依赖面；打开失败一律归为结构错误（非真 I/O），避免把“不是 MF4”误报为 io。
**验证:** `cargo test -p lumelog-app mf4::` 3 pass（夹具用 `Mf4Writer` 现写 MF4：计数/主通道/名称、大小写不敏感搜索+分页+越界空页、非 MF4 → `mf4_not_mf4`、会话上限 4 → `invalid_argument`、close 幂等、未知会话 `unknown_mf4`）；`cargo test --workspace`（app 108 / core 89 / can 23）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. `mf4_records`（时间窗 + 分页 + 单元格映射）
**Files:** Modify `app/src-tauri/src/mf4.rs`（`select_rows` 流式主通道得 `(样行, 毫秒)` 对并计数 total（降序就地反转，再 skip/take）；`cells_for_rows` 逐块只取本页行下标（内存与页大小成正比）；`cell_of` 映射数值/文本变体，失效样本与读失败→`Null`，整列不可读→`degraded`；MDF 把 bool 存成整数，按 `kind_of` 回报 `Bool`；`records` 校验选择非空/≤32 列/limit≤1000/from≤to/排序仅 timeAsc|timeDesc）；`commands.rs` + `lib.rs`（`mf4_records` 命令与注册）；`path` 字段保留 `#[allow(dead_code)]`（T3 导出使用）。
**Why:** spec §3/§5：不能把整信号物化到内存才能撑住大文件；`total_rows` 需要全窗口计数，因此只对时间轴做一遗扫描（页数据按块取）；排序语义固定为时间跳页、列仅本页（列排序需物化，本增量不做）。
**验证:** `cargo test -p lumelog-app mf4::` 5 pass（新增窗口裁剪/分页与 total/timeDesc 反向/列顺序按选择/失效样本 Null/六类参数拒绝）；`cargo test --workspace` app 110 全绿；`cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 3. `mf4_summary` + CSV 导出 + 命令注册
**Files:** Modify `app/src-tauri/src/mf4.rs`（`Mf4SummaryJson`/`Mf4GroupJson`（按 `channel_group_index` 聚合）/`Mf4ExportProgress`/`Mf4ExportStats`；`summary()`（version/path/comment/计数/组聚合/events+attachments 数量）；`export_csv()`（500 行/批，复用 `cells_for_rows` 与表格同一映射；`timeMs` 头 + `名 (单位)` 头；文本引号加倍；取消保前缀；tmp→rename；进度每 5 万行）；`csv_cell/csv_header`）；`commands.rs`（`mf4_summary`、`mf4_export_csv`（跨 `Mf4Sessions`+`AppDocs` 两托管态，worker 内取会话、`begin_search`/`end_search`、`catch_unwind` 仍需 `on_done`）、`mf4_export_cancel`）；`lib.rs` 注册；新增 3 测（summary 计数/组、导出与表格一致+引号转义、空选择与取消前缀）。
**Why:** 导出与表格必须同源映射（都走 `cells_for_rows`），否则两边会漂移；取消仍转成可读前缀（tmp→rename）。
**偏差（记录）:** `falcon_mdf` 的 `Event`/`Attachment` 字段未深入封装，summary 先只给 events/attachments 的数量，事件明细留后续；列排序仅 timeAsc/timeDesc（列序在 UI 本页内做）。
**验证:** `cargo test -p lumelog-app mf4::` 8 pass（+3）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 4. 前端 IPC（MF4）
**Files:** Modify `app/frontend/src/ipc.ts`（`Mf4Kind/Mf4Info/Mf4Channel/Mf4ChannelsPage/Mf4Cell/Mf4Column/Mf4Rows/Mf4Summary/Mf4ExportStats` + `mf4Open/Close/Channels/Summary/Records/ExportCsv/ExportCancel`）；`ipc.test.ts`（+1 typeof 7）。
**Why:** 单元格改为 `#[serde(untagged)]`（`number|string|boolean|null`），前端零解包；Rust `Mf4CellJson` 同步改为 untagged（原 camelCase 会变 `{number:10}`，已在 T4 一并修正）。
**验证:** `npm test` 95 pass（ipc 17→18）+ `run build` tsc 通过。

### Task 5+6. MF4 dock（表格 + 通道面板 + 分页/时间窗/导出）+ main 接线
**Files:** Create `app/frontend/src/mf4-table.ts`（`cellText`：null→`—`/bool→`✓`/浮点修剪；表头带单位，`degraded` 加 `⚠`+tooltip；**列排序仅本页**、点击切换升降；页内直接渲染，不分页内部虚拟化）、`mf4-ui.ts`（`Mf4View`：通道搜索 150ms 防抖、复选上限 32、时间窗校验（起>止拒）、排序/每页 100/500/1000、上一页/下一页按 `totalRows` 禁启、导出入参仅选列+窗口、回调注入）、`mf4-table.test.ts`（3）、`mf4-ui.test.ts`（4）；Modify `styles.css`（`.mf4-*`）、`main.ts`（工具栏“测量”、面板“测量数据…”、`#mf4-dock`、`mf4Open/mf4Channels/mf4Summary` 并行、`runMf4Query` 带 token 丢弃旧响应、导出走 `save()`+`mf4ExportCsv` 进度/完成、关闭释放会话、与 CAN dock 双向互斥）。
**Why:** 一页 ≤1000 行，直接渲染比自写虚拟化更可验证（jsdom 与真实行为一致）；列排序只在本页内（后端只做时间序跳页）避免物化整窗。
**偏差/Parked:** dock 未内置“取消导出”按钮（`mf4_export_cancel` 已有，UI 仅可在完成后解除）；列选择上限/分页默认值与 spec 一致；会话多开（>1）UI 仅保留最后一个（后端支持 ≤4，UI 先简化为单会话）。
**验证:** `npm test` 102 pass（16 文件）+ `run build` tsc 通过（48 modules）。

### 终审修复波（全分支审查：1 Critical / 6 Important / 6 Minor）
**Files:** `app/src-tauri/src/mf4.rs`（**C1** `Mf4ChannelJson` 增 `dataGroup`；`records`/`export_csv` 改为“同一 `data_group_index` + `is_time_channel()`”取时间主通道，跨数据组选择直接 `invalid_argument`；**I2** 降序页改为先升序取单元格再按 `slot_of` 回排，并在 `select_rows` 用 `last_needed = total - start` 作为扫描终点（避免跨分块下溢/尾部空值）；**I3** `select_rows` 改两遍流式（第一遍只计数、第二遍用 `HashMap<position, slot>` 只收本页），无时间轴用 `signal_chunks` 累加长度，不再整信号入内存；**I4** 导出先快照 `Arc<Mutex<Mf4File>>` 并 `drop(session 锁)`，长写入不再阻塞表格/概览）；`app/frontend/src/mf4-ui.ts`（`query()` 增加 `busy` 短路；“已选 N/32”只在数量变化时覆盖状态区，不再掩盖“读取中/导出 N 行”）；`main.ts`（`mf4Opening` 防重入；打开后 `channels/summary` 失败时 `mf4Close(opened)` 回收会话槽；超 2000 通道时状态区提示“仅加载前 N，请用搜索缩小范围”）；`styles.css`（**I5** `#mf4-dock` 补 `flex:0 0 auto;max-height:55%;min-height:0;display:flex;flex-direction:column`，`.mf4-view` 改 `flex:1 1 auto` 去掉 `height:100%`，表格/通道列重新可滚动）；新增回归测（两个数据组 → 跨组选择 `invalid_argument`、单组仍播 3 行）。
**Why:** C1/I2 会静默给出错误数据；I3 在百万样本级文件上每翻页重整时间窗；I5 导致页只能看到视口内几十行。
**Parked:** Minor 的 `Bytes/Complex → degraded`、导出 UI 取消按钮、`summary` 组合并同号组、无时间轴表头/行数一致性、跨分块降序/无时间轴/`busy` 点复选框等测试（详见 `docs/reviews/2026-10-26-mf4-review-findings.md`）。
**验证:** `cargo test -p lumelog-app mf4::` 9 pass；`cargo test --workspace`（app 114 / core 89 / can 23）、`cargo clippy --workspace --all-targets -- -D warnings` 净；`npm test` 102 pass；`run build` 通过。

### Parked 清理（终审 Minor 全部消化）
**Files:** `app/src-tauri/src/mf4.rs`（**M1** `cell_of` 返回 `Option`，`Bytes/VarBytes/Complex/Array` 等无单元格类型时 `cells_for_rows` 置 `degraded=true`（整列 `—` + `⚠`）；**M3** `Mf4GroupJson` 增 `dataGroup`，`summary` 以 `(data_group, group)` 为键并按序排序；**M4** 无时间轴导出改以“文件第一个通道”为行数基准（与表格一致），CSV 表头切为 `index`；新增 1 测（VLSD bytes → `degraded` + 全 `null`））；`ipc.ts`（`Mf4Summary.groups` 增 `dataGroup`）；`mf4-ui.ts`（工具栏新增「取消导出」按钮，`setExporting` 才武装；`summary` 类型同步 `dataGroup`）；`main.ts`（记录 `mf4ExportReq`，`onDone`/错误/`closeMf4` 都会清并/或发 `mf4ExportCancel`；新增 1 jsdom 测：`busy` 时不发查询 + 取消按钮只在导出时可用）。
**Why:** 无单元格类型的列原先整列空且无提示；导出与表格在无时间轴文件上可能行数不一致；取消导出是 spec §4 明确项。
**剩余（需真实样本/大夹具，单独立项）:** 跨 4 MiB 分块降序回归、无时间轴夹具、>`2000` 通道搜索走后端分页。
**验证:** `cargo test -p lumelog-app mf4::` 10 pass，`cargo clippy --workspace --all-targets -- -D warnings` 净；`npm test` 103 pass（16 文件）+ `run build` 通过。

## 2026-10-25 — Plan 12 Roadmap QuickJS 脚本引擎（feat/roadmap-script）

**依据：** spec `docs/specs/2026-10-25-roadmap-script-design.md`；计划 `docs/plans/2026-10-25-roadmap-script.md`（Roadmap：脚本管理器 + 逐行变换 + 控制台）。

### Task 1. MSRV 1.87 + `rquickjs` + 脚本存储/工具
**Files:** Modify `Cargo.toml`/`app/src-tauri/Cargo.toml`（`rust-version 1.79→1.87`、`rquickjs = "0.14"`；QuickJS C 经 cc 编译成功）、`Cargo.lock`；Create `app/src-tauri/src/script.rs`（`ScriptEntry/Console/Progress/Stats`、名字校验 `^[A-Za-z0-9_-]{1,64}\.js$`、`scripts/` list/read/write/delete（tmp→rename）、有界控制台 200×4096）；Modify `lib.rs`（`mod script`）、`commands.rs`（`config_path` 提升 `pub(crate)`）、`crates/lumelog-can/src/source/mod.rs`（MSRV 1.87 使 clippy 新增 `manual_is_multiple_of` → `is_multiple_of`）。
**Why:** 沙箱引擎与脚本存储都在 app 侧，不污染 core；脚本名只允许安全字符防目录穿越；保存原子化。MSRV 提升是 rquickjs 0.14 的硬要求（当前工具链 1.99）。
**验证:** `cargo test -p lumelog-app script::` 3 pass（名字 8 类非法/合法、存储 roundtrip+无 tmp 残留、控制台单条截断+200 条后仅一条“已截断”）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. `run_script` QuickJS 运行器
**Files:** Modify `app/src-tauri/src/script.rs`（`Runtime` 64MiB/1MiB 栈 + interrupt（取消或 300s）；console shim 在 JS 侧 `JSON.stringify` 后回传；eval 一次→`onLine`；`DocLines` 逐行、三态返回、ctx `{lineNumber,index,path}`；输出 UTF-8/LF、4GiB 上限；tmp→rename（脚本错误保留前缀；I/O 错误删 tmp）；超时/取消/错误区分）；新增 8 测。
**Why:** spec §2/§3；只有 `DocLines` 分块读取才能保证 GB 级恒定内存；JS 侧格式化避免复杂值封送；`cancelled` 与“超时/脚本错误”分开上报。
**验证:** `cargo test -p lumelog-app script::` 11 pass（三态/行号/抛错前缀/缺 onLine/非法返回/UTF-8/console 三级别+对象 JSON/无 tmp 残留）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 3. 脚本命令 + 注册
**Files:** Modify `app/src-tauri/src/commands.rs`（`same_path`（canonicalize）；`script_list/read/write/delete`；`script_run`（doc 存在/目标≠源→`invalid_argument`；`begin_search`+`spawn_blocking`+`run_script`，console/progress/done 三 Channel）；`script_cancel`；测试 `same_path`）；`lib.rs`（注册 6 命令）；`script.rs`（除模块 allow；`RunStop::Io` 真正使用：写盘失败删 tmp 并返回错误）；新增 `stats_camel_case` 测试。
**Why:** 目标与源同路径会覆盖正在读的文档，prologue 拒绝；取消复用通用 registry；DTO camelCase 直接由 script 类型序列化。
**验证:** `cargo test -p lumelog-app script` 13 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 4. 前端 IPC（脚本）
**Files:** Modify `app/frontend/src/ipc.ts`（`ScriptEntry/Console/Progress/Stats` + `scriptList/Read/Write/Delete/Run/Cancel`，Run 三 Channel）；`ipc.test.ts`（+1 typeof 6 个）。
**Why:** `script-ui` 不直接依赖 ipc，由 main 注入回调；与现有双/三 Channel 包装形状一致。
**验证:** `npm test` 90 pass（ipc 16→17）+ `run build` tsc 通过。

### Task 5. `script-ui.ts` 脚本管理器模态
**Files:** Create `app/frontend/src/script-ui.ts`（列表/新建模板/删除/保存/textarea+Tab/控制台/运行+取消/状态行；未保存确认；运行中锁编辑；`inert` 背景）；`script-ui.test.ts`（4 个 jsdom：列表选中读取、非法名+新建模板、保存调用、无文档禁用+运行流控制台）；`styles.css`（`.script-*`）。
**Why:** 回调注入使模态不依赖 ipc、可 jsdom 测；名字规则与服务端一致；运行中禁止切脚本/编辑。
**验证:** `npm test` 94 pass（14 文件，script-ui 4）+ `run build` tsc 通过。

### Task 6. `main.ts` 脚本接线
**Files:** Modify `app/frontend/src/main.ts`（`scriptModalOpen`与快捷键短路；工具栏“脚本”+面板“脚本…”；`openScriptManager` 注入 list/read/write/remove/chooseTarget(save 默认 `<doc基名>.out.txt`)/run(解析当前 docId)/cancel/confirm(ask)；与 keymap 模态互斥）。
**Why:** spec §4；模态保持纯净（仅回调），文档不存在时运行 reject；两模态不能同时抢键盘/inert。
**验证:** `run build` tsc 通过（46 modules）+ `npm test` 94 pass。

### 终审修复波（CodeReview 全分支 0 Critical / 5 Important / 10 Minor）
**Files:** `script.rs`（**I1** 最终 `writer.flush()` 错误不再被吞 → 删 tmp 并报“写入输出文件失败”，避免静默丢尾；**I2** 新增 `RunStop::Cancelled`，`onLine` 调用失败时先判 `cancel()`/超时，避免“已取消/300s 超时”退化为 `interrupted` 错；**I3** `const/let onLine = () => …` 现代写法可用（global lexical binding 不在 globalThis，补一次求值）；**I5** `read_script_in` 1 MiB 上限 + 剥 UTF-8 BOM + `from_utf8_lossy`（外部编辑器存 ANSI/GBK 不再直接失败）；输出 tmp 名加纳秒防碰撞）；`commands.rs`（**I4** `run_script` 包 `catch_unwind(AssertUnwindSafe)`，panic 时仍发 `on_done` 并 `end_search`）；`script-ui.ts`（**M1** 删除重复 `box.append`；**M2** 列表补修改时间；**M3** Esc 关闭 + 初始聚焦关闭钮，监听器在 close 里摘除）；`main.ts`（**M10** `openScriptModal` 抛错时回滚 `scriptModalOpen`，否则全局快捷键永久失效）；新增 2 测（const 箭头函数、BOM/非 UTF-8 读取）。
**Why:** I1/I2/I4 均为低概率但后果不可恢复（静默丢数据 / 取消语义丢失 / 模态永久锁死）；I3/I5 直接影响可用性（现代写法与中文 Windows 记事本）。
**Parked（本次未修，已记录）：** M4 模态 `String(e)` 未全走 `.zh`；M5 测目录用 PID 命名（改用 tempfile）；M7 返回串内含 `\n` 不归一（文档语义：一行可拆多行）；M8 Windows 保留设备名黑名单；三平台 CI 矩阵需开 PR 验证 `rquickjs-sys` 在 macOS/Linux 的 cc 编译。
**验证:** `cargo test -p lumelog-app script::` 14 pass、`cargo test --workspace`（app 103/core 89）、`cargo clippy --workspace --all-targets -- -D warnings` 净、`npm test` 94 pass、`run build` 通过。

## 2026-10-25 — Plan 11 Roadmap BLF 报文源（feat/roadmap-blf）

**依据：** spec `docs/specs/2026-10-25-roadmap-blf-design.md`；计划 `docs/plans/2026-10-25-roadmap-blf.md`（Roadmap：Vector BLF，CAN/CAN-FD + zlib 容器，直接进 CanPanel，支持导出）。

### 终审修复波（CodeReview 全分支 1 Critical / 4 Important / 6 Minor）
**Files:** `blf.rs`（**C1**：classic `dlc` 钳到 8（未信任输入不得穿透到 `frame_json` 的 `data[..dlc]`）；**I2**：容器末尾 1–3 字节零填充不再当作残缺对象（EOF 误报截断）；**I3**：FD64 `ext_data_offset` 边界补回 `ext_len`（v1/v2 各差 16/24B，会误读扩展数据）；**I4**：`pending` 先出队再报错（容器内出错前的帧保留，spec §5）；**I5**：tail 上限只检查残留本身（不再误拒 >64MiB 合法容器）；**M1**：EOF/损坏 zlib → `source_format`；**M2**：channel u16→u8 钳位；**M3**：SYSTEMTIME 月日/闰秒校验；新增 9 测（dlc 钳位、86、v2 头、padding EOF、错误前帧、FD64 ext、无基准时间、坏 zlib、非法日期））；`dto.rs`（**C1 防御**：`frame_json` 的 `n = min(dlc, data.len())`）；spec 同步（FD64 边界、DIR 丢弃说明、`lineNumber`=帧序号）。
**Why:** Critical 使一个字节即可 panic 并让解析/导出 UI 永久卡死；I2/I3/I4 分别影响合法文件判定、FD64 数据正确性与“已解析帧丢失”；I5 与解压上限设计自相矛盾。
**验证:** `cargo test -p lumelog-can blf::` 19 pass + `cargo test -p lumelog-app` 90 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净。
**Parks（Minor，推迟）：** M4 容器仍整段解压/复制（已有 256MiB 上限，逐块流式留待后续）；M5 `BlfStats.error` 仍透出英文 `Display`（与文本源错误码体系统一留待后续）。
**定向复审补充（W1/S1/S2）：** I2/I3 的新测原本未真正越过边界（夹具恒 136B/valid=3 新旧同值）→ 改为 75B 对象带 3B 填充、valid=8 + 0xEE 扩展字节（修复前必红）；spec 补“容器末尾 <16B 全零=填充丢弃”规则；`open` 头部扩展截断也映射为 `source_format`。

### Task 1. core `lumelog-can/src/blf.rs`
**Files:** Create `crates/lumelog-can/src/blf.rs`（`BlfSource: FrameSource`；`LOGG` 头/`SYSTEMTIME`、`LOG_CONTAINER`（无压缩/zlib2、256MiB 上限）、v1/v2 对象、类型 1/86/100/101、跨容器 tail、`take_error`、Hinnant 日历、10µs/1ns）；Modify `lib.rs`（`pub mod blf` + `pub use BlfSource`）、`Cargo.toml`/`Cargo.lock`（`flate2 = "1"`）；spec 同步 FD64 data 偏移（payload@40，ext 边界 `ext-(16+ext_len+40)`）。
**Why:** 与项目自带 candump/ASC 解析一致、可行性可控；不依赖第三方 BLF crate。FD64 首版按参照实现 `cursor+40` 偏移会错 16B（测试捕获：数据从第 17 字节开始）→ 按真实 40B 结构改为 payload@40。
**验证:** `cargo test -p lumelog-can blf::` 10 pass（经典字段/时间 1.5s、ext/RTR/channel、FD100 dlc 9→12 + edl/brs/esi、FD64 64B、zlib 等价、跨容器一帧、10µs、未知对象 skipped、坏 magic/截断）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。另加护栏：跨容器 partial tail > 64MiB 直接报错（不无界增长）。

### Task 2. 抽取 `export_frames`（行为不变）
**Files:** Modify `app/src-tauri/src/can_export.rs`（新增 `export_frames(src:&mut dyn FrameSource, ...)`，把表头/列/循环/统计原样搬移；`export_can` 仅建 `DocLines`+`build_frame_source` 后调用它）。
**Why:** BLF 无 `DocLines`，需与文本源共用帧→行/过滤/取消/统计逻辑；行为与签名不变。
**验证:** `cargo test -p lumelog-app can_export::` 20 pass（既有断言零改动）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 3. `can_parse_blf` + `can_export_blf_csv/jsonl`
**Files:** Modify `app/src-tauri/src/commands.rs`（三个命令 + `run_blf_export` 骨架；`BlfSource::open` 在 prologue 同步校验，坏文件直接 reject；解析复用 `parse_frames`，导出复用 `export_frames`；`take_error` 写 `BlfStatsJson.error` / 置 `errored`；取消复用 `can_cancel`）；`dto.rs`（`BlfStatsJson` + camelCase 测试）；`lib.rs`（注册）。
**Why:** spec §3；无源文档，BLF 帧仍走同一批处理/过滤/取消链路；大文件不整文件载入。
**验证:** `cargo test -p lumelog-app` 90 pass（+1 DTO）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 4. 前端 IPC（BLF）
**Files:** Modify `app/frontend/src/ipc.ts`（`BlfStats`、`canParseBlf`、`exportBlfCsv/Jsonl`）；`ipc.test.ts`（+1 typeof）。
**Why:** spec §4；导出包装用 `path` 而非 `docId`，其余形状与现有 CAN 包装一致（双 Channel）。
**验证:** `npm test` 89 pass（ipc 15→16）+ `run build` tsc 通过。

### Task 5. `main.ts` BLF 视图
**Files:** Modify `app/frontend/src/main.ts`（工具栏“打开 BLF…”；`BLF_KEY=-2`+`blfView`；`openBlfFile/startBlfParse`（重置 store、同步过滤器、`canParseBlf` 流式推入、统计/错误 toast、停止复用 `can_cancel`）；`switchCanView`/`applyFilterFromInputs` 按 BLF 视图键；行激活提示无源文本；切标签退出 BLF；导出按视图走 `exportBlf*`，默认名取 BLF 基名；解析按钮文案随视图切换）。
**Why:** spec §4；复用 CanPanel/FrameStore/过滤器，不新增视图组件；坏文件 catch 后回到文档视图。
**验证:** `run build` tsc 通过 + `npm test` 89 pass（DOM 交互留 GUI 手工）。

## 2026-10-25 — Plan 10 Roadmap tail 跟随（feat/roadmap-tail-follow）

**依据：** spec `docs/specs/2026-10-25-roadmap-tail-follow-design.md`；计划 `docs/plans/2026-10-25-roadmap-tail-follow.md`（Roadmap：只读 tail 跟随 + 滚动截断，增量扩展索引）。

### 终审修复波（CodeReview 全分支 0 Critical / 4 Important / 5 Minor，全修）
**Files:** `file.rs`（**I1**：`try_append` 改用**路径新开探测句柄**读头/追加，成功后重绑 `self.file`（旧句柄在 rename 后指向旧 inode，导致更大新文件永远无法识别轮转）；新增 `try_append_rename_growth_is_rotated`；**I2**：`sig_len/head_len` 与实际 `head.len()` 取 min（stat 与读之间被截断不再 slice panic）；**M4**：按 `READ_CHUNK` 分块读+逐块 extend，避免巨型分配；预检 `new_size>u32::MAX`）；`line_index.rs`（**I3**：`extend` 先收集再一次性提交（失败不留部分偏移）+ 总大小越界拒绝）；`main.ts`（**I4**：chip 绑 owner docId、点击不再误操作活动文档；`syncStatus` 仅对活动文档刷 follow 并在切回 `on&&!paused` 时滚底；**M1**：追加后活动文档同步 `setReadonly/updateInspector`；**M2**：`tailSeenSize` 检测半行增长并 `invalidate/refresh`；**M3**：toast 改为按 docId 计数；关闭仅清自己的 chip/计数）；`listview.ts`（`scrollToBottom` 在 `clientHeight==0` 时返回，隐藏标签不再丢失跟随位置）；`statusbar.ts`（`clear()` 隐藏跟随按钮）；spec/plan 同步。
**Why:** rename 轮转漏检会让跟随静默停在旧文件；短读 panic、扩展失败留下不一致索引均属正确性缺陷；chip 跨标签误操作/隐藏标签被夹到顶部是明显 UX 错误。
**验证:** `cargo test --workspace`（app 89 / core 89，含 rename 新测）+ `cargo clippy --workspace --all-targets -- -D warnings` 净 + `npm test` 88 pass + `run build` tsc 通过。

### Task 1. core `LineIndex::extend`
**Files:** Modify `crates/lumelog-core/src/doc/line_index.rs`（`extend(appended,base_offset)`：只扫追加字节 `0x0A`，推 `base+i+1`；越界→`TooLarge`；更新 `file_size`）+ 5 单测。
**Why:** tail 追加不应重建全文；尾有/无 LF 两种旧状态均只需推 LF+1（不重复起点）。
**验证:** `cargo test -p lumelog-core line_index::` 14 pass（+5：尾有 LF/尾无 LF/空追加/多 LF/4GB 越界）+ `cargo clippy -p lumelog-core --all-targets -- -D warnings` 净。

### Task 2. core `DocFile::try_append` + 头签名
**Files:** Modify `crates/lumelog-core/src/doc/file.rs`（`head_sig`（FNV-1a64, 前 `min(512, old_size)`）；`AppendOutcome{NoChange,Appended{lines_added,total_lines},Rotated}`；`try_append`：缩小/头签名变→Rotated，同尺寸→NoChange，增长→`LineIndex::extend`+刷新 `size/mtime/head_sig`；`reload_after_save` 同步签名）+ 5 单测。
**Why:** tail 增量不重建全文；签名长度必须用**旧 size 的前缀**（否则增长过 512 后哈希窗口变化会误判轮转—— 首版测试即捕获）；`try_append` 刷新快照避免 B2 watcher 重复触发。
**验证:** `cargo test -p lumelog-core` 88 pass（+5：追加/无变化/截断/同大小改头/尾 LF）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 3. `doc_tail_append` 命令 + DTO
**Files:** Modify `crates/lumelog-core/src/doc/file.rs`（修正：`head_sig` 窗口长度改为**打开时冻结的 `head_len`**——否则文件增长后哈希窗口变化会把正常追加误判为 Rotated；`reload_after_save` 同步 `head_len`）；`crates/lumelog-core/src/doc/mod.rs`（re-export `AppendOutcome`）；`app/src-tauri/src/dto.rs`（`TailAppendJson`）；`commands.rs`（可测 `tail_append` helper + `doc_tail_append` 命令 + `tail_tests` 2 例）；`lib.rs`（注册）。
**Why:** spec §3；`Rotated` 不修改索引、交给前端 `doc_reload`；`NoChange` 返回当前行数。
**验证:** `cargo test --workspace`（app 89 / core 88）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 4. 前端 IPC 桥 + ListView 滚动辅助
**Files:** Modify `app/frontend/src/ipc.ts`（`TailAppend` 类型 + `docTailAppend`）；`listview.ts`（`isNearBottom` 纯函数、`scrollToBottom()/maxScrollTop()`、`ListViewOpts.onScrollTop` 在现有 `onScroll` 中回调）；Tests `ipc.test.ts`(+1)、`listview.test.ts`(+3)。
**Why:** spec §4。`onScrollTop` 从现有滚动路径回调（不另加监听，避免双触发）；`isNearBottom` 兼容不可滚动视图（max≤0→真）。
**验证:** `npm test` 86 pass（listview 10→13、ipc 14→15）+ `run build` tsc 通过。

### Task 5. 状态栏“跟随尾部”开关
**Files:** Modify `app/frontend/src/statusbar.ts`（`onFollow` 回调；`.status-follow` 按钮 + `setFollowAvailable/setFollow`（`active`/`aria-pressed`））；`styles.css`（`.status-follow/.active`、备用 `.follow-resume`）；Test `statusbar.test.ts`（+2）。
**Why:** spec §4—只读才显示；离开只读文档时自动清除 active；点击切换回调。
**验证:** `npm test` 88 pass（statusbar 2→4）+ `run build` tsc 通过。

### Task 6. `main.ts` 跟随状态 + 只读 `changed` 增量分流
**Files:** Modify `app/frontend/src/main.ts`（`followStates`/`followResumeEl`/提示节流；状态栏 `onFollow`；`syncStatus` 按编辑/只读切换按钮与状态；`setFollow`/`onListScroll`（`isNearBottom`）/`showFollowResume`/`hideFollowResume`；`handleReadonlyAppend`：`docTailAppend`→`rotated` 走 `reloadDocFromDisk`，否则更新 `totalLines/indexed`+`refresh`，follow&&!paused→`scrollToBottom`，≥1s 节流 toast；`reloadDocFromDisk` 只读分支按 follow 决定滚底/保位；`handleClose`/`mountDoc` 清理状态）。
**Why:** spec §4/§5。“回到底部”点击恢复跟随；滚动离底暂停；只读外的路径保持 B2 整档重载。
**验证:** `run build` tsc 通过 + `npm test` 88 pass（无回归；DOM 交互留 GUI 手工）。

## 2026-10-25 — Plan 9 M3 快捷键自定义（feat/m3-keymap）

**依据：** spec `docs/specs/2026-10-25-m3-keymap-design.md`；计划 `docs/plans/2026-10-25-m3-keymap.md`（M3 子项目 C：13 个动作可绑定、`config.toml` `[keymap]` 覆盖、录制模态）。

### 终审修复波（CodeReview 全分支 1 Critical / 3 Important / 5 Minor，全修）
**Files:** `keymap.ts`（**Critical**：`mergeBindings` 先 `normalizeAccel`+`validate`，非法覆盖不遮挡默认并记 `invalid`；`validate` 拒绝保留键 F3（任意修饰）与 Ctrl+F；`+`→`Plus`）；`keymap.test.ts`（+2 用例/改断言）；`commands.rs`（`read_config_text→Result`：NotFound=空、真实 IO 错误上浮，避免读失败后整文件覆写；`recovery_set_enabled` 复用同一读写 helper；`keymap_*` 用 `?`）；`keymap-ui.ts`（`onSet/onResetAll` 返回新合并表、模态据此整表重绘；`#app` inert；初始聚焦关闭钮；说明补系统键/布局）；`keymap-ui.test.ts`（mock 返回合并表）；`main.ts`（`applyKeymapState` 上报 `invalid`；侧栏“快捷键设置…”免快捷键入口；移除查询按钮硬编码键提示；`applyKeymap/resetKeymapAll` 返回合并表）；`styles.css`（`.side-action`）；spec/plan 同步。
**Why:** Critical 为真安全缺口（手写 `save="S"` 会变成全局裸字母键、劫持输入并反复保存）；Important：F3/Ctrl+F 明明不可自定义却可录制/持久化、读配置失败会静默覆写整个 `config.toml`、`palette` 解绑后设置面板不可达；Minor：无焦点陷阱、`Ctrl++` 不可解析、模态快照与 live 合并不一致、工具栏键提示陈旧、缺系统键提示。
**验证:** `cargo test -p lumelog-app` 87 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净 + `npm test` 82 pass（keymap 9→11）+ `npm run build` tsc 通过（45 modules）。
**定向复审：** 9/9 ADDRESSED、无新增破坏；追加：`invalid` toast 区分“已用默认/已置未绑定”（无默认的 7 个动作不再误报）。

### Task 1. 后端 `keymap` 存储层
**Files:** Create `app/src-tauri/src/keymap.rs`（`read_keymap`/`set_binding`/`reset_keymap` + 7 单测）；Modify `app/src-tauri/src/lib.rs`（`mod keymap;`）。模块级 `#![allow(dead_code)]`（Task2 接入后剥）。
**Why:** spec §4—`[keymap]` 表：缺失→默认、`""`→解绑、`set_binding(None)`→删键回默认；保留 `recovery_enabled`/`theme` 等其它配置键；删空表时不写空 `[keymap]`；坏 TOML 重建。
**验证:** `cargo test -p lumelog-app keymap::` 7 pass（缺表/非串跳过、保留其它键、None 删键、删空表、`""` 解绑、reset 只删表、坏文本重建）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 2. `keymap_get` / `keymap_set` / `keymap_reset` 命令
**Files:** Modify `app/src-tauri/src/commands.rs`（`read_config_text`/`write_config_text` + 3 命令；读写走现有 `config_path`）；Modify `app/src-tauri/src/lib.rs`（注册）；`keymap.rs`（剥模块 allow）。
**Why:** spec §4；`keymap_set` 的 `accel=None` 回默认、`Some("")` 解绑；写盘前 `create_dir_all`；失败上浮 `io`。
**验证:** `cargo test -p lumelog-app` 87 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 3. 前端 `keymap.ts`（规范/校验/合并）
**Files:** Create `app/frontend/src/keymap.ts`（`ActionId`/`ACTION_IDS`/`DEFAULT_BINDINGS`、`eventToAccel`、`parseAccel`/`formatAccel`/`normalizeAccel`、`validate`、`mergeBindings`、`conflictOf`）；Create `keymap.test.ts`（9 测）。
**Why:** spec §3。Ctrl 同时匹配 Ctrl/Cmd；validate 要求 Ctrl/Alt 或 F1–F24（防劫持）；合并先默认后覆盖（`""`=解绑），冲突先到先得并记录，未知 id 上报。
**验证:** `npm test` 77 pass（+9）+ `run build` tsc 通过（43 modules）。

### Task 4. 前端 IPC 桥（快捷键）
**Files:** Modify `app/frontend/src/ipc.ts`（`keymapGet/keymapSet/keymapReset`）；Modify `ipc.test.ts`（+1 typeof）。
**Why:** spec §4；`keymapSet` 的 `accel=null` 回默认、`""` 解绑。
**验证:** `npm test` 78 pass（ipc 13→14）+ `run build` tsc 通过。

### Task 5. `ACTION_DEFS` 单一动作源 + 表驱动分发
**Files:** Modify `app/frontend/src/main.ts`（`ACTION_DEFS`（13 项）+ `actionTitle`；`initKeymap`/`applyKeymapState`（冲突/未知 id toast）；`buildCommands` 由 `ACTION_DEFS` 生成 + 保留 theme-*；`registerShortcuts` 改 `eventToAccel→accelToAction→run`，F3 分支保持首位，模态打开时短路；启动 `initKeymap`）。
**Why:** spec §2/§3/§5—面板、分发、模态共用一套动作；旧硬编码 Ctrl+S/O/G/Shift+F/Shift+P 全部退出，生效键完全由 `keymapState` 决定。
**验证:** `run build`（tsc 通过，44 modules）+ `npm test` 78 pass。

### Task 6. 录制模态 + 样式 + 接线
**Files:** Create `app/frontend/src/keymap-ui.ts`（`openKeymapModal`：行=标题/当前键/录制/清除/默认 + 错误行；录制独占 keydown（capture）+ Esc 取消 + `validate` + `conflictOf` 红字；“全部恢复默认”后本地重置为空默认集）；Create `keymap-ui.test.ts`（2 个 jsdom 用例：冲突拒/裸键拒/Alt+K 落盘/close changed、Esc 取消不落盘）；Modify `main.ts`（`applyKeymap`/`resetKeymapAll`/`openKeymapSettings` + 面板“快捷键设置…”）；`styles.css`（`.keymap-*`）。
**Why:** spec §5。写盘失败时模态保留旧值并提示；模态打开时 `registerShortcuts` 短路；确认关闭回调只负责落 `keymapModalOpen`。
**验证:** `npm test` 80 pass（13 文件，+2）+ `run build` tsc 通过（45 modules）。

## 2026-10-25 — 测试基建：jsdom DOM 单测

**Files:** `app/frontend/package.json` + `package-lock.json`（`jsdom` devDependency）；`app/frontend/src/tabs.test.ts`（`@vitest-environment jsdom`；新增 2 个真实 DOM 用例：黄点 `setExternalFlag` 与脏点独立切换）；Create `app/frontend/src/statusbar.test.ts`（2 个用例：`setWatch` ok 隐藏 / degraded 显示文案+tooltip 并可清除）。
**Why:** 上轮 B2 因项目无 jsdom，`TabStrip`/`Statusbar` 只能抽纯函数测（`externalDot`）或留 GUI 手测；补 jsdom 后用 per-file 指令启用，不影响其余 64 个 headless 用例。
**验证:** `npm --prefix app/frontend test` 68 pass（11 文件；tabs 2→4、statusbar +2）+ `run build`（tsc 通过，43 modules）。

## 2026-10-25 — Plan 8 M3 外部修改监听（feat/m3-external-watch）

**依据：** spec `docs/specs/2026-10-25-m3-external-watch-design.md`；计划 `docs/plans/2026-10-25-m3-external-watch.md`（M3 子项目 B2：已打开文档的外部修改持续监听 + 干净自动重载 + 脏黄点/三选）。

### 终审修复波（CodeReview 全分支 1 Critical / 4 Important / 3 Minor，全修）
**Files:** `watch.rs`（**Critical**：watcher 移入独立 `Mutex`，`notify` 的 watch/unwatch 不再持 `shared` 锁调用（回调会抢它，可能死锁）；`registry.paths` 改 `HashMap<PathBuf,u32>`（同文件多标签/关闭重开不再丢监听）；`status()` 公开）；`state.rs`（`DocSnapshot` 别名；`snapshot_for_path` 在 doc 锁内成对读 `disk_meta`+当前磁盘，并按 `canonicalize` 比较路径）；`commands.rs`（**Save-As 后端重绑 `DocFile` 到新路径**（path/index/cache/快照/冲突基线跟随）并在**释放 doc 锁后** `retarget(old,new)`；`watch_retarget` 改为 `watch_status`）；`lib.rs`；`ipc.ts`/`ipc.test`（`watchStatus`）；`main.ts`（`confirmExternalConflict(detail)` 保留 `err.zh` 知情细节；重载 `await` 后重校验关闭/重开与“途中输入”保护；`handleClose→Promise<boolean>`，模式切换不二次确认也不误开新标签；打开后刷新 watch 状态）；docs spec/plan 同步。
**Why:** Critical 为真实死锁窗口（持锁调 notify 等事件线程 ack，而事件线程在 handler 里等同一把锁）；Important：Save-As 后监听静默失效（doc 仍绑旧 path→新路径事件永无匹配、`doc_reload` 也会重载旧文件）、三选丢失冲突 detail、同路径多文档丢监听、重载后不校验状态（可覆盖途中输入/向已关标签写状态）。Minor：快照与 stat 的 TOCTOU 误报、启动后降级不上报、模式切换依赖已捕获引用。
**验证:** `cargo test -p lumelog-app` 80 pass（+`registry_same_path_keeps_watch_until_last_close`）+ `cargo clippy --workspace --all-targets -- -D warnings` 净 + `npm test` 64 pass + `npm run build` tsc 通过。
**定向复审：** 8/8 ADDRESSED、无阻塞新问题；追加修：模式切换关标签后 `watchPending.delete`（防重放到死 docId）、`afterSave` 后 `refreshWatchStatus`（Save-As 新目录降级及时上报）、spec §5 同步 `watchStatus`。

### Task 1. `watch` 纯逻辑
**Files:** Create `app/src-tauri/src/watch.rs`（`ExternalKind{Changed,Removed}` lowercase serde；`classify(disk,snapshot)`；`WatchRegistry{dirs refcount,paths}` + `watch/unwatch/tracked`；`ExternalEvent{path,kind}` + 7 单测）；Modify `app/src-tauri/src/lib.rs`（`mod watch;`）。模块级 `#![allow(dead_code)]`（Task2 接入后剥）。
**Why:** spec §2—`classify` 用式样：`disk==snapshot`→None（自我写入/无变化）、`None`→Removed、否则 Changed；监视单位=父目录，同目录 refcount 归零才停；裸文件名退化为 `.`。
**验证:** `cargo test -p lumelog-app watch::` 7 pass（等值忽略/size或mtime变/缺失/同目录只 watch 一次/refcount 归零/相对名 `.`/事件 lowercase 往返）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 2. `AppWatch` 运行态 + 订阅 + 文档生命周期挂钩
**Files:** Modify `app/src-tauri/src/watch.rs`（`WatchStatus`、`Inner`、`AppWatch{start/watch_path/unwatch_path/retarget}`、`debounce_loop`（Condvar 500ms 静默窗）、`WatchRegistry::dirs`）；Modify `state.rs`（`snapshot_for_path` + 测）；Modify `commands.rs`（`watch_subscribe`/`watch_retarget`；`doc_open` 成功后 `watch_path`、`doc_close` 前 `unwatch_path`）；Modify `lib.rs`（manage `AppWatch` + 注册 2 命令）；Modify `Cargo.toml`（`notify="6"`）+ `Cargo.lock`。
**Why:** spec §2。watcher 回调只入 `pending` 并唤醒；去抖线程等首个事件后持续等到 500ms 无新事件才 drain；drain 时按 `snapshot_for_path` 逐 doc `classify`（Removed 优先、每 path 只发一条）；watcher 创建失败→`degraded` 不阻塞。
**验证:** `cargo test -p lumelog-app` 76 pass（+2：`snapshot_for_path` 同 path 两 doc/未知 path；`watch_status_starts_not_degraded`）+ `cargo clippy --workspace --all-targets -- -D warnings` 净（notify 6.1.1 编译通过）。

### Task 3. `AppDocs::replace` + `doc_reload`
**Files:** Modify `app/src-tauri/src/state.rs`（`replace(id,doc)` 锁同一 Arc 原地赋值 + 测）；Modify `commands.rs`（可测 `reload_doc(state,doc_id)` + `#[tauri::command] doc_reload`；重开前 `validate_open_path`，超限→`too_large`；返回新 `DocInfo`（同 id，mode 可能变）+完成 tick；+ `reload_tests` 2 例）；Modify `lib.rs`（注册）。
**Why:** spec §3。原地替换保 Arc 一致（`DocLines`/导出持有的 Arc 立即看到新文件）；`DocFile::open` 重建索引/刷新 `(size,mtime)`。测试夹具采用无尾换行（核心行语义：尾 `\n` 会多一空行）。
**验证:** `cargo test -p lumelog-app` 79 pass（+3：replace 同 id 新 doc/未知 id；reload 外部改 3→5 行、`chunk_at` 新文本、`disk_meta` 刷新；未知 doc 码）；`cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 4. 前端基础件（ipc / tabs / listview / statusbar）
**Files:** Modify `ipc.ts`（`ExternalEvent`/`WatchStatus`/`watchSubscribe`/`docReload`/`watchRetarget`）；`tabs.ts`（`TabEntry.ext` `.ext-dot` + 可测纯函数 `externalDot(on)` + `setExternalFlag`）；`listview.ts`（`scrollTop()`/`setScrollTop()`）；`statusbar.ts`（`.status-watch` + `setWatch("ok"|"degraded", reason)`）；`styles.css`（`.ext-dot/.warn`、`.status-watch`）；Tests `ipc.test.ts`(+1)、Create `tabs.test.ts`(2)。
**Why:** spec §3。项目无 jsdom，TabStrip 本体不可无依赖测——把黄点表现抽为 `externalDot` 纯函数单测；`.ext-dot` 独立于 `.dirty-dot`。
**验证:** `npm test` 64 pass（10 文件，+3）+ `run build` tsc 通过（43 modules）。

### Task 5. `main.ts` 外部事件分发
**Files:** Modify `app/frontend/src/main.ts`（`initWatch` 启动订阅 + 降级写状态栏；`handleExternalEvent` 按 path 反查 docId：removed→黄点+toast；脏→黄点+`.ext-bar`（重新加载/保留）；干净→`reloadDocFromDisk`；单飞 `watchReloading`/`watchPending`；编辑保 scroll/选区、只读保 scroll + 清查询；跨 200MB 模式变化→关+重开；重载失败→黄点保留；`afterSave`/`handleClose` 清黄点与提示条）。
**Why:** spec §3。重载在 `docReload` 后重新拼装状态（encoding/eol/totalLines/invalid）并 `markSaved`；黄点/提示条在保存/关闭/成功重载时清除。
**验证:** `run build`（tsc 通过）+ `npm test` 64 pass（无回归；DOM 路径留 GUI 手工）。

### Task 6. 保存三选模态 + Save-As 监听迁移 + 样式
**Files:** Modify `app/frontend/src/main.ts`（`confirmExternalConflict()` 自绘三键模态（重加载/强制覆盖/取消，Esc/遮罩=取消）；`saveActive` 冲突分支：`conflict`→三选（reload 走 `reloadDocFromDisk` 丢弃本地修改）、`unmappable` 仍两键 `ask`；`afterSave` 当 `target!==prevPath` 时 `watchRetarget`）；`styles.css`（`.ext-bar`/`.ext-label` + `.modal-3way*`）。
**Why:** spec §3。仅 `conflict` 走三选，避免与编码门语义混淆；Save-As 后监听迁移到新路径（后端从 doc 取旧 path）。
**验证:** `run build`（tsc 通过，43 modules）+ `npm test` 64 pass。

## 2026-10-25 — Plan 7 M3 崩溃恢复（feat/m3-crash-recovery）

**依据：** spec `docs/specs/2026-10-25-m3-crash-recovery-design.md`；计划 `docs/plans/2026-10-25-m3-crash-recovery.md`（M3 子项目 B1：脏文档影子文件 + 启动单列表横幅恢复 + 最小配置开关 `recovery_enabled`）。

### 终审修复波（CodeReview 全分支 1 Critical / 3 Important / 4 Minor，全修）
**Files:** `app/frontend/src/editor.ts`（`OpenEditableOpts.onEdit` 每次改动触发；`onDirty` 仍只在首次脏转变；`replaceText`/`setEol` 也触发 `onEdit`）；`app/frontend/src/main.ts`（`onEdit→scheduleRecovery`（onDirty 每次脏周期只触发一次，是 Critical 根因）；`openPath→Promise<boolean>`；恢复时**复用已开同路径标签**（`tabs.list/activate`，避免双 docId 抢同一影子/文件）；`cancelRecovery` 同步移除横幅行；恢复后 `updateInspector`+`refreshSidebar`；`recoveryWrites` 按 path 串行化在飞写入，discard 等写入落地后再删（防“返回的旧影复活”）；`recovery_discard` 错误上浮）；`app/src-tauri/src/recovery.rs`（`discard_shadow→io::Result`，仅 NotFound 视为成功）；`app/src-tauri/src/commands.rs`（`recovery_discard` 映射 `io`）；`app/frontend/src/styles.css`（`#toast` `z-index:70` 高于横幅 60）。
**Why:** Critical（影子在整个脏周期只写一次→长时间编辑后崩溃只恢复首次输入后 2s 快照）使验收项失效；Important 三项（缺失文件提示不可达、恢复重复开页、保存/关闭后横幅僵尸行）均为真实数据/UX 缺口；Minor 四项（信息栏不刷新、写入/discard 竞争、删除错误被吞、toast 被横幅遮）顺手修正。
**验证:** `cargo test -p lumelog-app recovery::` 11 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净 + `npm run build`（tsc，43 modules）+ `npm test` 61 pass。GUI 必测：长时间编辑→停输 2s→再编辑→`kill -9`→恢复为最后文本。

### Task 1. `recovery` 影子存储层
**Files:** Create `app/src-tauri/src/recovery.rs`（`RecoveryMeta/RecoveryEntry/RecoveryContent` camelCase；`fnv1a64`/`doc_key`/`shadow_path`/`write_shadow`/`read_shadow`/`list_shadows`/`discard_shadow` + 7 单测）；Modify `app/src-tauri/src/lib.rs`（`mod recovery;`）。模块级 `#![allow(dead_code)]`（Task2 接入后剥）。
**Why:** spec §2—影子 `<doc_key>.lumelog` = 首行 JSON meta + `\n` + 原始 UTF-8 文本（大文本免 JSON 转义）；`doc_key=FNV-1a64(path)` 16hex（零依赖、稳定）；写入 `.lumelogtmp`→rename；list 按 `saved_at_ms` 降序、坏文件跳过、缺失目录→空。
**验证:** `cargo test -p lumelog-app recovery::` 7 pass（FNV 标准向量、key 稳定/区分、meta+文本往返含中文/emoji/CRLF、同 key 覆盖、排序+坏文件跳过、缺目录、discard 幂等）；`cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 2. 存储命令 + 最小配置命令 + 注册
**Files:** Modify `app/src-tauri/src/recovery.rs`（`read_recovery_enabled`/`set_recovery_enabled` + 4 配置/DTO 测，剥模块 allow）；Modify `app/src-tauri/src/commands.rs`（`recovery_root/dir/config_path/recovery_enabled_now` + 6 命令 `recovery_save/list/load/discard/enabled/set_enabled`；禁用时 save no-op、list 空）；Modify `app/src-tauri/Cargo.toml`（`toml="0.8"`）+ `Cargo.lock`；Modify `lib.rs`（注册 6 命令）。
**Why:** spec §3/§3.1。命令全以 `path` 为键（后端推 FNV）；config.toml 顶层 `recovery_enabled`（缺失/坏→true），set 保留其它键；写回前 `create_dir_all`；`recovery_save` 防御式再查开关。
**验证:** `cargo test -p lumelog-app` 67 pass（recovery 11：含 4 配置/DTO）+ `cargo clippy --workspace --all-targets -- -D warnings` 净（新 `toml` 依赖编译通过；Cargo.lock 随本次提交）。

### Task 3. 前端 `recovery.ts`（Debouncer + 格式化）
**Files:** Create `app/frontend/src/recovery.ts`（`Debouncer`（按 docId 合并/取消/cancelAll）+ `humanSize` + `formatSavedAt`）；Create `recovery.test.ts`（5 测）。
**Why:** spec §4/§6。把 2s 节流的时序与展示格式抽为 DOM 无关纯模块，便于 fake-timers 单测；不依赖 locale 避免平台差异。
**验证:** `npm --prefix app/frontend test` 60 pass（+5：合并只写一次/取消/多 id 隔离+cancelAll/humanSize 边界/时间格式形状）+ `run build` tsc 通过。

### Task 4. 前端 IPC 桥（崩溃恢复）
**Files:** Modify `app/frontend/src/ipc.ts`（`RecoveryEntry`/`RecoveryContent` 类型 + `recoverySave/recoveryList/recoveryLoad/recoveryDiscard/recoveryEnabled/recoverySetEnabled`）；Modify `ipc.test.ts`（+1 typeof）。
**Why:** spec §3/§3.1；`RecoveryEntry` 字段与 Rust camelCase 对齐（`savedAtMs/sizeBytes`）；均以 `path` 为键。
**验证:** `npm test` 61 pass（ipc 11→12）+ `run build` tsc 通过；Rust 未改。

### Task 5. `main.ts` 排影 + 清理
**Files:** Modify `app/frontend/src/main.ts`（导入 `Debouncer`/`recoverySave`/`recoveryDiscard`；`recoveryOn`/`recoveryDebounce`；`fireRecovery`/`scheduleRecovery`/`cancelRecovery`；`mountDoc.onDirty` 追加 schedule；`saveActive` 记 `prevPath` 并传给 `afterSave`（签名 +1 参）；`afterSave` 末尾清旧/新 path 影子；`handleClose` 关前清影；`changeEncoding` 丢弃重载后清影）。
**Why:** spec §4。2s 节流只在“编辑模式 + 脏 + 开关开”时排影；保存（含 Save-As 前后两 path）/关闭/换编码丢弃后删影 + 清定时器；写影失败 best-effort 不拖断编辑。
**验证:** `npm --prefix app/frontend run build`（tsc 通过，43 modules）+ `npm test` 61 pass（无回归；时序逻辑已由 T3 单测覆盖）。

### Task 6. 侧栏勾选框 + 启动横幅 + 恢复/丢弃
**Files:** Modify `app/frontend/src/main.ts`（侧栏 `.side-option` “崩溃恢复”复选框；`initRecovery` 读配置回填 + 拉起 `checkRecovery`；`onRecoveryToggle` 写配置/回滚/禁用时 `cancelAll`+收横幅；`renderRecoveryBanner`/`discardRecovery`/`discardAllRecovery`/`restoreRecovery`（`openPath`→`recoveryLoad`→`replaceText`→套 encoding/eol→仍脏→删旧影）；启动尾部 `void initRecovery();`）；Modify `styles.css`（`.side-option` + `.recovery-banner/head/list/row/label/foot`，用现有主题 token）。
**Why:** spec §4。横幅不阻塞启动；原文件缺失时提示且**不删条目**（仅显式丢弃）；禁止/开启与 config.toml 双向一致，写失败回滚勾选。
**验证:** `run build`（tsc 通过）+ `npm test` 61 pass；GUI 手工清单留 Task 7。

## 2026-10-25 — Plan 6 M3 CAN 报文导出（feat/m3-can-export）

**依据：** spec `docs/specs/2026-10-25-m3-can-export-design.md`；计划 `docs/plans/2026-10-25-m3-can-export.md`（M3 子项目 A 增量3：后端重解码流式导出 CAN 报文为宽表 CSV + JSONL）。

### 终审修复波（CodeReview 全分支 0 Critical / 0 Important / 1 Minor）
**Files:** Modify `app/src-tauri/src/can_export.rs`（CSV meta 第 4 列由十进制 `canId` 改为 `canIdHex`（`fj.can_id_hex`）以对齐 spec §2 与面板显示；同步 5 个测试断言）。
**Why:** 终审唯一发现：实现与 spec §2 规定的列不一致。采纳“代码跟 spec”（面板一贯 hex）。**验证:** `cargo test -p lumelog-app can_export::` 20 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 1. `can_export::frame_matches`（canfilter.ts 端口）
**Files:** Create `app/src-tauri/src/can_export.rs`（`frame_matches(fj:&FrameJson,f:&CanFilterJson)->bool` + 8 单测）；Modify `app/src-tauri/src/dto.rs`（`SignalOp`{Gt,Lt,Ge,Le,Eq → ">"/"<"/">="/"<="/"=="} + `CanFilterJson` camelCase/`default`/`skip_serializing_if`）；Modify `app/src-tauri/src/lib.rs`（`mod can_export;`）。`frame_matches`/`CanFilterJson`/`SignalOp` 暂加带注释 `#[allow(dead_code)]`（Task4/5 接入后剥）。
**Why:** 后端导出需与 CanPanel 视图过滤一致。作用在 `FrameJson`（与前端同结构）逐字端口 `canfilter.ts`；ID 闭/反向不匹配、msgName 精确、信号三要素齐才判、`Eq` 用 `to_bits()` 复现 JS `Object.is`（NaN==NaN 真、+0≠-0）、时间窗缺 ts 不匹配。
**验证:** `cargo test -p lumelog-app can_export::` 8 pass（逐字对应 canfilter.test.ts：空过滤/ID 闭/反向/msgName/信号 gt+缺失/`Eq` Object.is 语义/时间窗/AND 组合）；`cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 2. 抽 `build_frame_source` + `validate_source_kind_regex`（can_parse 行为不变重构）
**Files:** Modify `app/src-tauri/src/commands.rs`（新 `pub(crate) validate_source_kind_regex(kind,regex)`（candump/asc OK；regex 缺 pattern→`bad_regex`、非法正则经一次性 `RegexSource::new(empty)`→`from_can`；未知 kind→`source_format`）+ `build_frame_source(kind,regex,lines)`（worker 用，返回 `Box<dyn FrameSource>`）；`can_parse` 两段内联逻辑改调用两函数（行为逐字一致）；+`source_validation_tests` 5 例）。
**Why:** spec §5—导出命令与 `can_parse` 共用同一源解析/校验，不第三套。`validate` 供 prologue、`build_frame_source` 供 worker，regex 编译校验集中在 validate（worker `expect("validated")`）。
**验证:** `cargo test -p lumelog-app` 43 pass（新 5：candump/asc 通过、缺 pattern、合法正则、非法正则拒、未知 kind；`can_parse` 相关测不回归）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 3. CSV 宽表 / JSONL 纯文本构造器
**Files:** Modify `app/src-tauri/src/can_export.rs`（新 `qualified_columns`/`db_signal_columns`/`csv_header`/`csv_row`/`jsonl_line` + `csv_escape`/`fmt_physical`/`fmt_ts` 私有 + `CSV_META` 常量）+ 8 测）。
**Why:** spec §2/§3。列名 `消息名.信号名` 去重 `#n`；meta 7 列固定 + DBC 信号列；物理值 `{:.6}` 裁尾零（非有限→空）；CSV 仅在含 `,"\r\n` 时加引号；jsonl 复用 `serde_json::to_string`（FrameJson 本就 camelCase）。纯文本构造与文件 I/O 解耦→无盘可测。
**验证:** `cargo test -p lumelog-app can_export::` 16 pass（+8：列限定去重、db_signal_columns、header meta/含信号、row 填列与空列、转义、无 msg、浮点稳定/非有限、jsonl 合法回读）；`cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 4. `export_can` 扫描核
**Files:** Modify `app/src-tauri/src/can_export.rs`（新 `CanExportStats{written,scanned,cancelled,errored}` + `export_can<W:Write>(doc_arc,dbc,kind,regex,filter,writer,on_progress,cancel,wide)`：`DocLines::new`+`build_frame_source`→逐帧`next_frame`→`frame_json`→`frame_matches`→CSV/JSONL 行；读写错→`errored`、每帧判 `cancel`）+ 4 测；Modify `app/src-tauri/src/commands.rs`（`DocLines::new` 改 `pub(crate)` 供 can_export 复用）。
**Why:** spec §5。**优于计划草拟**：`export_can` 走 `DocLines` 按块加解锁（同 `can_parse`/`filter_run`），不持整轮 doc 锁→并发 `doc_chunk` 不饥死；`frame_json` 解码一次兼供过滤与取值。build/write 错吸收为 `errored`不返 Result。
**验证:** `cargo test -p lumelog-app can_export::` 20 pass（+4：jsonl 有数帧、CSV header+id 过滤、DBC 信号列、取消早停且 written<total）；`cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 5. `export_csv` / `export_jsonl` / `export_can_cancel` 命令
**Files:** Modify `app/src-tauri/src/commands.rs`（新 `run_can_export` 共享体 + `#[tauri::command] export_csv`/`export_jsonl`（wide 真/假）+ `export_can_cancel`；导入 `export_can`）；Modify `dto.rs`（`CanExportProgress`、`CanExportStatsJson`+`From<can_export::CanExportStats>`）；Modify `lib.rs`（注册三命令）；剥 `export_can` 的 `#[allow(dead_code)]`；+1 DTO 测。
**Why:** spec §5。prologue 同步校验源 + `File::create`（坏路径→`io` 不建 worker）→ `spawn_blocking` 跑 `export_can`、`on_progress` 节流、`on_done` 必发、`end_search`；早返 req_id。两命令共用 `run_can_export`。
**验证:** `cargo test -p lumelog-app` 56 pass（+`can_export_stats_json_from_and_camel_case`）+ `cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 6. 前端 IPC 桥（CAN 导出）
**Files:** Modify `app/frontend/src/ipc.ts`（`import type CanFilter`；新 `CanExportStats` 类型 + 内部 `exportCan` 共用体 + `exportCsv`/`exportJsonl`（Omit cmd）/`exportCanCancel`）；Modify `app/frontend/src/ipc.test.ts`（+`can_export_wrappers_are_functions`）。
**Why:** spec §4.2；两导出共用一个包装只发不同 cmd 名。filter 直接用 canfilter 的 `CanFilter`（与 Rust `CanFilterJson` camelCase 对齐）。
**验证:** `npm --prefix app/frontend test` 55 pass（ipc 10→11）+ `run build`（tsc 通过）；Rust 未改。

### Task 7. dock 导出按钮 + main.ts 流程
**Files:** Modify `app/frontend/src/main.ts`（CAN 态加 `canExportBusy/canExportReqId/canExportStatus/canExportCancelBtn/canExportBtns`；dock 工具条加“导出 CSV”/“导出 JSONL”/“取消导出”（隐）+ 状态 span；新 `onCanExport(format)`（save 对话框默认 `<docname>.csv/.jsonl`，取 dock `sourceKind/regex/lastDbcId/canFilters.get(docId)` → `exportCsv/exportJsonl`，进度写状态、`onDone` 区分 cancelled/errored/成功 toast）/`cancelCanExport`/`updateCanExportUi`；`parseActive` 守卫改为 `canParsing||canExportBusy` 共享单飞）。
**Why:** spec §4.1。导出与解析共用 dock 单任务互斥；filter 取当前面板组装值（与显示一致）。（tsc 修：`onDone` 参数标注 `CanExportStats`，对象字面量无上下文推导）
**验证:** `npm --prefix app/frontend run build`（tsc 通过，42 modules）+ `npm test` 55 pass；无新单测（DOM/IPC 密集，GUI 手工留 Task 8）。

## 2026-10-25 — Plan 5 M3 时序筛选 + 导出（feat/m3-timeline-export）

**依据：** spec `docs/specs/2026-10-25-m3-timeline-export-design.md`；计划 `docs/plans/2026-10-25-m3-timeline-export.md`（M3 子项目 A 增量2：只读日志时序筛选 + export_lines）。

### 终审修复波（CodeReview 全分支 0 Critical / 0 Important / 3 Minor）
**Files:** Modify `app/frontend/src/main.ts`（M1：导出默认名改为 `<docname>.filtered.log`（取 `docStates` 的 `basenameOf(path)`）；M2：`doExport` 开头加“仅只读视图”守卫（`lists.has`），避免对可编辑文档导出磁盘未保存旧字节）；Modify `app/src-tauri/src/commands.rs`（M3：导出 worker 注释改准——导出按整任务持 doc 锁，与 `filter_run`/`can_parse` 按块加解锁不同；`export_cancel` 走独立注册表仍即时、无死锁）。
**Why:** 终审仅余 3 项非阻塞 Minor，均低代价且 M2 是真实一致性缺口→一并修。**验证:** `npm test` 54 pass + `run build`（tsc）+ `cargo clippy --workspace --all-targets -- -D warnings` 净（本轮仅改 main.ts 逻辑 + 注释，Rust 行为无变）。

### Task 1. lumelog-core 行过滤器加时序 + 行号轴
**Files:** Modify `Cargo.toml`（root `[workspace.dependencies]` 加 `chrono = { version="0.4", default-features=false, features=["std"] }`）；Modify `crates/lumelog-core/Cargo.toml`（`chrono = { workspace = true }`）；Modify `crates/lumelog-core/src/filter.rs`（新 `TimeFormat{Iso,EpochSec,EpochMillis}`/`TimeSpec`/`parse_time_ms`；`LineFilter` 加 `time`/`line_range` 字段，`build` 新增 `time: Option<TimeSpec>, line_range: Option<(u64,u64)>` 参（校验抽取正则含命名组 `ts`、预解 from/to，非法→`InvalidPattern`），`keep(line_no,text)` 新增 `line_no` 参并依次过行号区间→文本 AND→时间窗（无 ts 行按 `keep_when_no_ts`））；Modify `app/src-tauri/src/commands.rs`（新签名涟漪：`scan_filter` 的 `lf.keep(line1-1,&text)`、`filter_run` 与测试 `make_filter` 的 `build(.., None, None)`）。
**Why:** spec §2/§3.1。行号与时间是两条独立 AND 轴；时间解析用内置格式集（chrono，无偏移当 UTC，支持 RFC3339/小数秒）；无抽取正则时行号区间为退化路径。**涟漪决策：**因 `build`/`keep` 签名变更，本 Task 一并适配 `commands.rs` 现有调用（传 `None,None` 保持旧行为），保证本提交 workspace 仍可编译（时间轴/行号轴的 **功能接入** 属 Task 4）。
**验证:** `cargo test -p lumelog-core filter::` 16 pass（旧 10 适配新签名 + 新 6：行号区间/ISO 窗/epoch 秒/无 ts 保留标记/缺 ts 组报错/ISO 偏移与小数秒）；`cargo test -p lumelog-app` 23 pass（旧 filter_run 测试适配）；`cargo clippy --workspace --all-targets -- -D warnings` 净。

### Task 2. lumelog-core::export 原始字节导出
**Files:** Create `crates/lumelog-core/src/export.rs`；Modify `crates/lumelog-core/src/lib.rs`（`pub mod export;`）。
**Why:** spec §3.2。`export::run<W:Write>(doc, matcher, writer, on_progress, cancel) -> ExportStats{written,scanned,cancelled,errored}` 逐块 `chunk_at`（`chunk_lines` 去尾换行与 filter_run 的 `DocLines` 同法，保证 keep 判定与屏显一致）→保留行用 `line_byte_range`+`read_window` 取**原始字节**写 `writer`（不转码，精确保编码/行尾）；每行判 cancel、每块报进度；读/写错吸收为 `errored` 不返回 Result（落 core 因 `line_byte_range/read_window` 是 `pub(crate)`）。
**验证:** `cargo test -p lumelog-core export::` 4 pass（字节一致/含选中行“bb\n”、CRLF+无尾换行全量逐字节、GBK 多字节原样拷贝、取消早停且输出为前缀）；`cargo clippy -p lumelog-core --all-targets -- -D warnings` 净。

### Task 3. 时序/导出 DTO（`lumelog-app`）
**Files:** Modify `app/src-tauri/src/dto.rs`（新增 `TimeSpecJson{extractPattern,format,from?,to?,keepWhenNoTs}`(+`to_core`→`TimeSpec`，未知格式→Iso)、`ExportProgress{written}`、`ExportStatsJson{written,scanned,cancelled,errored}`(+`From<core ExportStats>`)；均 camelCase；+`timeline_export_dto_tests`）。未接入命令前加带注释 `#[allow(dead_code)]`（Task 4/5 剥）。
**Why:** spec §3.3，为 `filter_run`/`export_lines` 定契约；时间轴编译错误由 core `LineFilter::build`→`IpcError::from_core`→`invalid_pattern`（无新错误码）。
**验证:** `cargo test -p lumelog-app` 26 pass（新 3：格式映射/驼峰导出/From core）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 4. `filter_run` 接时间轴/行号轴
**Files:** Modify `app/src-tauri/src/commands.rs`（`filter_run` 入参加 `time: Option<TimeSpecJson>`/`line_from`/`line_to`；组装 `line_range=Some((from,to))`仅当两侧都给、`time_core=time.to_core()`；no-op 守卫改为“无任何轴”才短路；`LineFilter::build(specs,case,time_core,line_range)`；新 2 测）；Modify `dto.rs`（剥 TimeSpecJson+to_core 的 `#[allow(dead_code)]`）。
**Why:** spec §3.3—时间/行号与文本 AND 同扫描一次完成（单一选中集），不二次 pass。
**验证:** `cargo test -p lumelog-app` 28 pass（新 `scan_filter_line_range_degrade`、`scan_filter_time_axis_keeps_range`）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；前端未改。

### Task 5. `export_lines` / `export_cancel` 命令
**Files:** Modify `app/src-tauri/src/commands.rs`（新 `open_export_target` + `#[tauri::command] export_lines`（同步 prologue 校验/建文件 → `spawn_blocking` 持 doc 锁跑 `export::run` 写原始字节、`on_progress` 节流、`on_done` 始终发、`end_search`）+ `export_cancel`；+`export_cmd_tests`）；Modify `app/src-tauri/src/lib.rs`（注册两命令）；Modify `dto.rs`（剥 ExportProgress/ExportStatsJson/From 三处 `#[allow(dead_code)]`）。
**Why:** spec §3.3/§5：目标路径打开失败同步返 `io`（不空写）；worker 持 doc 锁整任务扫描（同 `can_parse`/`filter_run`，主线程不冻），读/写错吸收进 `errored`、取消保留前缀，`on_done` 必发。**Ruling：**worker 持 `doc` 锁期间若同时关文档，`doc_arc` 被任务持有→后端扫完已关文件（与增量1 同模），不阻塞交付（已记 out-of-scope，二增量可接 export 取消 worker）。
**验证:** `cargo test -p lumelog-app` 30 pass（新 `open_export_target_bad_path_is_io`/`open_export_target_creates_file`）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；`use std::io::Write` 补入使 `flush` 可用。

### Task 6. 前端 IPC 桥（时序/导出）
**Files:** Modify `app/frontend/src/ipc.ts`（新 `TimeFormat`/`TimeSpec`/`ExportStats` 类型；`filterRun` args 加 `time?/lineFrom?/lineTo?` 并透传；新 `exportLines`（多 Channel、解为 req_id）/`exportCancel`）；Modify `app/frontend/src/ipc.test.ts`（+`export_wrappers_are_functions`）。
**Why:** spec §4.2；镜像 Rust 命令参数（camelCase↔snake）；错误码全复用。
**验证:** `npm --prefix app/frontend test` 47 pass（ipc 9→10）+ `run build`（tsc 通过，41 modules）；Rust 未改。

### Task 7. 查询面板时序区 + 导出
**Files:** Create `app/frontend/src/query.ts`（纯函数 `pickTimelineInput`：抽取正则非空→时间轴(from/to可单侧)，否则行号区间(两侧必填/正整数/from≤to)，错误返 `error` 不抛）+ `query.test.ts`（7 例）；Modify `app/frontend/src/main.ts`（`applyQuery` 加 `sel: TimelineSelection` 参、no-op 守卫改为“无任何轴”、传 time/lineFrom/lineTo；新 `exportQuery`；面板加时序行(`query-time`：抽取正则+格式下拉+起止+保留无ts)+“导出…”按钮(save 对话框、无轴时 `ask` 二次确认)；共享“停止”按 `queryKind` 分派 `filterCancel`/`exportCancel`）。
**Why:** spec §4.1。导出与扫描共用单任务互斥（queryBusy/queryReqId），`queryKind` 决定 Stop 取消哪个；时间轴/行号退化由 `pickTimelineInput` 集中判定（可测）。
**验证:** `npm --prefix app/frontend test` 54 pass（新 `query.test.ts` 7 + ipc 10）+ `run build`（tsc 通过，42 modules）。

### Task 8. 样式 + 全量验收
**Files:** Modify `app/frontend/src/styles.css`（`.query-time` 时序行：flex-wrap、`input[placeholder^="抽取"]` 增长、起/止窄；按 placeholder 定位避免误命中勾选框）。
**Why:** spec §7。面板复用 `#search-panel` flex 列（head/conds/timeRow/status），时序行固定不抢 conds 滚动区。
**手工验收清单（需 `tauri dev`）：**① ISO 时间窗只显区间内行；② 不填抽取→行号区间退化生效；③ 保留无时间戳行开关有/无效；④ 导出当前筛选→目标文件行内容/编码/行尾与源一致（多字节/CRLF）；⑤ 大文件导出中“停止”→文件为前缀、toast 区分取消/中断/成功。
**验证（全量四门）:** `cargo test --workspace` 全绿（app 30、core 78 含 filter16/export4、can 集成、cli_smoke 9/1 ignored、docfile/proptest）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；`npm test` 54 pass + `run build`（tsc 通过）。

## 2026-10-25 — Plan 4 M3 行过滤 + 高亮命中（feat/m3-filter-highlight）

**依据：** spec `docs/specs/2026-10-25-m3-filter-highlight-design.md`；计划 `docs/plans/2026-10-25-m3-filter-highlight.md`（M3 子项目 A 增量1：只读视图 多条件 AND 行过滤 + 命中区高亮 + F3 跳转 + 实时取消）。

### 终审修复波（CodeReview 全分支 0 Critical / 5 Important / 6 Minor）
**Files:** Modify `app/frontend/src/listview.ts`、`app/frontend/src/main.ts`。
**Why（逐条）：**①F3 被 window 层无条件劫持、与编辑器 CodeMirror searchKeymap 双响应 → 改为仅当活动文档是只读列表（`lists.has`）才接管，否则放行编辑器；②`handleClose` 漏清 `queryHits/queryCursor` 且迟到的 `onDone` 会重填已闭文档（docId 单调不复用→永久泄漏）→ handleClose 补删两图 + onDone 首行 `docStates.has` 守卫；③子集模式下 `scrollToLine/revealLine` 未按 hits 重映射、CanPanel/Ctrl+G 跳转错位且 `paintSubset` 不读 `flashIndex` → 新增 `slotForLine` 二分映射 + 子集 `paintSubset` 闪烁判定；④换编码后沿用旧解码算出的 cu16 区间与旧命中行集（同“行文本一致”约束的编码维度）→ `changeEncoding` 列表分支 `setView(null)`+清 hits+提示；⑤扫描中重开面板丢弃“停止”入口并把流式计数写进已 detach 旧节点 → `openQueryPanel` 在 `queryBusy` 时复用现有 DOM不重建。另修 Minor：⑦子集取文回传 `invalidCount` 使 §5.4 ⚠ 不再冻结（loadLines 改为返回全 payload）；⑨`await filterRun` 后补 `if(!queryBusy) queryReqId=null` 防早完成写完已结束 id；⑳声明 `queryBusy` 为全局单扫描互斥的有意行为。**Ruling（park）：**⑥“整行淡色”截断退化本轮只留计数提示（区分“截断空区间”与“仅排除空区间”需额外标记，价值低）→ M3 第2增量；⑪命中行以 JS 对象数组驻留（百万级约 100MB而非 spec 估的“数 MB”），典型命中稀少可接受，建议二增量改 `Int32Array`+稀疏区间 Map。Minor⑧（`setView(null)` 无调用方）由修复④自然获得调用。
**验证:** `npm --prefix app/frontend test` 46 pass + `run build`（tsc 通过）；Rust 本轮无改动（上轮 workspace 测试+clippy 已净）。待定向复审（fix range）后 merge main。

**定向复审（CodeReview，fix range 73573f4..a924da5）：** 8 项待验证 finding（1/2/3/4/5/7/9/10）全部 ADDRESSED，Minor 8 的 `setView(null,...)` 调用方已确认落地；无新 Critical/Important。修复波自引入两条非阻塞 Minor——**Ruling（park）**：A 子集模式 ⚠ 改为“增量批次计数”与连续模式口径不一（较修复前“完全冻结”已改善，完整累计待二增量）；B 复用面板在“跨文档切换+扫描中”时归属不明（全局单扫描互斥下的 UX 代价）；均不阻塞 merge。Out-of-scope 遗留（非本轮回归）：扫描中切编码后迟到 onDone 会用旧解码 hits 重填、handleClose 不取消在途 worker（Rust 侧会跑完已关文档）——记入后续。

### Task 1. lumelog-core 行过滤求值器（纯函数）
**Files:** Create `crates/lumelog-core/src/filter.rs`；Modify `crates/lumelog-core/src/lib.rs`（`pub mod filter;`）。
**Why:** 提供 spec §2 的 AND-of-includes / NOT-of-excludes 谓词，产**行内 cu16 高亮区间**（`char_map` 不过 IPC），与渲染文本逐字符一致。`LineFilter::build` 编译各条件（字面走 `regex::escape`、大小写走 `RegexBuilder::case_insensitive`），`keep(line_text)->Option<Vec<Cu16Range>>`（Some=保留+包含命中的 cu16 区间升序去重；None=剔除；仅排除时 Some(空)）。字节→cu16 用前缀 `chars().map(len_utf16).sum()`。空条件文本/非法正则 → `CoreError::InvalidPattern`。
**验证:** `cargo test -p lumelog-core filter::` 10 pass（AND 语义/排除否决/仅排除恒真/大小写/字面元字符/多字节 cu16 偏移 `错误 <emoji>`→start3 len2/空模式拒/非法正则拒/has_conditions 空假/含全真）；`cargo clippy -p lumelog-core --all-targets -- -D warnings` 净；core 其余 58 测不回归；前端无改动。

### Task 2. 过滤 DTO（`lumelog-app`）
**Files:** Modify `app/src-tauri/src/dto.rs`（新增 `FilterCondition`(+`to_core`)、`Cu16RangeJson`(+`From<Cu16Range>`)、`LineHit`、`FilterStats{kept,scanned,truncated}`、`IndexedText`、`LineContentPayload`，均 camelCase；+`filter_dto_tests`）。未接入命令前对 6 结构体/`to_core`/`From` impl 加带注释 `#[allow(dead_code)]`（Task 3/4 接入后剥除）。
**Why:** 为 `filter_run`/`doc_lines_at` 定IPC 契约。**Ruling：**过滤模式编译错误（空条件/非法正则）由 `LineFilter::build` 返 `CoreError::InvalidPattern`，`IpcError::from_core` 已映射为 `"invalid_pattern"`（ipc.ts 已有中文表）——不再另设 `bad_regex`（那个码专属于 CAN 正则源），与 M1 搜索一致、零分叉。
**验证:** `cargo test -p lumelog-app` 16 pass（新 4 个 `filter_dto_tests`）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 3. `filter_run` 异步流式过滤 + `filter_cancel`
**Files:** Modify `app/src-tauri/src/commands.rs`（新增纯函数 `scan_filter<I: Iterator<Item=Line>>` + `#[tauri::command] filter_run`（异步 prologue 校验/编译条件 → `spawn_blocking` 后台扫全文件、立即 `Ok(req_id)`）+ `filter_cancel`；新常量 `HIT_RANGE_CAP=50_000`；+`filter_run_tests`）；Modify `app/src-tauri/src/lib.rs`（注册两命令）；Modify `dto.rs`（剥除 Task3 六处 `#[allow(dead_code)]`，保留 IndexedText/LineContentPayload 到 Task4）。
**Why:** spec §3.1 只回命中行号+cu16 区间（文本不过 IPC，守 §3），`scan_filter` 走 `DocLines` 惰性逐行、每行判取消、`PARSE_BATCH` 聚合；区间驻留超 `HIT_RANGE_CAP` 降级空区间 + `truncated`。异步化同 `can_parse`：取消可用、不冻结主线程、流式实时渲染。**Ruling：**`scan_filter` 设设泛型迭代器（而非计划的 `&mut DocFile`）以便无 `DocFile` 进单测；空条件不扇出全文件扫描（prologue 直发 `on_done{0,0,false}`）。
**验证:** `cargo test -p lumelog-app` 20 pass（新 4 个 `scan_filter_*`：AND 保留行集/升序、cu16 区间、取消早停、超 cap 截断）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；前端无改动。

### Task 4. `doc_lines_at` 按需取子集行文本
**Files:** Modify `app/src-tauri/src/commands.rs`（新增纯函数 `gather_lines(&mut DocFile, &[u32])` + `#[tauri::command] doc_lines_at` + `doc_lines_at_tests`）；Modify `app/src-tauri/src/lib.rs`（注册）；Modify `dto.rs`（剥除 IndexedText/LineContentPayload 最后两处 `#[allow(dead_code)]`，已全部消除）。
**Why:** 过滤子集视图只渲染命中行，需按稀疏原始行号批量取文本（守 §3，不驻留全文）。`gather_lines` 逐行 `chunk_at(i,1)` 并按 `loadWindow` 同法去尾换行（`\n` 然 `\r`），与 `filter_run` 的 cu16 区间逐字符对齐；`indices.len()>MAX_CHUNK_LINES` → `invalid_argument`。
**验证:** `cargo test -p lumelog-app` 23 pass（新 3 个 `gather_lines_*`：子集取回、CRLF 去尾、超 cap 拒）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；前端无改动。

### Task 5. 前端 IPC 桥接（`ipc.ts`）
**Files:** Modify `app/frontend/src/ipc.ts`（新增 5 个类型 `FilterCondition`/`Cu16Range`/`LineHit`/`FilterStats`/`IndexedText` + 3 个包装 `filterRun`（双 Channel、解为 req_id）/`filterCancel`/`docLinesAt`，均 camelCase 对齐 dto.rs）；Modify `app/frontend/src/ipc.test.ts`（+2 例：包装为函数、三复用错误码有中文）。
**Why:** spec §4.3—镜像 `canParse` 双 Channel 形状；`invalid_pattern`/`unknown_request`/`invalid_argument` 已在既有联合与中文表，无需新增错误码。
**验证:** `npm --prefix app/frontend test` 41 pass（ipc 7→9）+ `run build`（tsc 通过，41 modules）。

### Task 6. `listview.ts` 子集视图 + 高亮切分
**Files:** Modify `app/frontend/src/listview.ts`（新增导出纯函数 `sliceLineTextByRanges(text, Cu16Range[])->TextSeg[]`；ListView 新增子集视图态 `hits/hideNon/hitMap` + `setView(hits,hideNon,highlight)` + `scrollToHit(i)` + `viewTotal()`；render 分支子集/连续，子集走 `opts.loadLines`(doc_lines_at) 按可见窗口稀疏取文本、缓存按原行号键共享；paint/paintSubset 用 `renderText` 叠加 `.line-hl` span）；Modify `app/frontend/src/listview.test.ts`（+5 `sliceLineTextByRanges_*`）。
**Why:** spec §4.2。cu16 区间用 JS `String.slice` 直切（索引即 UTF-16 码元），重叠/相邻区间先合并去重、越界丢弃（不重复 emit、不在代理对中间切，后端区间按字符对齐）。模式切换重置 renderFirst/Last 强制新窗口（Review Focus 4）；连续快路径不变（仅命中行走切分）。
**验证:** `npm --prefix app/frontend test` 46 pass（listview 5→10）+ `run build`（tsc 通过）；Rust 无改动。

### Task 7. `main.ts` 查询面板（取代旧单框搜索）
**Files:** Modify `app/frontend/src/main.ts`（删 `openSearchFlow/renderSearchShell/runSearch/appendHits` 与 `searchRun`/`MatchJson` 导入；新增查询面板 `openQueryPanel`（多条件行 `addCondRow`/`collectConditions` + “过滤到命中行”/“高亮命中”/“区分大小写” + 应用/上一个/下一个/停止/关闭 + 状态）、`applyQuery`（`filterRun` 流式收集 hits→`onDone` 单点 `list.setView(hits,hide,hl)`、重入守卫、`queryReqId` 接 `filterCancel`）、`cycleHit`、`fetchLines`（`docLinesAt` Promise 包装）；`mountList` 注入 `loadLines`；appbar/命令面板/快捷键 `Ctrl+Shift+F` 改指 `openQueryPanel`；`registerShortcuts` 新增 F3/Shift+F3（无 mod））。
**Why:** spec §4.1。面板统一走 `filter_run`（单条包含=原单模式搜索+高亮），**Ruling：旧 `search_run` 保留注册但退出前端主路径**（不重复异步化，避免两套正则链路）；`queryBusy` 仅在 `onDone`/catch 置否（filterRun 提前解 id）；hits 每 doc 缓存供 F3 循环（`queryHits`/`queryCursor`）。视图切换保留各 doc 的 list 实例，子集态自然持久。
**验证:** `npm --prefix app/frontend run build`（tsc 通过，41 modules，openQueryPanel 已接）+ `npm test` 46 pass；grep 确认 `openSearchFlow/runSearch/renderSearchShell/appendHits/searchBusy` 已清除、`jumpToLine` 仍被 Ctrl+G 复用；无新单测（DOM/IPC 密集，GUI 手工验收留 Task 8）。

### Task 8. 样式 + 全量验收
**Files:** Modify `app/frontend/src/styles.css`（查询面板 `.query-conds`/`.query-cond`/`.query-chk` 与高亮 `.line-hl`（半透明琥珀色，三主题通用无需 per-theme token）；旧 `.search-head input` flex 仅作用文本框，新增 `.query-chk input{flex:0 0 auto}` 防勾选框拉伸）。
**Why:** spec §7。面板复用 `#search-panel`（未改 index.html）；条件行走 `.query-conds` 独立滚动列，行多不顶走动作栏。
**手工验收清单（需 `tauri dev`，headless 以单测+tsc 为门）：**① 打开 >200MB 只读日志→Ctrl+Shift+F 查询面板→加 1 条包含正则→勾“过滤到命中行”→只显命中行、行号原值；② 叠加排除字面→AND 生效、计数对；③ “高亮命中”开→命中区间背景色 + F3/Shift+F3 循环；④ 扫描中点“停止”→及时中止保留已得、按钮复位；⑤ 切标签回原 doc→子集视图保留。
**验证（全量四门）:** `cargo test --workspace` 全绿（lumelog-app 23含 scan_filter 4+gather_lines 3、lumelog-core 68含 filter 10、lumelog-can 集成套件、cli_smoke 9/1 ignored、docfile/proptest）+ `cargo clippy --workspace --all-targets -- -D warnings` 净；`npm test` 46 pass + `run build`（tsc 通过）。

## 2026-10-25 — 收尾核查：修复 `main` 上 canpanel.ts 回归（build 断）

**背景：** Plan 3 合入 main 后的全量回归核查。发现 `main`（merge `7d8c79b`）的 `app/frontend/src/canpanel.ts` 中 `onScroll` 调用 `this.paintNow()`，但 `paintNow()` 方法定义未写入——修复波后续提交 `90278a5` 当时只持久化了 onScroll 那一行、`render()`+`paintNow` 定义那半因编辑器保存间歇失败未落盘（当时“build 42 modules”为陈旧内存视图，非提交 blob），导致 `tsc` 报 TS2551（vitest 不跑 DOM 路径故未拦）。**验证发现：**`npm run build` 在 main 上失败。
**Files:** Modify `app/frontend/src/canpanel.ts`（补全 `paintNow()` 定义 + `render()` 的 rAF 改调 `paintNow()`，与已在的 `onScroll` 调用合并为单帧重绘）。走分支 `fix/canpanel-paintnow` → merge main（不直提 main）。
**验证：** `cargo test --workspace` 全绿（lumelog-app 12 + lumelog-can 全部 golden/candump/asc/regex/cli/proptest 套件 + lumelog-core 58 + chunk/cli/docfile/encoding 集成，1 ignored=手动 1GiB）；`cargo clippy --workspace --all-targets -- -D warnings` 净；`npm --prefix app/frontend test` 39 pass + `run build`（tsc 通过、41 modules）。教训：保存间歇失败时必须以 `git diff`/`tsc` 为准复核，不信任工具视图。

## 2026-10-25 — Plan 3 M2 CanPanel + IPC（feat/m2-can-panel）

**依据：** spec `docs/specs/2026-10-24-lumelog-v1-design.md` §7.4/§9；计划 `docs/plans/2026-10-25-m2-can-panel-ui.md`（把 `lumelog-can` 引擎接入 Tauri 壳 + CanPanel）。用户批复：用 TanStack、纳入 `can_decode_snippet`、过滤范围 ID/消息名/信号条件/时间窗口。

### 终审修复波（CodeReview 全分支 → Request changes，0 Critical / 6 Important / 7 Minor）
**Files:**
- Modify: `app/src-tauri/src/commands.rs`（① `can_parse` 同步 prologue 只做校验、随即 `tauri::async_runtime::spawn_blocking` 后台解码并**立即返回 req_id**——解码移出主线程、UI 不再冻结、流式批次实时可见；② `doc_lines`（整文件 `Vec`）重写为惰性 `DocLines` 迭代器，一次只持有一个 `MAX_CHUNK_LINES` 窗口（`chunk_to_lines` 抽出共享），符 §3“never hand the whole file over”；`AppHandle`+`Manager` 供 worker 结束 `end_search`；regex 用一次性 `RegexSource::new(empty)` 预校验；`#[allow(too_many_arguments)]` IPC 签名）
- Modify: `app/src-tauri/src/commands.rs`（`can_parse_tests` 三例改喂 `DocLines::new(Arc::new(Mutex::new(doc))).collect()`）
- Modify: `app/frontend/src/main.ts`（① 恢复“停止”：`parseActive` 拿到提前返回的 req_id 存入 `canReqId`，`onCanRunClick` 在 `canParsing` 时调 `canCancel`，`canParsing` 仅在 `onDone`（含取消）置否；④ `decodeSelection` 传 `sourceKind`（ASC 选中不再误当 candump）；⑤ 重入守卫移进 `parseActive` 开头（palette `can-parse` 无法并发灌帧）；Minor：`store.clear` 前先校验源/正则、`switchCanView` 复用已注册 store、清除/切换过滤时复位 `signalOp` 下拉）
- Modify: `app/frontend/src/canpanel.ts`（③ 表头 `hrow` 去 `can-row`（`position:absolute` 会抽流致 `.can-thead` 塌陷盖首行）单列 `renderHeader`；⑥ `FrameStore.revision` + 缓存 `cachedRows/cachedTable` 按 (store,rev,filter) 失效，`render()` rAF 合并 `onBatch` 突发，滚动路径 first/last 未变短路——去 O(n²) 重建）
- Modify: `app/frontend/src/canpanel.test.ts`（加 `frame_store_revision` 例）
- Modify: `app/frontend/src/styles.css`（③ `.can-hrow` 补 `height:20px`+`white-space:nowrap`，独立成流并与 `.can-row` 列对齐）

**Why:** 终审 6 项 Important 阻塞 merge，逐条修复。①②同源——同步命令既冻结主线程又让 req_id 只在结束时可得（取消形同虚设），一并异步化后取消才真实可用（推翻 Task 7 的“不提供停止”Ruling）。**Ruling（Minor 分诊）**：扩展帧 id 两层语义（依 Task 2 DBC bit31 还原，展示层不重复解码，改动会牵动 DTO 与已测夹具）、远程帧带数据解全 0 信号（can 语义边界、v1 展“无数据”已不崩）、DBC 只增不减（用户显式导入、数量极少）、非法过滤值静默忽略（`parseNum` 返 undefined 视作无上/下界，YAGNI）——四项均判为可在 M3 处理、非阻塞，按 final-review 规则记此 park 而非塞进本次修复波。**验证：** `cargo test -p lumelog-app` 12 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净；`npm --prefix app/frontend test` 39 pass（canpanel 2→3）+ `run build`（tsc 通过，41 modules）。

**定向复审（CodeReview 子代理，fix range a5d27a6..6f055cd）：** 6 项 Important 全部 ADDRESSED，无新增 Critical/Important。唯一新 Warning：⑥ 把 `render()` 改为 rAF 合并后，`onScroll` 自身已在 rAF 内又调 `render()` → 双层 rAF、纯滚动多一帧延迟。**后续修正**：抽出 `paintNow()`，`render()` 与 `onScroll()` 的 rAF 均直调它（滚动不再回绕 `render()`），保持单帧重绘；`npm test` 39 pass + `run build`（42 modules）重跑净。结论：可 merge。


### Task 7. main.ts 集成 CanPanel（报文 dock + 双向联动）
**Files:**
- Modify: `app/frontend/src/main.ts`（导入 CAN 命令 + `CanPanel/FrameStore` + `CanFilter`；报文 dock（源选择 candump/asc/正则 + 导入DBC + 解析/识别选中）+ 过滤栏（ID/消息/信号条件/时间窗）；每 docId 一份 `FrameStore`/`CanFilter`，共享一个 `CanPanel` 按活动文档重挂；行点击→`revealSourceLine`（列表 0-based、CodeMirror 1-based）；选中文本→`canDecodeSnippet`；appbar “报文面板”按钮 + 4 条 palette 命令；`handleClose` 清理 CAN 映射）
- Modify: `app/frontend/src/styles.css`（`#can-dock`/`.canpanel`/`.can-*` 确定高度 flex 链 + `.list-flash`）

**Why:** spec §7.4 CanPanel 接入主界面。行号对齐是 M2 验收核心：`FrameJson.lineNumber`（1-based）→ 列表 `revealLine(lineNumber-1)`（0-based）/编辑器 `revealLine(lineNumber)`。**Ruling（取消）**：`can_parse` 与 `search_run` 同为同步命令，只在整个扫描完成后才返回 req_id、且循环期间持有文档锁，因此前端无法在流式中途拿到 id 去 `can_cancel`——与仓内已有的 search-cancel 推诿（“需异步搜索”）同理，本次不提供会空转的“停止”按钮，改为解析中显示“解析中…”并提示；`can_cancel` 命令/包装保留为真实 API（已测），待 `can_parse` 异步化后接入。
**验证:** `npm --prefix app/frontend test` 38 pass + `npm --prefix app/frontend run build`（tsc 通过，41 modules，canpanel+table-core 入 bundle）；`cargo test -p lumelog-app` 12 pass + `cargo clippy --workspace --all-targets -- -D warnings` 净。
**手工验收（需 `tauri dev`，headless CI 无法跑 GUI）：**① 打开 `crates/lumelog-can/tests/data/candump_basic.log` → 报文面板 → 导入 `sample.dbc`（EngineData/ExtFrame/MuxedMsg，1 处坏 SG_ 告警仍宽容导入）→ 源 candump → 解析：表格出帧；② 点行→跳回源码行（闪烁）；③ ID 区间过滤生效；④ 展开行显 Speed 信号 physical/raw；⑤ 错误/远程帧行不崩（dataHex 空显 –）；⑥ 选中一行→“识别选中”弹层显解码帧。⑥需编辑器环境。无 GUI 时以单测+tsc 作为门。

### Task 6. CanPanel 组件（table-core 列模型 + 行窗口虚拟滚动 + revealLine 联动）
**Files:**
- Create: `app/frontend/src/canpanel.ts`（`FrameStore` 累积批量/`all`/`clear`/`length` + `CanPanel` 手写 DOM 虚拟表：行号/时间/通道/ID/消息/DLC/信号/原始数据 8 列，表头取 `getFlatHeaders()`，体只画 `visibleWindow` 窗口 + 扩展子行，行点击→`onRowActivate(1-based lineNumber)`，ID hex/dec + 时间绝对/相对 + ms/µs 切换）
- Create: `app/frontend/src/canpanel.test.ts`（`FrameStore` 2 例，DOM-free）
- Modify: `app/frontend/src/listview.ts`（`revealLine(index0)`：`scrollToLine` + 一次闪烁高亮，`paint` 内施加、定时器清除、`destroy` 清理）
- Modify: `app/frontend/src/editor.ts`（`EditorHandle.revealLine(line1)`：`doc.line` 钉位 + `dispatch` selection + `EditorView.scrollIntoView`）
- Modify: `app/frontend/package.json` + `package-lock.json`（`@tanstack/table-core ^8`）

**Why:** spec §7.4 报文表格。用户定使用 TanStack—但 table-core 无框架适配器时 `createTable` 需受控 `state`，故首次捕获特性默认 `initialState`、后续回传作 `state`（空 state 会致特性首次 `getState()` 崩）；无 `flexRender`，表头文本直接取 `columnDef.header`（字符串）。行窗口沿用 `listview.visibleWindow`。闪烁高亮放在 `paint` 内因目标行可能还在异步 fetch。`canpanel.css`/`.list-flash` 样式随 Task 7 挂载一并补（未挂载时不影响逻辑）。
**验证:** `npm --prefix app/frontend test` 38 pass（新 `canpanel.test.ts` 2 例）+ `npm --prefix app/frontend run build`（tsc 通过，38 modules；canpanel 待 Task 7 接入才入 bundle）。

### Task 5. CanPanel 视图过滤引擎（纯函数）
**Files:**
- Create: `app/frontend/src/canfilter.ts`（`CanFilter` 接口 + `applyCanFilter(frames, f)` 纯谓词）
- Create: `app/frontend/src/canfilter.test.ts`（7 例）

**Why:** spec §7.4 / 用户批复的过滤范围（ID 区间/消息名/信号条件/时间窗口）。纯函数不改入参数组与帧对象（视图级过滤不动行索引）；ID 闭区间且 `idFrom>idTo` 直接不匹配（非法区间不抛错）；时间窗口下 `timestampMs` 缺失的帧被排除；信号 `==` 用 `Object.is` 钉死浮点语义。各轴 AND。
**验证:** `npm --prefix app/frontend test` 36 pass（新 `canfilter.test.ts` 7 例：no_filter/id 区间含单边界与反转/msg_name/signal 条件/time_window/组合 AND/不变更）+ `npm --prefix app/frontend run build`（tsc 通过，39 modules）。

### Task 4. 前端 `ipc.ts` CAN 桥接 + 新错误码
**Files:**
- Modify: `app/frontend/src/ipc.ts`（`SignalValueJson`/`FrameJson`/`DbcMsgSummary`/`DbcErrorJson`/`DbcInfo`/`CanStatsJson` interface（camelCase 对齐 `dto.rs`）+ `IpcErrorCode` 联合加 `dbc_syntax`/`bad_regex`/`regex_compile`/`source_format` + `IPC_ERROR_ZH` 四条中文 + `dbcImport`/`canParse`（双 Channel 抄 `searchRun`）/`canCancel`/`canDecodeSnippet` 包装）
- Modify: `app/frontend/src/ipc.test.ts`（`describe("CAN ipc bridge")` 两例：错误码含中文且 detail 代入、四包装均为函数）
- Modify: `Cargo.lock`（补记 Task 1/3 已提交的 `lumelog-can` 依赖 + `tempfile` dev-dep 的锁）

**Why:** spec §9 要求前端与 Rust DTO 字段逐一对齐、错误码→稳定中文文案；`canParse` 沿用 `search_run` 的批量流式双通道形态，`dbcId`/`regex` 缺省以 `null` 传递匹配 Rust `Option` 参数。
**验证:** `npm --prefix app/frontend test` 29 pass（ipc.test.ts 由 5→7，新 CAN 两例由红转绿）+ `npm --prefix app/frontend run build`（`tsc --noEmit` 通过，38 modules transformed）。

### Task 3. `can_parse` 流式命令 + doc_lines + can_cancel + can_decode_snippet
**Files:**
- Modify: `app/src-tauri/Cargo.toml`（dev-dep `tempfile = "3"`）
- Modify: `app/src-tauri/src/commands.rs`（`doc_lines`（`DocFile` 分块→`Vec<Line>` 1-based）、`parse_frames`（`&mut dyn FrameSource` 批量+逐帧取消）、`can_parse`/`can_cancel`/`can_decode_snippet`）+ 4 单测
- Modify: `app/src-tauri/src/lib.rs`（注册三命令）

**Why:** spec §9 `can_parse` 采 `search_run` 的 Channel/批量/取消骨架（`PARSE_BATCH=512` 防 IPC 风暴、逐帧查共享 cancel 标志）；行数按 `stats()->SourceStats`。`can_decode_snippet` 支撑§7.4 “识别为报文”（选中行走单行源）。接入后剥除 Task 1/2 的 stale `#[allow(dead_code)]`。
**验证:** `cargo test -p lumelog-app` 12 pass（新：`doc_lines_preserves_line_order`（CRLF 保序/去行尾）、`parse_frames_decodes_candump_and_counts_skips`（2 解/1 跳/1.5s→1500ms/1-based 行号）、`parse_frames_stops_on_cancel`（早停不 panic）、`frame_json_reconstructs_data_hex_for_full_payload`（dlc=64→128 hex 不越界））+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净 + `cargo check --workspace` 通过。

### Task 2. DbcStore + `dbc_import` 命令
**Files:**
- Modify: `app/src-tauri/src/state.rs`（`AppDocs` 加 `dbc: Mutex<HashMap<u64, Arc<Database>>>` + `next_dbc_id` + `insert_dbc`/`get_dbc` + `dbc_store_roundtrip` 单测）
- Modify: `app/src-tauri/src/commands.rs`（`import_dbc_info`（读文件 + `from_utf8_lossy` + `parse_lenient`）、`dbc_summaries`（报文行扩展 id 按 bit31 还原）、`#[tauri::command] dbc_import`）+ 2 单测
- Modify: `app/src-tauri/src/lib.rs`（注册 `dbc_import`）

**Why:** spec §9 `dbc_import` → `{dbc_id, messages, errors}`。走宽容解析使单行坏构造不致整库导入失败（§7.1）；缓存 `Database` 供 `can_parse` 按 `dbc_id` 取用。
**验证:** `cargo test -p lumelog-app` 8 pass（新：`dbc_store_roundtrip`、`dbc_import_reads_sample_dbc`（EngineData 保留 2 信号/1 个 `bad SG_` 告警/ExtFrame id=2147484928/MuxedMsg 3 信号）、`dbc_import_missing_file_is_io_error`）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净。

### Task 1. 接入 lumelog-can + CAN DTO + from_can
**Files:**
- Modify: `app/src-tauri/Cargo.toml`（加 `lumelog-can` 路径依赖）
- Modify: `app/src-tauri/src/dto.rs`（`SignalValueJson`/`FrameJson`/`DbcMsgSummary`/`DbcErrorJson`/`DbcInfo`/`CanStatsJson` camelCase serde + `frame_json`/`signal_value_json` + `IpcError::from_can` + 5 单测）

**Why:** 接口先行，定住 Task 2/3 命令依赖的稳定 DTO 与错误映射（spec §9 code 契约）。按真实 crate API 修正了计划臆造项：`Line=(u64,String)` 行号由调用方提供、计数走 `stats()->SourceStats`、`Frame` 无 `is_extended`（`FrameJson` 不带）、`SignalValue.unit` 为 `String`；`timestamp` 秒→`timestampMs` 毫秒。
**验证:** `cargo test -p lumelog-app can_tests` 5 pass（字段映射/sample.dbc 信号解码含 CoolantTemp raw=90→"Normal"/error 帧空数据/from_can 码稳定/camelCase 序列化）+ `cargo clippy -p lumelog-app --all-targets -- -D warnings` 净（CAN 条目未接入命令前加带注释 `#[allow(dead_code)]`）。

## 2026-10-25 — Plan 3 起草（M2 CanPanel + IPC）

**Files:**
- Create: `docs/plans/2026-10-25-m2-can-panel-ui.md`

**Why:** Plan 2（引擎）已合并 main，起草 M2 另一半的实施计划：`dbc_import`/`can_parse` IPC 命令 + CanPanel 报文表格（列/虚拟滚动/视图过滤/与编辑器双向联动、行号对齐）。导出三件套按 spec §12 留 M3。
**验证:** 纯文档，无代码变更；已按 writing-plans 自审（spec 覆盖 / 签名一致 / 类型一致 / Review Focus 落钉）。计划待用户审阅后执行。

## 2026-10-25 — M2 CAN 引擎（feat/m2-can-engine）

**依据：** spec `docs/specs/2026-10-24-lumelog-v1-design.md` §7；计划 `docs/plans/2026-10-25-m2-can-engine.md`（只做纯 Rust 引擎，IPC/CanPanel 属 Plan 3）。

### 1. lumelog-can 数据模型 + 错误 + workspace 收编
**Files:**
- Modify: `crates/lumelog-can/Cargo.toml`（deps `regex`/`thiserror`（workspace），dev-dep `proptest`，与 lumelog-core 同构）
- Create: `crates/lumelog-can/src/error.rs`（`CanError` 五变体 + `ipc_code()` 钉 spec §9 code 契约）
- Create: `crates/lumelog-can/src/dbc.rs`（`ByteOrder`/`Mux`/`Signal`/`Message`/`Database` 数据模型，解析器 Task 2）
- Create: `crates/lumelog-can/src/frame.rs`（`Frame`/`FrameFlags`/`SignalValue`/`DecodedFrame`/`SourceStats`）
- Create: `crates/lumelog-can/src/lib.rs`（先挂 `error`/`dbc`/`frame`；`decode`/`source` 由 Task 3/4 各自挂入）

**Why:** 先定住后续任务依赖的稳定签名（接口先行），本任务不含算法。
**验证:** `cargo test -p lumelog-can` 2 pass（crate_links + ipc_codes_are_stable）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。修正：`Frame` 含 `f64` 时间戳→只 derive `PartialEq` 不 derive `Eq`。偏离计划一条：proptest 直接入 crate dev-deps（对齐 core）而非 workspace deps。

### 2. DBC 子集解析器
**Files:**
- Create: `crates/lumelog-can/src/dbc/parse.rs`（严格 `parse` 首个坏构造即中断；宽容 `parse_lenient` 记录行号+上下文+kind 并继续。正则驱动行式解析 `BO_`/`SG_`（含 mux `M`/`m<n`、Intel/Motorola、有符号、factor/offset/min/max/receivers）/`VAL_`（延迟回填 value_table）/`VERSION`/`BU_`；`NS_`/`BS_`/`CM_`/`BA_*`/`VAL_TABLE_` 识别并跳过；未知非空行忽略）
- Modify: `crates/lumelog-can/src/dbc.rs`（`pub mod parse;` + re-export）
- Create: `crates/lumelog-can/tests/data/sample.dbc`（含一条故意坏 `SG_`（行 14））
- Create: `crates/lumelog-can/tests/dbc_golden.rs`（6 例：结构/大小端有符号精确值/注释属性跳过/枚举/mux 标记/宽容跳坏行且严格在该行报 DbcSyntax）

**Why:** spec §7.1 的 DBC 子集；严格/宽容两路对应“跳过坏行继续”；`BO_` dlc 与节点间无逗号。Review Focus 4 钉住。
**验证:** `cargo test -p lumelog-can` 8 pass（2 单测 + 6 dbc_golden）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净（引入 `type ValEntry` 消 type_complexity）。

### 4. FrameSource trait + candump ASCII 源（先于 Task 3 执行：无外部工具依赖）
**Files:**
- Create: `crates/lumelog-can/src/source/mod.rs`（`FrameSource` trait（`next_frame`/`stats`）+ `Line=(u64,String)` + 共享 `hex_to_bytes`）
- Create: `crates/lumelog-can/src/source/candump.rs`（`CandumpSource<I: Iterator<Item=Line>>`：`(ts) iface id#data`、无ts→None、iface 尾数字→channel、`#R`→remote、`##<flags 2hex><data>`→FD+brs/esi+长数据、扩展 id；非hex/garbage/error 行跳过计数，空行不计）
- Modify: `crates/lumelog-can/src/lib.rs`（`pub mod source;`）
- Create: `crates/lumelog-can/tests/data/candump_basic.log` + `crates/lumelog-can/tests/candump.rs`（8 例）

**Why:** spec §7.3.1 candump 形式；Review Focus 3（FD/RTR/error 行不污染流、不 panic）。`next_frame` 拉式设默认行为：遇错行内部推进并计数，直到出帧或 EOF。
**验证:** `cargo test -p lumelog-can` 16 pass（+8 candump）+ `cargo clippy --all-targets -- -D warnings` 净。修正：测试里扩展帧 hex 字面量位数写错（`0x1FF_FFFF`→`0x1FFF_FFFF`，解析器无错）；`next_frame` 由 `while let` 改 `for ... by_ref()` 满足 clippy。

### 5. Vector ASC 源（先于 Task 3 执行：无外部工具依赖）
**Files:**
- Create: `crates/lumelog-can/src/source/asc.rs`（`AscSource<I: Iterator<Item=Line>>`：`<base> <chan> <ID>x? <Rx|Tx> <d|r> <dlc> <b0>...`；token0 parse f64 作 timestamp、id 尾 `x`→去 x 按 hex 解析、`d`→逐 token hex 字节（dlc=实际字节数，>64 跳过）、`r`→remote（dlc 取声明值）；`boe`/`bcs`/`error`/header（`date`/`base`）/非帧行跳过计数，空行不计）
- Modify: `crates/lumelog-can/src/source/mod.rs`（`pub mod asc;` + `pub use AscSource`）
- Create: `crates/lumelog-can/tests/data/asc_basic.asc`（date头/空行/普通帧/扩展帧x/remote/boe/base/CAN前缀，decoded=3 skipped=4）+ `crates/lumelog-can/tests/asc.rs`（6 例）

**Why:** spec §7.3.2 Vector ASC 形式；Review Focus 3（ASC 变体帧/非帧行不污染流、不 panic）。**已知限制**：ASC 方言众多，本实现只保证 spec 描述形态 + 夹具；未覆盖变体（如 `CAN` 前缀行、`boe`/`bcs` 状态行、绝对/相对时间基准换算）作跳过处理，date 头不作时间基准解析。短行安全访问用 `toks.get(..)` 杜绝越界 panic。
**验证:** `cargo test -p lumelog-can` 22 pass（+6 asc）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。

### 6. 通用正则源（先于 Task 3 执行：无外部工具依赖）
**Files:**
- Create: `crates/lumelog-can/src/source/regex_source.rs`（`RegexSource<I: Iterator<Item=Line>>`；`new(lines, pattern) -> Result<Self, CanError>`：`Regex::new` 失败→`RegexCompile`，`capture_names()` 缺 `id`/`data` 命名组→`BadRegex`（`ts` 可选）。`parse_line` 为自由函数（避开 `self.lines.by_ref()` 与 `&self` 借用冲突）；id 容忍 `0x/0X` 前缀、data 剔除空格/`:`/`,`/`-` 后走 `hex_to_bytes`、dlc=字节数（>64 跳过）、ts→f64）
- Modify: `crates/lumelog-can/src/source/mod.rs`（`pub mod regex_source;` + `pub use RegexSource`）
- Create: `crates/lumelog-can/tests/regex_source.rs`（7 例：含/缺命名组/编译错/自研格式解码/不匹配行跳过/dlc 由 hex 长度驱动/奇数或非 hex 跳过）

**Why:** spec §7.3.3 通用正则源；Review Focus 5（缺 `id`/`data` 构建期即报错；行不匹配跳过计数；data hex 长度驱动 dlc）。修正：regex 1.13 无 `capture_index`→改 `capture_names().flatten()`；`unwrap_err()` 需 `T: Debug`→给 `RegexSource` derive Debug。
**验证:** `cargo test -p lumelog-can` 29 pass（+7 regex）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。

### 3. 信号位序解码 Intel/Motorola（在 4/5/6 之后执行：需 cantools）
**Files:**
- Create: `crates/lumelog-can/src/decode.rs`（`extract_raw`（Intel LSB-first `start_bit+k`；Motorola DBC 斜线位序：start_bit 作 MSB，字节内向下走、跨到下一高字节 MSB）、`raw_to_signed`（位移符号扩展）、`to_physical`（raw*factor+offset）、`decode_signals`（含 value_table→enum_text））
- Create: `crates/lumelog-can/tests/data/bitorder.dbc`（4 Intel + 4 Motorola 信号，跨字节 len20、有符号负值、factor≠1/offset≠0）
- Create: `crates/lumelog-can/tests/data/golden_bitorder.json`（**cantools 39.4.5 生成的 8 条权威 golden**）+ `crates/lumelog-can/tests/gen_golden.py`（dev 脚本，不进 CI）
- Create: `crates/lumelog-can/tests/bitorder_golden.rs`（手工解析 golden JSON、逐条对拍 raw 精确 + physical 1e-9 容差；无 serde）、`crates/lumelog-can/tests/decode_proptest.rs`（4 个 proptest：Intel 对独立参考式/宽度不溢出/补码往返/物理线性）
- Modify: `crates/lumelog-can/src/lib.rs`（`pub mod decode;`）

**Why:** spec §7.2/§13.1；Review Focus 1（Motorola `@0` 锯齿位序）+ 2（有符号补码 + factor/offset 浮点）。**位序算法经 cantools 39.4.5 golden 逐位对拍通过**（Intel/Motorola × 有/无符号 × 跨字节 len20 × 负值均匹配）。golden 为权威，实现向其靠拢（本次一次即中，未改夹具）。
**验证:** `cargo test -p lumelog-can` 36 pass（+3 bitorder_golden +4 proptest）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。cantools 仅供开发期生成夹具，仓库已提交 golden、后续无需 Python。

### 7. lumelog-can 解码 CLI（M2 引擎验收）
**Files:**
- Create: `crates/lumelog-can/src/bin/lumelog-can.rs`（手工 `std::env::args` 解析、无 clap/serde；子命令 `dbc --file [--lenient]` 输出 `{messages,signals,errors}`、`decode --log --format candump|asc|regex [--regex] [--dbc] [--limit N=20] [--out jsonl|csv]`，`--dbc` 按 can_id 匹配消息并附 `decode_signals` 物理值；默认输出前 limit 帧 + `{decoded,skipped}`；退出码用法错=2、文件/解析错=1）
- Create: `crates/lumelog-can/src/tests_common.rs`（`pub mod tests_common`：`gen_candump(n, seed) -> Vec<GenFrame>` 确定性 LCG 合成 11-bit 标准帧，供 10万帧验收+基准）
- Modify: `crates/lumelog-can/Cargo.toml`（`[[bin]]`）、`crates/lumelog-can/src/lib.rs`（`pub mod tests_common;`）
- Create: `crates/lumelog-can/tests/data/cli_intel.log`（`can0 64#DEADBEEF12345678`→id100 IntelMsg）+ `crates/lumelog-can/tests/cli_can.rs`（7 例：用 `CARGO_BIN_EXE_lumelog-can` 跑真实二进制；dbc 计数/decode 计数带采样/带 dbc 信号物理值与 golden 一致/无参退2/坏 format退2/缺文件退1/decodes_100k_frames_faithfully）

**Why:** spec §7.5 导出 + §12 M2 验收引擎侧。**10 万帧合成 candump 忠实解码**：decoded==100_000、skipped==0、逐帧 id/dlc/data 与生成端一致；吞吐 debug 档 209.8ms (~2.1 µs/帧，release 会更快；UI 流畅 P4 属 Plan 3)。带 dbc 解码物理值与 Task 3 cantools golden 一致（I_S16 raw -16723→physical -8371.5）。
**验证:** `cargo test -p lumelog-can` 45 pass（+2 tests_common +7 cli_can）+ `cargo clippy -p lumelog-can --all-targets -- -D warnings` 净。修正：测试字符串转义多反斜杠致不闭合；clippy manual_map→改 `.map`。

**M2 引擎汇总：** Plan 2 七个任务（数据模型/DBC 解析/位序解码/candump/ASC/正则/CLI）全部完成；引擎侧验收达标（10万帧正确 + golden 对拍）。IPC 命令层与 CanPanel 属 Plan 3。

### 终审修复（CodeReview 全分支审查 → 两条 Important，“绝不 panic”硬约束）
**Files:** `src/dbc/parse.rs`（`build_signal` 拒绝 length==0 或 >64）、`src/decode.rs`（`extract_raw` 入参防御 `length.min(64)` 钳位）、`src/source/asc.rs`（remote 声明 dlc>64 → 跳过）。
**Why:** 终审发现畸形 DBC `SG_ ...|65@`（移位 ≥64 debug panic）与 ASC remote `Tx r 200`（下游 `data[..dlc]` 越界 panic）两处 panic 路径，违反 Global Constraint“绝不 panic”。三处各加一道守卫（parse 拒范围 + decode 钳位为双保险 + asc 限幅），新3 个回归测试钉住（`signal_length_out_of_range_is_rejected`/`overlong_signal_does_not_panic`/`remote_dlc_over_64_is_skipped`）。
**验证:** `cargo test -p lumelog-can` 48 pass（+3 回归）+ `cargo clippy --all-targets -- -D warnings` 净。

## 2026-10-24 — 界面参考 NoteLume：完整设计系统（feat/m-ui-notelume）

**依据：** 用户指令「界面参考 https://gitee.com/hackerSnail/note-lume 」，经确认采纳「完整设计系统 + 三套主题」。NoteLume 与 LumeLog 同为 Tauri v2 + Rust + Vite + CodeMirror 6 无框架，取其视觉设计语言（非 Markdown 功能）。

### A. 主题基座
**Files:**
- Create: `app/frontend/src/theme.ts`（`resolveTheme`/`nextPref` 纯函数 + `loadPref/savePref/paint/initTheme` 副作用层；三主题 light/dark/vampire + auto 跟随系统；`localStorage` 持久化；`matchMedia` change 重绘）
- Create: `app/frontend/src/theme.test.ts`（`resolveTheme` 显式预设直通 / auto 随系统；`nextPref` 循环序 light→dark→vampire→auto→light）
- Modify: `app/frontend/src/styles.css`（`:root[data-theme]` 三主题 token 层，浅/暗/Dracula 调色板取自 NoteLume；`--font-ui`（Inter/鸿蒙/思源黑，不用宋体）/`--font-mono`（JetBrains Mono/Fira Code）；主题化细滚动条；`box-sizing`；`color-scheme`；现有硬编码配色全迁变量；用 token 给 CodeMirror chrome（gutters/content/cursor/active-line/selection）着色）
- Modify: `app/frontend/src/main.ts`（模块早期 `initTheme()` 绘制；工具条加「主题」循环按钮）

**Why:** M1 交付的是功能骨架，`claude.md` 「自定义主题」仍为待办；先建立可切换的三主题 token 体系作为外壳重构的地基。
**验证:** `npx vitest run` 14 pass（theme 4）+ `tsc --noEmit` 净 + `vite build` OK（styles.css 5.01KB）。

### B. 应用外壳（侧栏 + 检查器 + 可拖分栏）
**Files:**
- Create: `app/frontend/src/shell.ts`（`clampWidth` 纯函数 + `makeResizable` 分栏拖拽（pointer 捕获/钳位/持久化）+ `loadFlag/storeFlag` 收放态持久化 + MIN/MAX 宽度常量）
- Create: `app/frontend/src/shell.test.ts`（`clampWidth` 区间/越界/NaN/锁定；`loadFlag` 无存储回落默认）
- Modify: `app/frontend/index.html`（预绘制内联主题脚本防 FOUC；根容器 `#root`→`#app`；`lang="zh"`）
- Modify: `app/frontend/src/styles.css`（容器选择器 `#root`→`#app`；新增 `.workspace`/`.sidebar`/`.inspector`/`.center`/`.pane-resizer`/`.panel-title`/`.side-item`/`.insp-*` 布局与主题化样式，维持有界视口确定高度链）
- Modify: `app/frontend/src/tabs.ts`（`TabStrip.list()` 按标签序枚举已打开文档）
- Modify: `app/frontend/src/main.ts`（`layout()` 重构为工具条 + workspace（侧栏|拖栏|center(#tabs+搜索面板)|拖栏|检查器）+ 状态栏 + toast；新增 `refreshSidebar/updateInspector/refreshPanels/toggleSidebar/toggleInspector/mkBtn`；激活/关闭/切编码/列表窗口失效时刷新面板；侧栏列已打开文档，检查器展示模式/编码/行尾/总行数/已索引/⚠无法映射/路径）

**Why:** 对齐 NoteLume 的三栏外壳（左导航 + 右检查器）；日志场景侧栏用实时的「已打开文档」列表（前端 `docStates`/tabs 本就权威，不新增后端 IPC；真正的最近文件需 `doc_list` 持久化，归后续）。检查器集中呈现 §5.4 ⚠ 详情。
**验证:** `npx vitest run` 19 pass（shell 5）+ `tsc --noEmit` 净 + `vite build` OK（css 6.58KB）。

### C. 命令面板（Ctrl+Shift+P）
**Files:**
- Create: `app/frontend/src/palette.ts`（`Command` 接口 + 纯函数 `fuzzyScore`（大小写不敏感子序列，前缀/连续/紧凑加分，非子序列返 null）+ `filterCommands`（空查询按原序全列、否则按分降序））
- Create: `app/frontend/src/palette.test.ts`（8 例：空查询=0 / 非子序列=null / 大小写 / 前缀胜于分散 / 排序 / 全列 / 空结果 / 子集）
- Modify: `app/frontend/src/main.ts`（`buildCommands()` 命令集：打开/保存/另存/搜索/跳行/关闭/侧栏/信息/主题×4；`openPalette()` 覆盖层：模糊过滤 + ↑↓/Enter(IME 安全)/Escape + 背板点击关闭 + 选中高亮）；`registerShortcuts` 新增 Ctrl+Shift+P
- Modify: `app/frontend/src/styles.css`（`.palette-overlay` 居中覆盖 + `.palette-box/input/list/row/hint` + 选中 accent + 空态“无匹配命令”）

**Why:** 对齐 NoteLume 的命令面板；把已实现的打开/保存/另存/跳行/搜索/主题/面板收放聚合为可模糊检索的统一入口。评分/过滤为纯函数可 headless 测（与 listview/ipc 同构）。未重复绑 Ctrl+Shift+S（已为另存），侧栏/信息切换走工具条按钮 + 面板。
**验证:** `npx vitest run` 27 pass（palette 8）+ `tsc --noEmit` 净 + `vite build` OK（css 7.58KB）。

### D. 工具条即标题栏（无边框窗口）
**Files:**
- Modify: `app/src-tauri/tauri.conf.json`（主窗口 `decorations: false`，工具条上沿即窗口顶边，对齐 NoteLume 无边框观感）
- Modify: `app/src-tauri/capabilities/default.json`（新增 `core:window:allow-start-dragging/minimize/toggle-maximize/maximize/unmaximize/close/is-maximized` 权限，放行前端自绘窗口控制）
- Modify: `app/frontend/src/main.ts`（`layout()` 工具条改为「应用名 + 动作按钮 | `data-tauri-drag-region` 弹性拖拽区 | 窗口按钮」；`mkWinBtn` 最小化/最大化/关闭；`winAction` 经 `getCurrentWindow()` 驱动且 try/catch 回落 toast；`detectChrome()` 仅在 Tauri 宿主加 `has-custom-titlebar` 并按 UA 标 `data-tauri-platform`）
- Modify: `app/frontend/src/styles.css`（`.titlebar-drag` flex-1 拖拽区；`.win-btns` 默认隐藏、`html.has-custom-titlebar` 才显；`.win-btn` 扁平 42×30 + hover `--bg-hover`、`.close:hover` `--danger`；移除失效 `.appbar .spacer`）

**Why:** 对齐 NoteLume 无边框、工具条兼作标题栏的一体化顶栏。窗口按钮仅在真实 Tauri 宿主出现（浏览器 `vite dev` 无宿主时 `getCurrentWindow()` 抛错 → 回落 toast，按钮也隐藏），拖拽只落在中间弹性区，两侧按钮不受 `data-tauri-drag-region` 干扰仍可点击。
**验证:** `cargo check -p lumelog-app` 净 + `npx vitest run` 27 pass + `tsc --noEmit` 净 + `vite build` OK。拖拽/双击最大化/三按钮的窗口交互属 GUI 手动冒烟（`npm run tauri dev`），headless 不可测。

### E. 收尾与全量验证
**Files:**
- Modify: `docs/claude.md`（功能清单拆分并勾选：「自定义主题」→ 已完成（三主题 + 持久化 + 无边框标题栏 + 命令面板）；「快捷键配置同步」单列为待办）

**Why:** UI 重构 `feat/m-ui-notelume` 四任务（主题基座 / 应用外壳 / 命令面板 / 工具条即标题栏）全部交付，回写功能清单与实况一致。
**验证:** `cargo test --workspace` 全绿（lumelog-core 58 单测 + chunk/cli/docfile/encoding 集成测试）+ `cargo clippy --workspace -- -D warnings` 净 + 前端 `vite build` OK + `npx vitest run` 27 pass。窗口拖拽/最大化/关闭为 headless 不可测的 GUI 项，留 `tauri dev` 手动冒烟。

## 2026-10-24 — M1 全分支终审 fix wave（final whole-branch review）

**Files:**
- Create: `app/frontend/src/styles.css`（185+20 行有界视口布局）、`app/frontend/src/vite-env.d.ts`（`vite/client` 类型，使 CSS import 过 tsc）
- Modify: `app/frontend/src/main.ts`（`import "./styles.css"`；Ctrl+G 跳行小输入框 + Ctrl+Shift+S 另存走 `save` 对话框；`appPing()` 计时终点；只读/编辑两路 `invalidCount` 常驻 ⚠；`saveActive/afterSave` 携带 `target` 路径重绑；DocState 加 `invalid`）
- Modify: `app/frontend/src/listview.ts`（`loadWindow` 类型加 `invalidCount` + `onInvalidCount` 回调；删 inline height 交 CSS；catch 复位 `renderFirst/Last` 防短路）
- Modify: `app/frontend/src/statusbar.ts`（编码名旁常驻 `⚠ {n}` + `setInvalidCount`，`clear` 复位）
- Modify: `app/src-tauri/src/commands.rs`（`MAX_CHUNK_LINES=20000` + `doc_chunk` 上限守卫）
- Modify: `crates/lumelog-core/src/{error.rs,doc/save.rs}` + `app/src-tauri/src/dto.rs`（`Conflict` 改结构体变体携带 `unmappable`；`save_text` 把 `encode_all` 移到冲突门之前使单确认「知情」；`from_core` 中文 detail 合并两门）
- Modify: `crates/lumelog-core/src/bin/lumelog.rs`（`SIZE_LIMIT` `u64::MAX`→`u32::MAX as u64`，stat 阶段快拒 >4GiB）
- Modify: `.github/workflows/release.yml`（资产上传 `find|while` 改进程替换 + `fail` 标志，任一失败 `exit 1` 使 job 失败）
- Modify: `docs/test-checklist.md`（P1 门槛回写 spec 原值 ≤800ms；P1/P2 诚实标 **未验证**；冲突改单确认描述；另存/Ctrl+G 入冒烟；拖放/最近/Save-As 重绑记 §4 deferred）

**Why:** 逐任务门禁因 DOM/交互 headless 不可测而漏掉跨层缝隙；whole-branch 终审暴露 1 Critical + 4 Important + 若干 Minor，一波修完再单点 scoped 复审。

**Findings 处置：**
- **C-1（Critical，修）**：前端原本零 CSS，`.listview` `height:100%` 在 auto 高度祖先里退化 → 撑满 spacer 全高 → `visibleWindow` 一次索取整文件，破 M1 旗舰「1GB 只读滚动」演示。根因修 = styles.css 从 `#root` 起每层给定确定高度；壳侧 `MAX_CHUNK_LINES` 兜底防线；N-4 fetch 失败复位窗口界防卡死。
- **I-1（修）**：plan 钉单 `overwrite_policy` 旋钮耦合冲突门 + 不可映射门；原 `Force` 单确认跨两门 → 用户盲接受不可逆 `?` 覆写。改为 `save_text` 先 `encode_all`（纯、无落盘副作用）再在 `Conflict` 里携带 `unmappable`，前端一次「知情」确认披露全部后果；+回归测试 `conflict_reports_unmappable_count_too`。
- **I-2（修）**：spec §12 M1 验收明列「另存」、§8 明列 Ctrl+G，原前端缺入口。补 Ctrl+Shift+S 另存（`save` 对话框 + `afterSave` 重绑 tab）+ Ctrl+G 跳行内联小输入框（不用 `window.prompt`，WKWebView 不可靠）。拖放/最近 20 非 M1 项 → defer Plan 2。
- **I-3（修）**：checklist 把 P1 误写 ≤1s（spec 实为 ≤800ms），且 P1/P2 本属 GUI 计时 headless 不可测——诚实标未验证，`app_ping` 接线为 P1 计时终点。
- **I-4（修）**：spec §5.4 要求每块 `invalid_count>0` 时状态栏常驻 ⚠；原只读列表丢弃 invalidCount、编辑模式仅一次性 toast。改为两路都透传 → statusbar 常驻 ⚠，随 tab 切换按 doc 恢复。

**Rulings（残留 defer，非阻塞）：** N-1 async 命令化、N-2 UTF-16 整文件、N-6 CSP、N-9 CI-canary 等 Minor 属打磨/加固，不进本 wave；Save-As 后壳侧 doc 仍绑原文件（编码切换重读原内容）为已知 v1 简化，记 checklist §4 归 Plan 2。

**验证:** `cargo clippy --workspace --all-targets -- -D warnings` + `cargo test -p lumelog-core` + `npx vitest run` + `npm run build` 全绿（见下方 commit）。

## 2026-10-24 — Task 11：M1 集成验收 + CI + 发布物（Plan 1 收尾）

**Files:**
- Create: `docs/test-checklist.md`（三平台 P1–P6 实测记录表 + headless 复跑命令 + GUI 冒烟人工清单 + 发布物 + deferred）
- Create: `.github/workflows/ci.yml`（三平台 matrix：`cargo test --workspace` + `cargo clippy --all-targets -D warnings` + 前端 `npm ci`/`build`/`vitest`；bench 仅 workflow_dispatch 不进 PR 门禁）
- Create: `.github/workflows/release.yml`（tag v* 四 target 打包；publish 双重门控 `workflow_dispatch && inputs.publish=='true'` + `secrets.GITEE_TOKEN`）
- Create: `crates/lumelog-core/src/bin/lumelog-gen.rs`（定种合成日志生成器，与 bench 同源 `tests_common::gen_log`，供 checklist P3/P5 复跑）
- Modify: `app/src-tauri/tauri.conf.json`（`bundle.active=true`；targets nsis/msi/dmg/deb/appimage；icon 列表；`webviewInstallMode=downloadBootstrapper`；identifier `com.lumelog.app`→`com.lumelog.desktop` 避开 macOS bundle 扩展冲突）
- Create: `app/src-tauri/icons/*`（`npx tauri icon lumelog-source.png` 生成全套 png/icns/ico）
- Modify: `docs/claude.md`（「流式加载大文件」`[ ]`→`[x]`，加 M1 交付注）

**Why:** M1 里程碑需把散在各任务的验收收敛成一张可复跑、可门禁的清单 + 三平台 CI + 可发布产物。性能门槛原值锁在 spec §2，checklist 只填实测数字不改门槛。

**Rulings:**
- **测量口径**：P3/P5 记录为 **CLI 全进程 end-to-end**（含进程启动 + 建全行索引 + 命中逐行写 stdout），比 criterion 隔离口径保守仍达标。语料须为已落盘静止文件——刚生成即测曾因读操作与脏页回写争用测得 5.9s/26.4s 虚高，落盘后复测 P3 528/654ms、P5 1513ms（16,948 命中）。
- **图标**：ImageGen 额度不可用，改为提交手绘源图 `lumelog-source.png` + `tauri icon` 生成的平台图标全套；一次性生成脚本（pngjs 深路径依赖）与临时测量 harness 均为 scratch，验收后不入库（`pngjs` 已 `npm uninstall` 还原 package.json/lock）。
- **publish 是 outward 副作用**：release.yml 上传 gitee releases 须维护者手动 dispatch + 批准，不落入自动流，符合 SDD「worktree 外副作用」停止点。
- **流式索引 / GUI 级 P1·P2**：threaded doc_open + 8MB 进度 tick 与冷启动/首屏秒表测属人工 GUI 冒烟，checklist §2/§4 记 deferred（Plan 2/3）；headless P3 已证明索引本身达标，UI 联调不阻塞本计划收尾。

**验证:**
- `npx tauri build`（Windows，二次固化 identifier）成功产出：NSIS `LumeLog_0.1.0_x64-setup.exe` **2.59 MiB** + MSI `LumeLog_0.1.0_x64_en-US.msi` **3.80 MiB**（P6 门槛 ≤15MB ✓）
- 1GB 定种语料 `gen_log(1024)` = 926 MiB / 16,777,217 行；实测填 checklist §1：P3 654ms / 峰值RSS 63MB（index-floor 64MB）· P4 p95=0.230ms · P5 1513ms（criterion 纯扫描 ~580ms）——**P3/P4/P5/P6 全部达标**
- ci.yml / release.yml 语法自检（workflow_dispatch 就位；bench 不进 PR）；macOS/Linux 实测由 CI 产物后补测，不阻塞本计划收尾

**M1 状态：** Task 1–10 review clean 并已合并；Task 11（本任务）首轮评审已过 fix loop，待 scoped 复审收尾。核心引擎（编码/索引/取块解码/保存/搜索）+ CLI + Tauri 壳 + IPC + 前端编辑/只读双视图端到端打通；P4/P5/P6 门槛实测通过，P3 索引 headless 通过（UI 级 P1/P2 归后续 GUI 冒烟）。

### Task 11 CodeReview round 1（CHANGES REQUESTED → fix）

评审范围：449c9ae..4754741。无 Critical；2 Important + 2 Minor，均修：
- **#1（Important）** `release.yml`：publish 仅在 `workflow_dispatch` 下运行，而该事件下 `github.ref_name` 是分支名非版本 tag → 会在 Gitee 建出名为分支的 release。修：新增 `tag` 字符串输入，`TAG: github.event.inputs.tag`，脚本内 `test -n "$TAG"` 空值守卫。
- **#2（Important）** `lumelog-gen.rs`：Windows 路径含 `\` 未转义直拼 JSON（`\U`/`\A` 非法转义）→ 输出非合法 JSON。修：逐字符转义 `\` 与 `"` 后再打印（实测 `C:\Users\...` 现输出 `C:\\Users\\...`）。
- **#3（Minor）** `release.yml` job 名渲染 `matrix.platform`（对象→JSON 串不可读）→ 改 `matrix.platform.target`。
- **#4（Minor）** `release.yml` 缺 `actions/setup-node`，与 ci.yml 不一致 → 补 Node 20 step。

验证：`cargo clippy -p lumelog-core --all-targets --release -- -D warnings` CLIPPY_OK；`cargo test -p lumelog-core --release` 57+9+8+1+1 全绿；`lumelog-gen` 实跑输出合法 JSON 已核。

## 2026-10-24 — Task 10：前端只读虚拟列表（ListView）+ shell mode 分流 + P4 bench

**Files:**
- Modify: `app/src-tauri/src/dto.rs`（`DocInfo` 新增 `mode: String`）
- Modify: `app/src-tauri/src/commands.rs`（`EDIT_THRESHOLD = 200MB` + `mode_str()` helper；`doc_open`/`doc_set_encoding` 返回填 `mode`）
- Modify: `app/frontend/src/ipc.ts`（`DocInfo.mode`；新增 `loadWindow(docId,start,count)`——单次 Channel + `doc_chunk`，处理尾 `\n` phantom 行、`count===0` 空窗特判）
- Create: `app/frontend/src/listview.ts`（`ListView implements TabView` + 纯函数 `visibleWindow`）
- Create: `app/frontend/src/listview.test.ts`（5 个 `visibleWindow` 单测）
- Modify: `app/frontend/src/tabs.ts`（泛化：`TabEntry.handle:EditorHandle` → `view: TabView`，新增 `TabView` 接口 `{docId, root, isDirty(), focus(), destroy()}`）
- Modify: `app/frontend/src/editor.ts`（`EditorHandle` 增加 `root: HTMLElement` = `view.dom`，与 `TabView` 契约对齐）
- Modify: `app/frontend/src/statusbar.ts`（新增 `setReadonly(lines)` → `只读 · 共 N 行`）
- Modify: `app/frontend/src/main.ts`（按 `info.mode` 分流 mountList/mountDoc；`editors`/`lists`/`indexed` 三 map；saveActive/changeEncoding/applyMode/handleClose/syncStatus/jumpToLine 全部双视图分支）
- Create: `crates/lumelog-core/benches/chunk_at.rs` + Cargo.toml `[[bench]]`（P4 bench）

**Why:** spec §4.3/A1——>200MB 文档不进 CodeMirror，走固定行高 20px 的虚拟列表，按需 `doc_chunk` 取窗口（±200 行 overscan、rAF 节流、seq 防并发、64MB 侧 LRU 由 core 承担）。mode 由 shell 单点决定（`mode_str(size)`），前端不再各自持阈值，避免壳/前端漂移。

**Ruling:** 流式索引（开线程 + 每 8MB 进度 tick）依 Task 8 Ruling 归 Task 11 GUI 联调；Task 10 保持同步索引，但 IPC Channel 面（`on_index_progress`）与前端 `indexedLines` + "（待索引…）" 占位路径已就绪，Task 11 只需 shell 侧改线程即可接通。

**验证:**
- `npx vitest run`：10 passed（ipc.test 5 + listview.test 5）
- `npm run build`（tsc --noEmit strict + vite）：30 modules，干净通过
- `cargo clippy -p lumelog-app --all-targets -- -D warnings`：APP_OK
- `cargo test -p lumelog-core`：57+9+8+1+1 passed 全绿（bench 新增未波及）
- **P4 实测**（`cargo bench -p lumelog-core --bench chunk_at`，Windows/SSD）：1GB 文件 1000 次随机 600 行取块，**p50=0.153ms · p95=0.230ms · p99=0.259ms**（门槛 p95 ≤16ms，余量约 70×）；criterion 30k iterations 111µs/iter

**headless-deferred（归 Task 11 checklist）:** `tauri dev` 打开 1GB 日志滚动流畅、GBK 不乱码、Ctrl+G goToLine 实际落位、索引进度条 UI。

### Task 10 CodeReview round 1（CHANGES REQUESTED → fix）

评审范围：c61c902..3796355。无 Critical；2 个 Important 均已修：
- **F1** `listview.ts` render/fetchAndRender：`indexed < first`（窗口全在未索引区，Task 11 流式索引路径）时旧代码走 `paint(first, first, …)` 清空可见区，"（待索引…）"占位不显示——违背 Task 8/10 Ruling"占位路径必须已就绪"。修：fetch 条件加 `needEnd > first` 门控，纯占位窗口直接 paint 渲染占位行；删除 fetchAndRender 的 `needEnd<=first` 早退分支。
- **F2** `ipc.ts` `loadWindow`：核实 core `build_chunk` 确实保留每行原始终止符（CRLF 文件每行尾带 `\r`；编辑模式靠 CodeMirror 换行归一化消化，只读列表是裸 DOM 会残留）。修：剥一层尾部 `\r\n`/`\n` 后再按 `\n` split，并逐行剥尾 `\r`。同时修 M2（`payload as ChunkPayload` 强转→`undefined` 窄化）。
- **M1**（随 F1 一并修）：fetch 落回后 `renderFirst/renderLast` 同步为实际 paint 的窗口，防早退判断与 DOM 错位；cache 区间改为按实际到达数据推导（`res.first + lines.length`），不再声称请求区间（防 EOF clamp 后的幽灵缓存命中）。
- **M3**（构造时多取一次 201 行）、**M4**（readonly 下语法下拉点击静默 no-op）：ledger 记 deferred，归 Task 11 GUI 抛光。

验证：vitest 10 passed；tsc strict + vite build 干净（本轮未触 Rust 侧，clippy/test 沿用 commit 3796355 结果）。

### Task 10 round-1 复审（CLEAN）+ round 2 采纳处方

复审判定 F1/F2/M1/M2 全部 ADDRESSED，无新增 Critical/Important；复审另开 2 条不阻塞 Minor，本轮直接采纳其处方原文：
- **Minor-new1**（`ipc.ts`）：逐行无条件剥尾 `\r` 会吃掉混合 EOL 日志里“行内容以裸 `\r` 收尾且无 LF”的字符。修：改为 `split(/\r\n|\n/)`，只把 `\r` 当 CRLF 终止符的一部分处理，裸 `\r` 作为内容保留。
- **Minor-new2**（`listview.ts`）：`cacheStart = Math.min(first, res.first)` 防御方向反了（map 只装有 `[res.first, gotEnd)`，min 会声称 `[first, res.first)` 也在缓存→幽灵命中画空白）。修：`cacheStart = res.first`。
- 另有一条 pre-existing 观察（在途 fetch 落回覆盖 cache 命中绘制，需再滚一次自愈）+ 失败 fetch 无可见反馈：controller 判定归 Task 11（与流式索引/ResizeObserver 一并接），ledger 已记 deferred。

验证：vitest 10 passed；tsc strict + vite build 干净（30 modules）。

## 2026-10-24 — Task 9：前端编辑模式（CodeMirror 6 + Tab + 状态栏）

- 文件：`app/frontend/src/{ipc.ts,encoding-menu.ts,language.ts,editor.ts,tabs.ts,statusbar.ts,main.ts}` + `ipc.test.ts`；`package.json`（+@codemirror/*、@tauri-apps/plugin-dialog、vitest；+test 脚本）；`package-lock.json` 纳入版本库。
- 为什么：实现 spec §8/§4.3/§9——把 Task 8 的 IPC 命令接成可用编辑界面：打开（对话框）→ ≤200MB 进 CodeMirror 编辑、Ctrl+S 保存（冲突/不可映射→确认框）、编码/EOL/语法下拉、dirty 圆点、多标签、行/列状态；>200MB 路由到占位提示（只读虚拟列表属 Task 10）。
- 实现决策：
  - `ipc.ts`：DTO 接口逐字对齐 `dto.rs` 的 serde camelCase；`IpcError{code,message,detail?}` → 中文文案表（覆盖 8 个引擎码 + `not_found/is_directory/permission_denied/unknown_doc/unknown_request/invalid_argument`）；`call<T>` 将任何 rejection 归一化为类型化 `IpcError`（携 `.zh`）；命令包装按 §9 名称，`Channel` 作最后一参；`loadAllText` 循环 `doc_chunk` 拼接全文。
  - **Ruling（包名修正）**：plan Step1 的 `@codemirror/lang-c`、`@codemirror/lang-ini` 均不存在（npm 404）——CodeMirror 官方无 lang-c/lang-ini。C → `@codemirror/lang-cpp`（lezer-cpp 兼盖 C/C++）；INI → 用 `StreamLanguage` 手写简易 mode（不引第三方，合 spec §8 “简易 mode”）。
  - **Ruling（编码切换）**：壳侧 `doc_open` 无 `set_encoding`/编码参数（自动探测），而 core `DocFile::set_encoding` 尚未暴露为 IPC → v1 用“重开 + 用新标签保存”近似（保留行位属 Task 11 GUI 完善）；专 `set_encoding` IPC + 滚动保留缓至 Task 11。
  - 语法高亮：默认 PlainText + log 风格（时间戳/级别/数字/hex，StreamLanguage）+ JSON/C（lezer）+ 自写 INI；扩展名推断 + 状态栏手动切换。标签名以字符串传入（不直接依赖 @lezer/highlight 作声明依赖；HighlightStyle 用 `t.*`）。
  - 未写 CSS 样式表（DOM 结构就位），视觉打磨 + 拖放打开 + 最近 20 文件菜单 + 冲突/不可映射三选完整弹窗缓至 Task 11 GUI 集成。
- 验证：`npm install`（修正后）→ 成功；`npx vitest run` → 5 passed（`ipc_error_code_maps_to_zh_text` 含 8 码全覆盖 + detail 插值 + 未知码回退；`encoding_menu_labels_match_spec` 9 显示名逐个断言）；`npm run build`（`tsc --noEmit` strict + vite）→ 29 模块转换成功，0 error。Step4 `npm run tauri dev` GUI 手测 headless 不可行 → 依 plan 缓至 Task 11。core/app Rust 未动（Stage B 仅前端）。

### Task 9 CodeReview：首轮 SPEC ❌ / Changes requested → fix round 1（2 Critical + 5 Important + 6 Minor + Nit 全修）

首轮 CodeReview（区间 17095e2..064887e）裁定 2 Critical / 5 Important / 6 Minor / 6 Nit。本轮 inline 全修，逐条：
- **C1（必修，spec §4.4）**：`editor.ts` 硬编码 `eol:"LF"` 播种 → 打开 CRLF 文件一次保存即静默改写行尾。修：`doc_open` 于 `state.insert(doc)` 前捕获 `eol_str(doc.eol_style())`，`DocInfo` 新增 `eol` 字段，前端 `eol` 从 `info.eol` 播种（不再硬编码），`docStates.eol` 同步。
- **C2（必修，非可推迟近似）**：编码切换把用户选的标签直接写进 `docStates.encoding` 却不重解码 → 后续 `doc_save` 用错标签静默转码损坏文件，且无 dirty 检查丢改动。修：新增 IPC 命令 `doc_set_encoding`（壳侧 `set_encoding` 清缓存 + `chunk_at` 重读头块 + 返回权威 `DocInfo.encoding`）；前端 `changeEncoding` 走真重解码：dirty 时 `ask` 确认丢弃 → `docSetEncoding` → `loadAllText` → `replaceText`，保存标签恒等于实际解码标签。旧“近似”Ruling 作废。
- **I1**：dirty 圆点不更新——`tabs.refreshDirty` 未写圆点文本。修：`e.dot.textContent = dirty ? "●" : ""`，并在 `openEditable` 接 `onDirty` 首次编辑即刷新。
- **I2**：`setMode` 用 `setState` 重建 state → 丢 undo/scroll 且误置 dirty。修：语言放入 `Compartment`（`@codemirror/state`），`setMode` 改 `view.dispatch({effects: langConf.reconfigure(...)})`，不置 dirty。
- **I3**：高亮有 tag 无颜色（lang-* 只 emit tags）→ 实际不着色。修：`editor.ts` 挂 `syntaxHighlighting(defaultHighlightStyle,{fallback:true})` 与语言并存；`language.ts` 自写 log/INI 用 `HighlightStyle.define` 内联 color，时间戳 token 只吃到末尾（不再 skipToEnd 吞掉同行级别/数字）。
- **I4**：`window.confirm` 在 WKWebView/webkit2gtk 不可靠（常返 false）。修：保存冲突/不可映射、编码切换、关闭脏文档一律改用 `@tauri-apps/plugin-dialog` 的异步 `ask()`。
- **I5**：文档从不释放 → 壳侧 `DocFile`（索引+缓存）泄漏。修：新增 IPC `doc_close`（`state.remove(doc_id)`）；关闭标签、>200MB 拒开路径均调 `docClose`。
- **Minor**：M1 `ipcErrorZh` 去多余“：”且 detail 不丢 + 补 `unknown` 码；M2 非结构化 rejection 归 `{code:"unknown"}`；M4 `tabs` 删死码 `list/closeAll/refreshActiveDirty`，空标签时 `onActivate(-1)`；M5 保存报告 `replaceCount>0` → toast；`encoding-menu.ts` 删死码 `inferEncoding/isSupportedEncoding/EolChoice/EXT_TO_ENCODING`（`EOL_OPTIONS` 作单一真值，`statusbar` 复用）；totalLines 保存后按 `doc.lines` 刷新。
- **API 现实订正（Channel.release）**：首轮曾按“Channel 泄漏”加 `ch.release()`，但本版本 `@tauri-apps/api` 的 `Channel` 无 `release()`——命令返回时 Rust 侧 drop 即发 `end` 标记、JS 自动 `unregisterCallback`。移除错误的 `release()` 调用，注释说明自愈语义。
- **search 缺口补齐**：Produces 要求的前端搜索本轮落地——`openSearchFlow`/`runSearch`（`searchRun mode:"literal"`）/`renderSearchPanel`（命中行 + snippet + 点击 jumpToLine + 取消/关闭）+ `Ctrl+Shift+F`。
- 验证（fix round 1）：`npx vitest run` → 5 passed；`npm run build`（tsc strict）→ 29 模块 0 error；`cargo clippy -p lumelog-app --all-targets -- -D warnings` → 干净；`cargo test -p lumelog-core` → 57 lib + 9 cli(+1 ignored) + 8 docfile + 2 proptest 全 passed。GUI 手测/GBK 往返/实际高亮渲染仍 headless 不可验 → 依 plan 缓至 Task 11。

### Task 9 fix round 1 复审 → 新增 search 流的 fix round 2（仅修 search）

round-1 scoped 复审裁定：C1/C2/I1-I5/全部 Minor **均 ADDRESSED**，无回归；唯一 CHANGES REQUESTED 集中在本轮**新增**的前端 search 流：
- **Important（新）**：“取消”按钮不可用——`search_run` 是同步命令，整段扫完才 `Ok(req_id)`，`lastReqId` 在 `await` 前恒为 null → 点取消为空操作（与 Task 8 F2 同源）。**Ruling**：plan Task 9 Produces 明定搜索“仅展示命中列表与 snippet（Plan 3 完善联动）”，取消属异步 search（Task 10，与 Task 8 F2 一致）——本轮不ship 一个坏死控件：移除“取消”按钮（保留“关闭”），`lastReqId`/`searchCancel` 前端引用一并删除（ipc.ts 仍导出 `searchCancel` 镜像命令面）。
- **Minor M-new1（新）**：命中无上限累加 + 每次整面板重建 O(n²)。修：不保留 hits 数组（`searchTotal` 仅计数），增量 append 行，DOM 硬上限 `SEARCH_RENDER_CAP=1000`（总数以 `onDone.matches` 为准）。
- **Minor M-new2（新）**：`window.prompt` 同 I4 不可靠。修：面板内联 `<input>` + 回车/“搜索”按钮提交，不再用原生 prompt。
- **Minor M-new3（新，核实为非问题）**：空文件切编码是否 `chunk_at(0,1)` 越界——core“empty_file_is_one_line”定空文件 line_count=≥ 1，`0 < 1` 合法→不报 `LineOutOfRange`。不改。
- **Ledger 级清理**：`statusbar.ts` 顶注“reopenWithEncoding/re-opens”陈旧→改“re-decodes in place / changeEncoding → doc_set_encoding”；`runSearch` 死参数 `handle` 删除（jumpToLine 取 active tab）。
- 验证（fix round 2）：`npx vitest run` → 5 passed；`npm run build`（tsc strict）→ 29 模块 0 error（无未用导入/变量）。本轮仅动前端 search + 注释，Rust 壳未变。

### Task 9 fix round 3（仅修常驻 search 面板新引入的两缺陷）

round-2 scoped 复审：4 项 findings 均 ADDRESSED、无回归；但常驻面板改写新引入 2 Important（均为 1–2 行）：
- **Important（新）**：IME 合成中回车误提交——中文拼音候选词回车确认同样 `key==="Enter"`（`isComposing===true`）→ 半截串触发同步扫描。修：`if (e.key === "Enter" && !e.isComposing)`。
- **Important（新）**：面板冻结开面板时的 `docId`——切标签后提交仍扫旧文档，而 `jumpToLine` 作用于当前文档→行号错位静默夹紧。修：`submit` 每次重解析 `tabs.active()`；`onActivate` 改调 `hideSearchPanel()`（陈旧命中行不可点）。
- **Minor（新）**：`onDone` 覆盖“仅显示前 1000”提示。修：`s.matches > SEARCH_RENDER_CAP` 时补回截断提示。
- **顺手**：`openSearchFlow`/`submit` 在 `searchBusy` 时给提示而非静吞/重建致空白面板；`runSearch` 文档已关时 `statusLine` 提示“文档已关闭”。
- 验证（fix round 3）：`npx vitest run` → 5 passed；`npm run build`（tsc strict）→ 29 模块 0 error。仅动前端 search。


## 2026-10-24 — Task 8（阶段 B）：Tauri v2 壳 + IPC 命令层

- 文件：新增 `app/src-tauri/`（`Cargo.toml` 包名 `lumelog-app`、`build.rs`、`tauri.conf.json`、`capabilities/default.json`、`src/{main.rs,lib.rs,state.rs,dto.rs,commands.rs}`、`icons/icon.ico`）；新增 `app/frontend/` Vite vanilla-ts 骨架（`package.json`/`vite.config.ts`/`index.html`/`src/main.ts`/`tsconfig.json` + `dist/index.html` 占位供 `generate_context!`）；根 `Cargo.toml` members 增 `app/src-tauri`。
- 为什么：实现 spec §9 / plan Task 8 的 IPC 命令层——把阶段 A 下沉 core 的纯逻辑（`validate_open_path`/`build_index_with_progress`）转发为 Tauri 命令，前端可调用。7 命令：`app_ping`、`doc_open`（`Channel<IndexProgress>` 进度）、`doc_chunk`（`Channel<ChunkPayload>`，char_map 不出 IPC）、`doc_save`（`IpcError` 码映射）、`doc_list`、`search_run`（`Channel<Vec<MatchJson>>`+`Channel<SearchStatsJson>`+取消）、`search_cancel`。
- 实现决策：
  - `create-tauri-app` 需交互/浏览器 → 手写等价壳（plan Step1 明示“非交互参数按其 CLI 现状调整”，产物与模板同形）。
  - `IpcError { code, message, detail? }` 自定义可序列化错误类型作命令 `Err`：`from_core`/`from_open_reject` 映射码 `io|too_large|conflict|unmappable|locked|line_out_of_range|encoding_unsupported|invalid_pattern|not_found|is_directory|permission_denied`（对齐 plan Produces）。
  - `state.rs`：`AppDocs { docs: Mutex<HashMap<u64, Arc<Mutex<DocFile>>>>, next_doc_id: AtomicU64, cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>, next_req_id }` 挂 `tauri::manage`。
  - **Ruling**：v1 `doc_open` 同步索引（~0.6 s/GB）+ `SIZE_LIMIT=u32::MAX as u64`（与 core `LineIndexBuilder::finish` 的 4GB/u32 硬门逐字节一致，前置零 I/O 快速拒）；后台线程逐 8MB 流式推进留 Task 11 GUI 联调（IPC 面 `Channel<IndexProgress>` 已就绪）。`tauri::generate_handler!` 编译期校验全命令签名，故 IPC 接线在 `cargo check` 阶段即被类型检查。
  - `icon.ico`：tauri-build 的 winres 步骤硬性要求 `icons/icon.ico` → `.superpowers/gen_icon.cjs`（node）合成合法 16×16 32bpp ICO，纳入版本库（构建所需资源）。
- 验证：`cargo check -p lumelog-app` → Finished（build script 通过后真正 typecheck commands/dto/state/lib，tauri v2.12.5 全树 362 包编译通过，无 error/warning）；`cargo clippy -p lumelog-app --all-targets -- -D warnings` 无告警；`cargo test -p lumelog-core` → 57 lib + 9 cli(+1 ignored) + 8 docfile + proptest 全 passed（阶段 B 未波及 core）。Step4 `npm run tauri dev` GUI 冒烟 headless 无 display 不可行 → 依 plan 缓至 Task 11；前端 `npm run build` 属 Task 9 Step1 交付物，本任务不越界。

### Task 8 CodeReview：首轮 SPEC ❌ / Changes requested（1 必修 + 1 Ruling 接受）

首轮 CodeReview（区间 7912c47..4a6985a，Stage A+B）裁定：
- **F1（必修、spec §9 / plan Step 3 合规）**：`doc_open` 的 `SIZE_LIMIT = u64::MAX` 使 >4GB 前置快速拒绝形同虚设——`validate_open_path(p, u64::MAX)` 永不因 size 拒（旁路），`DocFile::open(_, u64::MAX)` 的 `size > size_limit` 门亦旁路，>4GB 文件要完整流式扫到 `LineIndexBuilder::finish` 才报 `TooLarge`（与 spec §9“前置校验…>4GB → 对应错误码弹窗、不记入最近文件”的零 I/O 快速拒意图相左）。修：`SIZE_LIMIT = u32::MAX as u64`——与 `line_index.rs:125` 的 `file_size > u32::MAX as u64` 硬门逐字节一致（拒收集不变），仅把拒绝时机前移到 stat 阶段。修后 `cargo clippy -p lumelog-app --all-targets -- -D warnings` 仍干净。
- **F2（Ruling 接受、缓至 Task 10）**：`search_run` 同步模型下整段扫描完成才 `Ok(req_id)`，前端 `await` 期间无法取到 id 调 `search_cancel`→必返 `unknown_request`。取消机制结构上生命周期完整、无泄漏；commands.rs 模块注释已明记“Heavy calls run as synchronous commands for Task 8”，属 plan Step2 明示的 v1 文档化简化，非遗漏。async/非阻塞索引是 Task 10 大文件 UI 交付，自然修复。
- **裁决（GUI 冒烟 / IPC 无运行时测试）**：评审认 Step4 `npm run tauri dev` headless 不可执行属可接受（编译期 `generate_handler!` 已校签名 + Channel 类型，clippy 干净，plan 将运行时 GUI 验收归 Task 9/10/11）；Stage B commands 无运行时测亦可接受（plan 明文“纯逻辑下沉 core、commands 只做转发”，可测逻辑已由 Stage A 6 测覆盖）。

## 2026-10-24 — Task 8（阶段 A）：IPC 前置校验 + 带进度索引下沉 core

- 文件：`src/error.rs` 新增 `OpenReject`（NotFound/IsDirectory/PermissionDenied/TooLarge，`PartialEq`）；`src/doc/file.rs` 把私有 `build_index` 拆成公共 `build_index_with_progress(file, size, label, chunk_size, on_progress)`（逐块回调累计字节）+ `build_index` 委派（DRY，单一代码路径），新增纯函数 `validate_open_path(path, size_limit) -> Result<(), OpenReject>`；`doc/mod.rs` re-export 两函数；`file.rs` 末尾 `#[cfg(test)] mod ipc_logic_tests`（6 测）。
- 为什么：plan Task 8 Step 2/3 明示“用纯逻辑拆分保可测”——索引线程与 `doc_open` 前置校验的重逻辑放 core（Task 2 已有 `LineIndexBuilder`，包一层），Tauri 命令层只做转发；本阶段为无头可验证部分（不依赖 Tauri），Step 4 的 GUI 冒烟依 plan 缓至 Task 11。
- 实现决策：
  - `on_progress` 用 `&mut dyn FnMut(u64)`（object-safe，供后台线程携带 Channel 闭包）；UTF-16 整缓冲扫描仅在完成时回报一次（与既有全量读路径一致），字节编码每块回报，故 `chunk=8MB` 下逐 8MB 推进（spec §9 `on_index_progress`）。
  - `validate_open_path` 只 stat 路径不开句柄，纯函数；“其他 io 错误”归 NotFound（真正读失败仍由后续 `DocFile::open` 精确上报），`TooLarge` 携带 (实际大小, 上限) 供 IPC 文案。
  - `OpenReject` 与 `CoreError` 分立：IPC 层据此映射专码 `not_found|is_directory|permission_denied|too_large`，而非泛 `io`。
- 验证：`cargo test -p lumelog-core --lib` → 57 passed（+6：`validate_open_path_ok_under_limit`/`_not_found`/`_is_directory`/`_too_large_reports_sizes`、`build_index_with_progress_matches_whole_and_reports_monotonically`（对拍 `line_index::build` 逐字节同 offsets + 严格递增且终止于 EOF）、`build_index_with_progress_single_report_for_tiny_file`）；`cargo clippy -p lumelog-core --all-targets -D warnings` 无告警。

## 2026-10-24 — Task 7: lumelog CLI 冒烟（M0 验收）

- 文件：新增 `src/bin/lumelog.rs`（`open|search|save` 三子命令 + 手工 `std::env::args` 解析 + 手搓 JSON 输出）、`tests/cli_smoke.rs`（7 个断言测试 + 1 个 `#[ignore]` 1GiB 计时冒烟）；数据文件 `tests/data/sample_gbk.log`（GBK 20 行台架日志，由 `ensure_sample` 幂等生成并纳入版本库）。
- 为什么：spec §3「重逻辑放纯 crate、薄 CLI 可复用并冒烟」——把 Task 2–6 的公开接口（DocFile/search_stream/save_text/encoding）串成端到端可执行路径，钉死 M0 验收：`open` 打印 `{size,lines,encoding,eol}` 摘要 JSON、`search` 逐命中 NDJSON + 结尾 stats、`save` 从 stdin 读新文本按磁盘编码重编码落盘；退出码 `0` ok / `1` 运行时错误 / `2` 用法错误（无参或未知子命令）。
- 实现决策：
  - **不引 clap**（plan Step1 明示避免多一个依赖）：`parse` 单遍扫描——flag 取下一个非 `-` token 作值，否则视为布尔 flag；遇裸位置参数即判用法错误退 2。core 主依赖无 serde，故 `open`/`search`/`save` 的 JSON 全部手写格式串 + `json_escape`（转义 `"` `\` 控制字符）。
  - 复用 crate 接口而非重写逻辑：`open_doc` 统一 `--file`→`DocFile::open(SIZE_LIMIT=u64::MAX)`（4GB/u32 上限仍由行索引内部 `TooLarge` 把关）+ 可选 `--encoding` 覆盖；`search` 用 `doc.encoding()` 作查询编码、`--regex`/`--ignore-case`/`--max` 映射到 `SearchQuery`/取消；`save` 先 `read_to_string(stdin)` 再 `disk_meta()`（早于 `save_text` 的 `&mut` 借用）取冲突基线，`--eol LF|CRLF` 覆盖否则沿用探测风格，`OverwritePolicy::SafetyConfirm`。
  - `search` 超 `--max` 时停止打印但继续扫描计数，`stats.truncated` 回报截断。
- 验证：`cargo test -p lumelog-core --test cli_smoke` → 7 passed（`open_prints_summary_json`/`open_line_count_flag_prints_only_count`/`search_counts_literal_gbk_hits`(20 命中)/`save_roundtrips_gbk_from_stdin`(GBK 重编码逐字节一致)/`no_args_exits_with_code_2`/`unknown_subcommand_exits_2`/`missing_file_is_error_code_1`）；全量 `cargo test -p lumelog-core` → 51 lib + 7 cli + 8 docfile + chunk/encoding proptest 全 passed；`cargo clippy -p lumelog-core --all-targets -D warnings` 无告警。
- **P3 参考（`open_1gb_wall_time` --ignored）**：`lumelog open` 打开 971,234,620 字节（16,777,217 行）合成日志，含进程内整体行索引构建，wall **≈ 590 ms**（release）。CLI 路径首屏即返回摘要 JSON，索引一次性 build；UI 级流式首屏验收在 Task 11。

### Task 7 CodeReview：Approved（无 Critical/Important）+ 应用 3 项 Minor polish

首轮 CodeReview（区间 81dc22d..3be2040，含实测退码与夹具字节校验）裁定 **Approved**：规范全达标、无 Critical/Important、5 项 Minor。其中 3 项有实质价值，作为 post-approval polish（Rulings, not stalls）当场修复：
- **Minor-2**（真实缺陷）：`cmd_open` 的 `--head` 分支二次 `open_doc` 重开文件、重建整个行索引只为拿 `&mut` 句柄 → 改为单次 `let mut doc` 复用同一句柄。
- **Minor-3**（退码契约正确性）：缺 `--file`/`--pattern` 等必填 flag 与 `--head abc`/`--max x`/`--eol zzz`/未知 `--encoding` 这类坏值，原借 `CoreError::Encoding` 走 exit **1** 且报“encoding error: missing --file”误导 → bin 新增本地 `CliError{Usage→2, Engine→1}`（`From<CoreError>`/`From<io::Error>` 自动归 Engine），用法错误统一 exit **2** + 打印 usage。补两测 `missing_required_flag_is_usage_exit_2`/`bad_flag_value_is_usage_exit_2` 钉住。`missing_file_is_error_code_1`（文件不存在=运行时错）仍为 exit 1 不变。未改 crate 的 `CoreError`。
- **Minor-4**（测试卫生）：`save_roundtrips_gbk_from_stdin` 子 stdout 继承泄漏一行 JSON 到 `cargo test` 输出 → `spawn` 前 `.stdout(Stdio::piped())`。
- **Ruling**：Minor-1（`parse` 取下一非 `-` token 作值，值以 `-` 开头会误判为 flag）与 Minor-5（`--max` 超限继续扫描 / `let _ = writeln!` 吞 stdout 错）——plan Step1 明示手工启发式解析、且为冒烟 CLI，两者只导致干净报错不影响验收契约，接受不改。
- 验证：`cargo test -p lumelog-core --test cli_smoke` → 9 passed（原 7 + 2）/ 1 ignored；全量 51 lib + 9 cli + 8 docfile + chunk/encoding proptest 全 passed；`cargo clippy -p lumelog-core --all-targets -D warnings` 无告警。commit `polish:lumelog-cli-review-minors`。

## 2026-10-24 — Task 6: 搜索（分块正则 + 重叠去重 + 取消）

- 文件：新增 `src/search.rs`（Mode/SearchQuery/Match/SearchStats + `search_stream`/内部 `search_with_window`/`build_regex`/`make_snippet` + 8 单测）；`doc/file.rs` 加 `pub(crate)` `read_window`/`line_at_byte`/`line_byte_range`（供扫描器按原始字节窗口读 + 字节→行换算）；`lib.rs` 挂 `pub mod search`，并把 `tests_common` 从 `#[cfg(test)]` 改 `pub mod`（criterion bench 目标把本 crate 当外部依赖编译，`cfg(test)` 关闭，需 public 才能用 `gen_log`）；新增 `benches/search.rs` + `Cargo.toml` `[[bench]] name="search"`。
- 为什么：实现 spec §6.2/A8 超大日志流式搜索（按查询编码匹配磁盘字节）+ Review Focus 4（命中跨搜索块边界不漏不重）+ §5.2 行号与编码无关。
- 实现决策：
  - **字节空间扫描**：查询串先按 `q.encoding` `encode_all` 成字节（A8），在原始字节的窗口上跑 `regex::bytes` 匹配——中文 GBK 查询命中磁盘上的 GBK 字节序列（而非其 UTF-8 拼写）。Literal 把每个字节转义成 `\xHH` 并 **`.unicode(false)`**（否则 `\xC4` 被当作标量 U+00C4 匹配成 UTF-8 两字节，实测命中 0）；Regex 保留 unicode 默认，对 UTF-8 文件/ASCII 模式自然逐字节生效。
  - **跨窗口命中不漏不重**：用 committed-region 法——每窗只提交起点落在 `[win_start, win_start+step)`（step=window-overlap）的命中，尾部 overlap 区留给下一窗完整重读；因 OVERLAP≥命中长度，跨接缝命中必在某一窗被完整匹配且仅提交一次（区别于易误删独立命中的单调去重键）。要求单条命中 ≤ OVERLAP(1024)，v1 界（日志查询短），已在模块注释记。
  - UTF-16：编码后查询串含 `0x00` → `CoreError::Encoding("UTF-16 search unsupported in v1")`（大文件 UTF-16 搜索进 Plan 3）。
  - **Ruling**：算法钉 WINDOW=8MB/OVERLAP=1024，但拆出内部 `search_with_window(window, overlap)` 让测试用极小窗口（8/4）在字节级精确钉 seam 不漏不重与取消，免造 >8MB 测试文件；公共 `search_stream` 仅委托常量。
  - snippet：取所在行 `chunk_at(line,1)` 解码文本 + `char_map.byte_to_line_cu` 定命中的行内 cu16，截 ±40 cu16 去尾换行（Ruling：BMP 文本 cu16==char，astral 罕见）。
- 验证：`cargo test -p lumelog-core` → 47 lib passed（search 8：`literal_hits_gbk_chinese`/`regex_overlap_match_not_missed_not_doubled`/`cancel_stops_early`/`line_number_correct`/`stats_counts_all_matches_gb18030_file`/`utf16_query_is_rejected`/`case_insensitive_finds_both_cases`/`regex_mode_alternation_over_utf8`）+ chunk_proptest(500) + docfile 8 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。`cargo bench --bench search`（criterion，~0.9GB 合成日志，10 samples，`search_literal_1gb`）：time **[565.99 ms 580.63 ms 595.44 ms]**（P5 目标 <10s 达标，手动记录，不卡 CI）。

### Task 6 修订（首轮 CodeReview 1C+1I+3M，均修复）

首轮 CodeReview（区间 bc97b61..52bb492）裁定 Changes requested：
- **C1** committed-region 每窗固定推进 `cursor = win_start + step`：当提交区内最后一条命中的 **END 越过 committed_end**（跨接缝的密集命中），下一窗从 committed_end 起重扫，与全文件 `find_iter` 的**非重叠续扫点不一致** → 真实命中被丢失、并被伪造命中替换（实测反例：`"AAAAAAAAAB"` 搜 `"AA"`，window=8/overlap=3 得 `{0,2,4,5,7}` 而非参考 `{0,2,4,6}`）。修：发射时记录 `resume = max(committed_end, 最后发射命中 END)`，下一窗 `cursor = resume`（`find_iter` 升序非重叠保证被跳过的尾部命中起点 ≥ resume，故不漏不重）。新增 `dense_matches_across_seam_equal_whole_file`：以单窗（整文件）为 oracle，对 (window,overlap) 网格拍字面与正则密集命中。关联：Regex 无界 pattern（`.*`/`\d{2000}`）可产 >OVERLAP(1024) 命中，seam 处不保证 → v1 界已在模块注释文档化。
- **I1** 最终窗口从不回调 `progress`（`if is_final || !progress(..)` 短路）：小文件首轮即 final → `progress` 一次都不调，UI 进度到不了 100%。修：final 窗也回调一次（返回值忽略，扫描已完成），非 final 窗据返回值置 `cancelled`。
- **M1** 非法正则误归 `CoreError::Encoding` → 新增 `CoreError::InvalidPattern(String)` 专用于 pattern 错误（空/正则语法错/不可表示），UTF-16 越域仍归 `Encoding`。
- **M2** `encode_all` 的 `replace_count` 被忽略：不可表示的字符降级成 `?`，搜它会静默命中所有字面问号。修：Literal 下 `replace_count>0` → `InvalidPattern`。测 `unmappable_literal_pattern_rejected`。
- **M3** 空 pattern 仅 Literal 拦截（Regex 空 → 每字节 0 宽命中，近 DoS）。修：`build_regex` 顶部对两模式统一拒空。测 `empty_pattern_rejected_both_modes` + `invalid_regex_pattern_rejected`。
- 验证：`cargo test -p lumelog-core` → 51 lib passed（search 12：原 8 + `dense_matches_across_seam_equal_whole_file`/`empty_pattern_rejected_both_modes`/`unmappable_literal_pattern_rejected`/`invalid_regex_pattern_rejected`）+ proptest(500) + docfile 8 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。

## 2026-10-24 — Task 5: 保存（原子写/EOL/冲突/不可映射）

- 文件：新增 `src/doc/save.rs`（EolStyle/detect_eol、OverwritePolicy、SaveOptions/SaveReport、save_text、atomic_write）；`doc/file.rs`（DocFile 加 `eol_style` 字段，open 时从首部解码窗口 `detect_eol` 记录；加 `eol_style()` getter 与 `pub(crate) note_saved`）；`doc/mod.rs` 挂 `pub mod save` + re-export。
- 为什么：实现 spec §4.4 保存四件事——行尾风格（打开检测/保存写回、Mixed 写为 CRLF）、原子写（同目录 `.{stem}.lumelogtmp` → fsync → rename；Windows 目标被占 rename 失败降级 `CoreError::Locked`）、冲突检测（SafetyConfirm 比对 disk_meta，脏则不落盘返 `Conflict`，Force 越权写入并回报 conflict）、不可映射（编码 replace_count>0 且非 Force 时先返 `Unmappable(N)` 且磁盘不变，保证“确认后执行”）；Review Focus 3（中文 GBK+CRLF 往返逐行一致）。
- 实现决策：
  - 保存落盘字节 = text 先归一 LF（`\r\n`/单独 `\r` 都→`\n`）再按 `opts.eol` 展开（Crlf/Mixed → `\n`→`\r\n`）；BOM 由 `encode_all` 按 label 自动加（UTF-8 BOM/UTF-16）。
  - **Ruling**：plan 里 detect_eol 描述“CRLF计数≥LF独立计数→Crlf”与“两类都有→Mixed”矛盾→取无歧义的后者：两类均现→Mixed，仅一种→该风格，无换行→LF（写入默认）。
  - **Ruling**：冲突仅在“覆写原始路径”时有意义（opts.path==doc.path 或 None）；另存新路径不比冲突（磁盘无基线可比）。写入成功后 `note_saved` 刷新 doc 的 size/mtime/eol，使紧接的再保存不会误报冲突。
  - rename 失败归 `Locked` 的判据：`kind()==PermissionDenied` 或 Windows raw_os_error ∈ {5 访问拒绝, 32 共享冲突}；失败时 best-effort 删临时文件。
- 验证：`cargo test -p lumelog-core` → 32 lib passed（含 save 6 个：`detect_eol_cases`/`save_roundtrip_gbk_crlf`/`conflict_blocks_save_without_force`/`unmappable_reports_count_before_write`/`atomic_write_leaves_no_tmp_on_success`/`save_as_to_new_path_is_not_a_conflict`）+ chunk_proptest(500) + docfile 8 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。

### Task 5 修订（首轮 CodeReview 发现 3C+4I，均修复）

首轮 CodeReview（区间 f8cde0a..b12f91b）裁定 Changes requested：
- **C1** 就地保存后 DocFile 半更新：`atomic_write` 的 rename 替换了目录项，但旧 `File` 句柄仍指向被丢弃的旧 inode、旧行索引偏移失效 → `chunk_at`/搜索会读到**保存前的旧内容**。修：新增 `DocFile::reload_after_save(encoding)`，就地保存成功后重开句柄 + 从新字节重建行索引 + 按新编码重探 EOL（Save-As 不触发）。补测 `save_inplace_reindexes_after_transcode` + `atomic_write` 新增“保存后 chunk_at 读到新内容”断言。
- **C2** 冲突门用裸路径字符串相等判 `overwriting_original`，大小写/链接/异写法同名文件会绕过冲突检查 → 静默覆盖。修：`same_file()` 先 `canonicalize` 再比，失败回退词法。写目标也 `canonicalize`（同时解 I4 软链）。
- **C3** 不可映射写出的实际字节：`encoding_rs` 批量 lossy `encode` 对不可映射字符输出 HTML 数字实体 `&#128169;`（9 字节），而非 spec §4.4 承诺的替换符，且会改写行内容/长度、破坏往返。修：`encode_all` 逐码位编码，不可映射时写单个占位符（GBK/BIG5/Shift-JIS/ISO-8859-1 无 U+FFFD 码位→`?`；GB18030 可表全部 Unicode→不触发），不再出现数字实体。C3a（单一 `overwrite_policy` 同时豁免两门）= **Ruling**：plan 钉单字段，UI(Task8/9) 需分别确认后才传 Force，已在枚举文档说明。
- **I1** Save-As 也调 `note_saved` 污染原文件冲突基线 → 改为仅 `overwriting_original` 时 reload；`save_as_to_new_path` 补 `doc.disk_meta()==stale` 断言钉住。
- **I2** 写阶段（create/write/fsync）失败不清理临时文件（与函数文档矛盾）→ 拆 `write_stage`，任一步失败 best-effort 删 tmp；新增 `write_failure_removes_tmp`（目标传目录使 rename 失败）。
- **I3** `is_locked` 将非 Windows `PermissionDenied` 误判为占用 → 用 `#[cfg(windows)]` 门控（5/32），unix 下权限问题归 `Io`。
- **I4** 原子写副作用：软链被替换为普通文件/未 fsync 父目录 → 写通过 `canonicalize` 落真实路径 + `#[cfg(unix)]` rename 后 fsync 父目录；属性保留缓至后续。
- **M1** `Mixed` 写盘后 `eol_style` 仍记 Mixed → 现由 `reload_after_save` 从实际字节重新 `detect_eol`（自然 settle 为 Crlf）；**M3** `detect_eol` 不识别裸 `\r` 已在文档注释说明。
- 测试补齐：Mixed/裸 CR 展开、UTF-8 BOM 保存往返+重探、post-save chunk_at 新鲜、rename 失败 tmp 清理、Force 写占位符非数字实体、Save-As 不改 doc 基线。GBK emoji 不可映射现断言写为单字符 `?` 且不含 `&#`（`encode_all` 行为修正同步反映到 encoding 单测）。
- 验证：`cargo test -p lumelog-core` → 37 lib passed（save 11 个）+ proptest(500) + docfile 8 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。二次 scoped re-review（区间 b12f91b..866a2e0）裁定 Approved（附 1 项 SHOULD FIX）。

### Task 5 二次评审 polish（性能与测试硬化）

二次 scoped re-review Approved，逐条确认首轮 3C+4I+M 均修复、无功能回归；用 encoding_rs 0.8.42 源码证明可表示字符的逐码位字节输出与批量编码逐字节等价（编码器无跨字符状态，仅 Iso2022Jp 有 pending）。以下为 Approved 后处理的可修项：
- **W-1**（SHOULD FIX，性能回归）：C3b 的逐码位 `encode_all` 会给每个非 ASCII 字符带来一次堆分配（5MB GBK ≈ 170 万次，慢 20–40×），对中文日志核心负载是实质回归。修：先跑一次批量 `enc.encode(text)`，`had_errors==false`（绝大多数）直接返回批量结果（一次分配）；仅当确有不可映射时才回退逐码位写 `?`。可表示字符的输出与原批量逐字节一致。
- **N-1**（tmp 碰撞）：`temp_path` 原为固定名 `.{stem}.lumelogtmp`，同目录同词干文件（`a.txt`/`a.md`）或并发多 Tab 保存会抢同一临时文件互相截走。改为 `.{stem}.{pid}.{seq}.lumelogtmp`（`static SEQ: AtomicUsize`）。
- **S-3**（诚实性）：`SaveReport.replace_count` 与 `save_text` 内注释从“写 U+FFFD”订正为“写单个 `?` 占位符”（与 C3b 实际行为一致）；`encode_all` 的 GB18030 注释补 U+E5E5 例外。补记：初版的 `note_saved` 已被 `reload_after_save` 取代（见 C1/I1）。
- **S-1/S-2**（测试硬化）：`write_tmp` 改为每次建独立子目录避免并行测试互扰；新增 `stray_tmps(dir)` 扫描 `*.lumelogtmp`（因 N-1 随机 tmp 名，旧 `!temp_path(&p).exists()` 断言变恒真，改用扫描才真正钉住“无残留”）；`write_failure_removes_tmp` 重命名为 `rename_failure_removes_tmp`（诚实标注其覆盖 rename-Err 分支）；新增 `write_stage_failure_returns_error_and_creates_nothing`（create/write 分支）与 `save_as_to_nonexistent_path_creates_it_without_conflict`（canonicalize 失败回退 + Save-As 不污染基线）。
- 验证：`cargo test -p lumelog-core` → 39 lib passed（save 13 个）+ proptest(500) + docfile 8 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。

## 2026-10-24 — Task 4: DocFile 取块解码 + char_map

- 文件：新增 `src/doc/chunk.rs`（Chunk/CharMap/LogicalLine + build_chunk，含 GB18030 误切合并重试）、`src/doc/file.rs`（DocFile：open 探测编码+建索引 / set_encoding / chunk_at / 手写 VecDeque 64MB LRU / UTF-16 走 build_aligned 偶数对齐索引）、`doc/mod.rs` re-export；`tests/chunk_proptest.rs`（byte_to_line_cu 对齐 oracle）、`tests/docfile.rs`（临时文件集成）。
- 为什么：实现 spec §4.2 按行取块解码 + char_map（字节绝对偏移→(行,行内 cu16)，CodeMirror 坐标）；§5.2 行号与编码无关；§4.1 超 size_limit 拒开；Review Focus 1/5（split/对齐换算正确性）。
- 实现决策：
  - char_map v1 为“每逻辑行存 raw 跨度+解码文本，查询时逐字符走编码步进”（未做 ASCII 抽样压缩，已在 ledger 记 Ruling 缓至优化）；src_len：UTF-8 用 len_utf8、UTF-16 用 len_utf16*2、GBK/GB18030/BIG5/Shift-JIS 用逐字符再编码字节长（往返成立时精确）。
  - **修正 plan 假设**：plan Task4 Step1 设想“合并后 U+FFFD 消失”，但经实测 UTF-8/GBK/GB18030/BIG5/Shift-JIS 中 `0x0A` 从不是后续字节，合法流不可能被裸扫描误切；合并重试仅对畸形数据防御（测试改为“合法多行精确解码 + 畸形悬挂前导字节不 panic”）。
  - `finish` 契约（Task3 修订）在此消费：区域解码每块新建 IncrementalDecoder 从字节 0 语义→块内用 decode_all（BOM 仅文件首块）。
- 验证：`cargo test -p lumelog-core` → 26 lib + chunk_proptest(500) + docfile 5 + encoding_proptest 全 passed；`cargo clippy --all-targets -D warnings` 无告警。

### Task 4 修订（首轮 CodeReview 发现的缺陷）

- C-1 `chunk_at(_, 0)` 下流 panic（`line_start+count-1` 当 count=0）→ count==0 提前返回空 Chunk。
- I-1 `read_at` 短读被 `truncate` 静默吞掉→`build_chunk` 切片越界 panic（日志轮转/外部截断为主场景）→ `chunk_at` 校验 `bytes.len()==want`，不符返回 `CoreError::Io(UnexpectedEof)`；`to_rel` 加 `min` 二次防御。
- I-2 `decode_all` 对任意以 BOM 开头的切片都剥 BOM，与 `bom_skip` 仅 `ls==0` 不一致 → 非首块中部 `EF BB BF` 被误剥、文本丢一字符且 char_map 错位 → 新增 `encoding::decode_region`（从不剥 BOM），build_chunk 按 `ls==0` 选 decode_all/否则 decode_region。
- M-1 GB18030 合并重试循环对当前 9 种编码**不可达**（`0x0A` 从不是尾字节）→ 改为注释标注“对未来编码的防御”，测试新增断言 `logical_line_count==line_count`（证明未合并）。
- M-3 部分块（`start_line>0`）零覆盖→ chunk_proptest 新增 (D) 随机 start/count 子块与整块逐字节一致（钉 abs_start/start_line 记账一致性；I-2 由 (A) 内部 BOM 语料 + docfile 集成测试独立钉住）。
- 保留：M-2 UTF-16 整文件建索引的内存峰值（缓至流式 build_aligned 优化，ledger 记录）。
- 验证：`cargo test -p lumelog-core` → 36 全 passed（26 lib + 8 docfile + 2 proptest）；`cargo clippy --all-targets -D warnings` 无告警。首轮 CodeReview（区间 ef3fb81..5267a8f）裁定 Changes requested，二次 scoped re-review（5267a8f..aa01a27）裁定 Approved。

### Task 4 二次评审 polish（表述与防御）

- W-1（诚实性）：(D) 是子块与整块自比，实际钉不住 I-2 → chunk_proptest 语料补一条“首部 BOM + 行首内部 `EF BB BF`”，使 (A)（chunk 文本==整缓冲 decode_all）成为真正 oracle；订正 (D) 注释不再声称钉 I-2。
- S-1：docfile `interior_bom_is_preserved_as_content` 加 char_map 断言（byte 5→(1,0)、byte 8→(1,1)、line_count==3），把内部 BOM 的行内 cu16 对齐也钉住。
- S-2：`build_chunk` 的 `to_rel` 加 `debug_assert!`（abs∈[abs_start, abs_start+len]），`.min` 降级为纯 release 兜底，避免违约被静默掩盖。
- S-3：`line_index.rs` 陈旧测试注释订正——`0x0A` 从不是 GB18030 尾字节（4 字节序列尾域为 0x30-0x39），测试重命名为 `scanner_splits_on_every_lf_regardless_of_bytes` 以反映其真实意图（内容无关的裸扫描）。

## 2026-10-24 — Task 3 修订：CodeReview 发现的缺陷修复

- 文件：`src/encoding/mod.rs`、`src/doc/line_index.rs`、`tests/encoding_proptest.rs`。
- 为什么：首轮 CodeReview 实测暴露 3 Critical + 3 Important + 3 Minor，全部修复（不 park）。
  - Critical-1 `finish()` 丢弃 flush 文本 → `finish` 改为返回 `DecodeSegment`（带 text+invalid_count）。
  - Critical-2 flush 后复用 `encoding_rs::Decoder` 会 panic → `finish(mut self)` 消费所有权，杜绝复用。
  - Critical-3 BOM 跨小块、首块不足 bom_len 时漏剥 → 新增 `head` 缓冲累积到可判定再决定剥/BOM，`bom_done` 单次化。
  - Important：`invalid_count` 口径统一（decode_all 与逐段都数 U+FFFD，去掉 had_errors 门控）；detect 步骤2 容忍 64KB 窗口截断（`error_len().is_none()`）；proptest 空断言 → 语料补 UTF-16LE/BE+BOM、GBK/UTF-16 截尾、含字面 U+FFFD、随机字节，并消费新 finish 签名。
  - Minor：补 UTF-16BE 对齐扫描、builder >4GB 拒绝 TooLarge、UTF-16BE 往返+detect 测试。
- 验证：`cargo test -p lumelog-core` → 21 lib passed（含新确定性钉住用例 `bom_split_across_tiny_chunks_and_finish_flush`、`finish_returns_flushed_tail_text`，二轴覆盖 Critical-1/3）+ proptest(2000 cases) passed；`cargo clippy --all-targets -D warnings` 无告警。二次 CodeReview（区间 68168d9..8fa2178）裁定：6 项全修复、无新增 Critical/Important、Approved。

## 2026-10-24 — Task 3: 编码模块

- 文件：新增 `src/encoding/mod.rs`（EncodingLabel 9 种显示名 + as_str/from_label、detect、decode_all、IncrementalDecoder、encode_all）、`tests/encoding_proptest.rs`；lib.rs 挂 `pub mod encoding`。
- 为什么：实现 spec §5 检测顺序（BOM→严格 UTF-8→chardetng→回退 GB18030）与 §5.4 U+FFFD 错误策略；GB2312→GBK 超集（A3）；增量解码器为 Task4 分块取行服务，split-invariance 是正确性根基。
  - chardetng 0.1.17 无 float 置信度，用 `guess_assess(Some(b"cn"), true)` 的 plausible 标志实现 §5.2 的“置信阈值”（allow_utf8=true 让被截断的 UTF-8 头仍可落到 UTF-8）。
- 验证：`cargo test -p lumelog-core` → 16 lib passed + proptest split_anywhere passed；`cargo clippy --all-targets -D warnings` 无告警。

## 2026-10-24 — Task 2: LineIndex 行索引

- 文件：新增 `src/error.rs`（CoreError：Io/TooLarge/LineOutOfRange/Encoding/Conflict/Unmappable/Locked）、`src/doc/line_index.rs`、`src/doc/mod.rs`；lib.rs 挂 `pub mod doc; pub mod error;`。
- 为什么：行边界按字节（仅 0x0A 分割），与编码无关 → 切编码保留行号（spec §5.2）；u32 偏移钉死 4GB 上限（§4.1/A9）；空文件=1行、CRLF 归上一行、UTF-16 偶数对齐扫描（Review Focus 3/5）。
- 验证：`cargo test -p lumelog-core --lib` → 8 passed（含 builder_chunks_equal_whole、utf16le_scan_even_aligned_only、gb18030 误切可索引）；`cargo clippy --all-targets -D warnings` 无告警。

## 2026-10-24 — Task 1: Workspace 脚手架

- 文件：新增根 `Cargo.toml`（workspace, members=lumelog-core/lumelog-can, workspace.dependencies 锁 memchr/encoding_rs/chardetng/regex/thiserror）；`crates/lumelog-core` 的 Cargo.toml/src/lib.rs/src/tests_common.rs/benches/core_bench.rs；`crates/lumelog-can` 空占位；`.gitignore`。
- 为什么：M0 起点，重逻辑放纯 Rust crate，不依赖 Tauri，可 CLI 复用与基准测试（spec 第3节）。core_bench 占位使 cargo test 不因缺失 bench 目标报错。
- 验证：`cargo test -p lumelog-core` → crate_links 1 passed。
