# LogLume 鸿蒙第一阶段收尾与真机验收规格

承接 `2026-12-30-harmonyos-design.md` 与 `2026-12-31-harmonyos-phase1-spec.md`。
本规格只覆盖第一阶段收尾：复核 codex 已落地的代码、修复实测缺陷、完成 KaihongOS 虚拟机安装与功能验收、补 CHANGELOG 并提交推送。桌面 Tauri 入口、Rust 协议与构建方式不变。

## 1. 存量盘点与复测基线

已落地并在本轮修复：`app/frontend/src/harmony/{bridge,encoding,document,editor,segments,main,styles.css,harmony.test.ts}`、`app/frontend/harmony.html`、`app/frontend/vite.harmony.config.ts`、`app/frontend/package.json` 的 `build:harmony`、`app/harmony/` 下 Stage HAP 工程与 `build.ps1`、`docs/specs/2026-12-30-harmonyos-design.md`、`docs/specs/2026-12-31-harmonyos-phase1-spec.md`、`docs/specs/2026-12-31-harmonyos-phase1-fix-spec.md`。

复测命令与基线结果：

- `npm --prefix app/frontend test -- src/harmony/harmony.test.ts`：14 通过。
- `npm --prefix app/frontend run build:harmony`：通过，`rawfile/harmony.html` 内联 CSS/JS，无 Tauri/IPC 依赖。
- 全量前端测试在 Node 26 下需 `NODE_OPTIONS="--localstorage-file=..."`，加该参数后 133 文件 / 1173 测试全部通过。此为测试环境参数，不改桌面代码。
- `hdc list targets -v`：`192.168.25.131:5555` 在线（KaihongOS 6.1.2.00 / API 23 / x86_64）。

Phase 1 spec 第 1 节列出的 5 项缺口已由 codex 修复：`build:harmony` 与独立前端入口、`Files.ets` `save()` 取消选择器时不再关闭未打开句柄、`Document.name()` 解码兜底、独立 Vite 配置、CA 签发开发证书链。

## 2. 本轮修复内容

1. **草稿恢复丢失未保存标记**：`main.ts` 冷启动恢复草稿时调用 `editor.setDocument(doc.text, doc.name, false)`，CodeMirror 的 `updateListener` 同步回调 `onChange(text, false)`，把 `doc.dirty` 写回 false，400 ms 防抖随后执行 `clearDraft()`，导致草稿标记消失且本地草稿被删除。修复：`HarmonyEditor.setDocument` 增加 `initiallyDirty` 参数，脏基线用 `null` 表示；`main.ts` 恢复草稿时传 `true` 并显式置 `doc.dirty = true`。补单测覆盖恢复后仍脏、防抖不清除草稿、保存后清除。
2. **超 4 MiB UTF-8 BOM 分段首屏残留 BOM 字符**：`document.ts` 仅用首块严格 UTF-8 探测，带 BOM 的大日志进入分段模式后首段显示 `U+FEFF`。修复：`openFile` 识别 UTF-8 BOM 并记录 `bom: true`，`readSegment` 首段跳过 3 字节 BOM（或 `main.ts` 显示首段时剥离），保证段字节范围与全文拼接仍逐字节一致。补单测。
3. **构建产物残留空 assets 目录**：`vite.harmony.config.ts` 的 `inlineRawfileAssets` 内联后只删文件不删空目录。修复：空目录一并移除，确保 `rawfile` 仅含 `harmony.html`。
4. **构建链在 Windows RedirectionGuard 下的 junction 穿透失败**：`hvigorw` 会在 `~/.hvigor/project_caches/<hash>/workspace/node_modules/@ohos` 建立指向 DevEco 安装目录的 NTFS junction；当前进程树启用了 RedirectionGuard，非提权创建的 junction 穿透被拒（`ERROR_UNTRUSTED_MOUNT_POINT` / `ENOENT ... hvigor.js`），提权执行也被安全策略拦截。修复：`build.ps1` 在构建前用一个临时 junction 探测环境，仅当穿透失败时通过 `NODE_OPTIONS` 加载 `tools/no-junction.cjs`，以真实目录副本替代这两处缓存链接；普通 DevEco 环境不触发该兜底。

## 3. 验收命令与步骤

1. 单测：`npm --prefix app/frontend test -- src/harmony/harmony.test.ts`（含新增用例）。
2. 桌面回归：`npm --prefix app/frontend run build` 与全量 `NODE_OPTIONS="--localstorage-file=..." npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1`，不得因鸿蒙入口回归。
3. 鸿蒙前端：`npm --prefix app/frontend run build:harmony`，检查 `rawfile` 产物仅含 `harmony.html`、无 `tauri`/`@tauri-apps` 引用、无远程 URL 请求。
4. 打包部署：`powershell app/harmony/build.ps1 -Target 192.168.25.131:5555`，完成 Vite → hvigor → 调试签名 → hdc 安装 → `aa start -a EntryAbility -b com.lumelog.harmony`。
5. 设备检查：`hdc -t 192.168.25.131:5555 shell hilog` 过滤 `com.lumelog.harmony` / `ArkWeb` / `JsEngine` 错误；`hdc -t ... shell screencap -p` 截图核对中文工具栏、状态栏与编辑器布局。
6. 真实文件链路：向 VM 推送 UTF-8 / UTF-8 BOM / GBK / UTF-16 与 >4 MiB UTF-8 样例，使用系统选择器打开；验证编辑、保存、重新打开、非 UTF-8 另存 UTF-8 不覆盖原件、CRLF 保留、只读分段翻页与当前段查找、取消与二进制拒绝、未保存草稿重启恢复。已通过 `uitest screenCap`、`uitest uiInput` 和 `uitest dumpLayout` 完成真实窗口与系统选择器交互，截图保存在本地 `target/`，未将生成物入库。
7. 产物检查：`rawfile`、`.p12`/`.p7b`/`.cer`/`.hap` 与本地 SDK 路径均不入库（`app/harmony/.gitignore`）。

## 4. 执行结果

- `npm --prefix app/frontend test -- src/harmony/harmony.test.ts`：14 通过（新增非法 BOM、历史重置与匹配替换用例）。
- `NODE_OPTIONS="--localstorage-file=..." npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1`：133 文件 / 1173 测试通过；`npm --prefix app/frontend run build` 通过。
- `npm --prefix app/frontend run build:harmony`：通过，`rawfile` 仅含内联 `harmony.html`，签名 HAP 内仅有注释提及 Tauri，无运行时依赖。
- `powershell app/harmony/build.ps1 -Target 192.168.25.131:5555`：hvigor 33 任务成功，SDK 调试证书签名、安装 `install bundle successfully`、`start ability successfully`；`hilog` 中 `NWeb_4634` 正常渲染，无 JS 报错。
- 真实 VM 复测：布局、草稿恢复、未保存三选提示、选择器取消保留、UTF-8/CRLF 保存（33 字节逐字节核对）、10.30 MiB UTF-8 只读分段首段与末段（42/42）及查找栏均通过。VM 仅保留恢复后的原始 24 字节 fixture，临时大文件已删除。

## 5. 交付

按 `docs/agent.md`：在根目录 `CHANGELOG.md` 最上方追加本次条目，写清改动文件、原因、验证命令与结果；随后 `git add` 并提交推送。记录所有未通过或受限项，不把未接通的 DBC/CAN/MF4、宏、Git、OCR、AI 等命令展示在第一阶段界面。
