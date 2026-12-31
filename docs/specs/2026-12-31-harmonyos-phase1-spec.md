# LogLume 鸿蒙第一阶段执行规格

本规格承接 `2026-12-30-harmonyos-design.md`，把其中第一阶段的设计落成可实现的模块边界、
桥接协议、编码与保存规则、测试与验收命令。桌面 Tauri 入口、Rust 协议和构建方式保持不变。

## 1. 现状盘点（codex 已完成 / 缺口）

已完成（未提交，`app/harmony/`、`docs/specs/2026-12-30-harmonyos-design.md`）：

- HAP Stage 工程：`AppScope/app.json5`（`com.lumelog.harmony`）、`entry/src/main/module.json5`
  （API 23、phone/2in1）、`EntryAbility.ets`、`Index.ets`（ArkWeb 加载 `$rawfile('index.html')`，
  `blockNetwork(true)`、`fileAccess(false)`、`javaScriptProxy` 名为 `logLumeFiles`）。
- `Files.ets`：系统文档选择器、分块读取、4 MiB 编辑上限、分块暂存与写入、外部变更检查。
- `build.ps1`：Vite 构建 → hvigorw 打包 → 用 SDK 公共调试证书签名 → hdc 安装并启动。
- 已验证 `hvigorw` 可产出 `entry-default-unsigned.hap`，目标机 `192.168.25.131:5555`
  为 KaihongOS 6.1.2.00 / API 23 / x86_64。

缺口与缺陷：

1. `package.json` 没有 `build:harmony`，`rawfile/index.html` 仍是 39 字节占位页；前端鸿蒙入口未写。
   （实施时 `Index.ets` 改为加载 `$rawfile('harmony.html')`，避免与桌面 `index.html` 同名冲突。）
2. `Files.ets` `save()` 在用户取消选择器时 `file` 未定义，`finally` 中 `fs.close(file)` 会抛错。
3. `Files.ets` `Document.name()` 直接 `decodeURIComponent`，文件名含裸 `%` 时会抛错。
4. `vite.config.ts` 的 `check-readonly-entry` 会对所有入口检查 CodeMirror 依赖，鸿蒙入口需要独立配置。
5. `build.ps1` 用 p12 中 `OpenHarmony Application Release` 自签证书拼链会触发 `verify certificate chain failed`；
   需改用 profile 模板内的 CA 签发 `development-certificate` 与 Root/CA 组成根优先证书链。

## 2. 模块划分

桌面入口 `index.html` / `src/main.ts` / `src/ipc.ts` 完全不动。新增独立入口：

| 文件 | 职责 |
| --- | --- |
| `app/frontend/harmony.html` | 鸿蒙 Web 页面骨架，主题预涂脚本、`#app` 挂载点 |
| `app/frontend/vite.harmony.config.ts` | `base: './'`、`outDir: '../harmony/entry/src/main/resources/rawfile'`、`emptyOutDir: true`、入口 `harmony.html`，不启用桌面只读入口检查插件 |
| `app/frontend/package.json` | 增加 `build:harmony`：`tsc --noEmit && vite build --config vite.harmony.config.ts` |
| `src/harmony/bridge.ts` | `window.logLumeFiles` 类型与封装；base64 ↔ Uint8Array；`CHUNK = 65536`、`EDIT_LIMIT = 4 MiB` |
| `src/harmony/encoding.ts` | BOM/编码探测、二进制拒绝、UTF-8/UTF-8 BOM/UTF-16 LE·BE BOM/GBK 解码与编码、EOL 探测与统一、UTF-8 分块边界修正 |
| `src/harmony/document.ts` | 打开/新建/保存/另存流程、未保存状态、草稿持久化、只读大文件判定；纯逻辑（桥接注入），便于单测 |
| `src/harmony/editor.ts` | CodeMirror 6 封装，复用 `src/language.ts` 的语法识别与高亮；行号、历史、查找替换、自动换行、只读模式、光标状态 |
| `src/harmony/segments.ts` | >4 MiB UTF-8 只读分段：段长 256 KiB，首尾/前后翻页，跨界 UTF-8 字符不截断，查找限当前段，禁止保存 |
| `src/harmony/main.ts` | 中文工具栏、文件名与修改标记、状态栏、快捷键、未保存确认弹窗、草稿恢复、toast |
| `src/harmony/styles.css` | 自包含样式（跟随系统浅/深色），无 Tauri 窗口按钮 |

`src/language.ts` 仅以 `import type` 引用 `ipc.ts`，编译后不携带 Tauri 运行时；鸿蒙入口**不引入**
`src/ipc.ts`、`@tauri-apps/*` 或任何桌面命令。

## 3. 原生桥接协议（ArkWeb ↔ Files.ets）

JS 侧 `window.logLumeFiles`：

- `choose(): Promise<string>` → 空串表示取消；否则 `JSON.stringify({ name, size })`，并设置 `pending`。
- `read(candidate: boolean, offset: number, count: number): Promise<string>` → `count ≤ 65536`、
  `offset + count ≤ size` 的原始字节 base64；`candidate=true` 读 `pending`，`false` 读 `active`；
  校验 size/mtime 未变。
