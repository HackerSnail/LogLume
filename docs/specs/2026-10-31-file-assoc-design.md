# 文件关联 / 单实例（Plan 43）

双击 .log 直接用 LumeLog 打开；重复启动唤起已有窗口并把新 argv 里的
文件交给它。Windows 为主目标，关联配置对 macOS/Linux bundle 一并生效。

## 1. 单实例（Rust）

- `tauri-plugin-single-instance` 最先注册。首次命令行和后续进程均将参数按各自工作目录解析，保留顺序和重复路径，跳过程序名、空参数和选项。`--` 之后按文件名处理。Windows 跨盘须提供绝对路径。
- `launch.rs` 按到达顺序给每批文件编号，保存在进程内。`second-instance-open` 仅通知主窗口读取，唤醒时还原最小化状态。`launch_args(after)` 返回游标之后未完成的批次，`launch_handled(through)` 仅确认截至该编号的请求。

## 2. 文件关联（bundle 配置）

- `tauri.conf.json` 加 `bundle.fileAssociations`：`.log`（Editor 角色，
  mimeType text/plain）——NSIS/DMG/deb 按各自机制注册；.blf/.asc 走
  CAN 面板的独立入口，不进关联（打开语义不同）。

## 3. 前端

- 启动先订阅通知再读取队列，先按传入顺序打开显式请求，再恢复上次会话并保留原有标签位置。恢复文件的间隙优先处理新转交的文件。
- 正常打开与启动恢复都按批次顺序处理。启动阶段在完成会话恢复后统一确认，处理中刷新会重新读取未确认的请求。处理过的无效路径提示后也会确认，避免每次刷新都报错。

## 4. 验收

- Rust 单测：from_argv 过滤规则；clippy + workspace 测试净；
- `tauri build` 通过（验证 bundle 配置合法 + NSIS 关联注册不报错）；
- 人工：双击 .log 打开、二次启动唤起窗口（Windows 实机）。