- `accept(): void` → 仅在 Web 端完整解码成功后把 `pending` 提升为 `active`。
- `reset(): void` → 清空 `pending` 与 `active`（取消、解码失败、拒绝二进制时调用）。
- `begin(size: number): void` → 分配 `size ≤ 4 MiB` 暂存区。
- `append(offset: number, data: string): number` → `offset` 必须等于当前已填字节数，
  `data.length ≤ 90000`（64 KiB base64 为 87384），返回累计字节数。
- `save(asCopy: boolean, name: string): Promise<string>` → 空串表示取消；否则写入暂存字节并返回新文件名。
  原文件限制：`active.size > 4 MiB` 或暂存未填满时拒绝写回；`asCopy=true` 走系统保存选择器。

失败处理：任何桥接异常、取消、权限失败、写入失败都保留当前编辑文本与修改标记，给出可恢复提示；
不把半成品写回用户文件。

## 4. 编码、换行与保存规则

1. BOM 优先：EF BB BF → `UTF-8 BOM`；FF FE → `UTF-16 LE`；FE FF → `UTF-16 BE`。
2. 无 BOM 时先按 `TextDecoder('utf-8', { fatal: true })` 严格试解；失败则按 `GBK`（`TextDecoder('gbk')`）。
3. 二进制拒绝：UTF-8/GBK 文件中含 `0x00`，或控制字符占比超过阈值（排除 `\t \n \r \f` 与 C1），
   视为二进制；提示不支持编辑，不 `accept`。
4. UTF-16 BE 解码：去掉 BOM 后两两交换字节，按 `utf-16le` 解码；编码回写同理。
5. EOL：统计 `CRLF` / `LF` / `CR` 的出现次数取主导风格；新草稿用 `LF`。保存时把文本统一为文档 EOL。
6. 保存编码：
   - 新草稿 / UTF-8 / UTF-8 BOM：按原 BOM 策略写 UTF-8（UTF-8 BOM 来源保留 BOM）。
   - GBK / UTF-16 来源：**禁止覆盖原文件**，普通「保存」按钮禁用并提示「另存为 UTF-8」，
     另存时强制 UTF-8 无 BOM，原文件保持原样。
7. 只读大文件：`size > 4 MiB` 且可由 UTF-8 解码时进入分段只读；非 UTF-8 的超限文件提示无法打开，
   不进入编辑、不提供写回。分段视图不显示保存按钮，桥接 `active` 为只读文档。

## 5. UI 与键盘

- 工具栏（中文）：新建、打开、保存、另存为、查找、替换、自动换行；分段模式额外显示
  首段 / 上一段 / 下一段 / 末段与段字节范围；文件名旁以 `●` 标记未保存。
- 状态栏：行列位置、行数、编码、换行符、文件大小、只读/已保存状态。
- 快捷键：Ctrl+N / Ctrl+O / Ctrl+S / Ctrl+Shift+S / Ctrl+F / Ctrl+H / F3 / Shift+F3 /
  Ctrl+Z / Ctrl+Y / Ctrl+U（换行切换）/ Esc。输入、撤销重做、查找替换同时支持鼠标点击。
- 未保存保护：新建、打开、切换分段前若当前文档已修改，弹「保存 / 不保存 / 取消」三选项；
  只有保存成功或明确放弃后才继续。
- 草稿恢复：编辑后防抖写入 `localStorage`（应用私有 domStorage），重启后询问或自动恢复未保存草稿；
  成功保存、明确放弃后清除。

## 6. 验证计划

1. 单元测试（Vitest + jsdom）：编码/BOM/GBK/UTF-16/EOL/二进制拒绝、UTF-8 分段边界、
   桥接分块与取消/失败、保存编码限制、未保存保护。
2. `npm --prefix app/frontend run build`（桌面构建不变）、
   `npm --prefix app/frontend test -- --maxWorkers=3 --minWorkers=1`（全量前端测试）。
3. `npm --prefix app/frontend run build:harmony`，检查 `rawfile` 产物与是否含 Tauri/IPC 引用。
4. `powershell app/harmony/build.ps1 -Target 192.168.25.131:5555`，检查 HAP 打包、签名、安装、启动；
   `hdc shell hilog`、`hdc shell screencap -p` 检查界面与错误日志。
5. 用测试文件在目标机验证：UTF-8 / UTF-8 BOM / GBK / UTF-16 读取、编辑保存重新打开、
   非 UTF-8 另存 UTF-8、CRLF 保留、>4 MiB UTF-8 只读分段与查找、取消与错误处理。
   记录未通过或受限项。

## 7. 边界（第一阶段不做）

`lumelog-core` / `lumelog-can` 原生模块、DBC/CAN/MF4 解析、宏、Git、OCR、AI、多标签、
华为真机签名发布与上架；第一阶段界面只展示已接通的命令。
