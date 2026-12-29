# 用 lumelog watch 监控日志

在仓库根目录运行 `cargo build --locked --release -p lumelog-core --bin lumelog`。下列命令假设 `target/release` 已在 PATH 中。也可以直接使用 Windows 上的 `.\target\release\lumelog.exe` 或其他平台上的 `./target/release/lumelog`。

## 从台架的新记录中发现故障

```sh
lumelog watch --file ecu.log
lumelog watch --file ecu.log --tail 1000 --min-level warn
lumelog watch --file ecu.log --wait --tail 0 --min-level warn
lumelog watch --file archived.log --once --from-line 501 --max 20
lumelog watch --file bus.log --encoding GBK --pattern "bus[-_ ]?off|通信超时" --regex --ignore-case --wait
```

每个进程跟踪一个本地普通文件，输出 UTF-8 JSONL。默认报告新增的错误和致命故障候选。可选 `--min-level warn|error|fatal`，与桌面离线错误汇总使用同一套中英文关键词规则。级别判断可能误报或漏报。

指定 `--pattern` 时改用文字检索，可加 `--regex`、`--ignore-case` 或 `--word`。默认区分大小写。以连字符开头的字面值写成 `--pattern=-fault`。条件限单行 8,192 个 UTF-8 字节。普通文字支持跨块检索长行。正则和级别判断会跳过超过 8 MiB 的记录，字节数包括换行符。

## 控制起止范围

| 选项 | 行为 |
| --- | --- |
| 默认 | 等待新写完的记录。启动时已有的末行若还没换行，补齐后会检查整行 |
| `--tail N` | 首次可读时从最后 N 行开始。末尾换行不多算一条，未完成的末行占一个位置。持续模式下 `--tail 0` 只跟踪之后写完的行 |
| `--from-line N` | 从首次打开的文件第 N 行开始，包含该行。行号从 1 开始。行数还不够时，持续模式会等到写到这一行 |
| `--all` | 从第一行开始，再继续监控 |
| `--once` | 单次扫描后退出，默认包含全部记录和未换行的最后一条。可配合 `--tail N` |
| `--wait` | 启动时目标文件尚未出现或被占用也继续等待。等待后的首次读取默认从第一行开始，显式指定的起始范围优先 |
| `--interval-ms N` | 查询文件变化的间隔，默认 500 毫秒，可设 25 至 60,000 毫秒 |
| `--max N` | 累计报告 N 条命中后立即结束，N 至少为 1 |
| `--idle-ms N` | 文件连续 N 毫秒没有增长或轮转就结束，未命中的新行同样重置空闲时间 |
| `--timeout-ms N` | 总监控时限。索引、读取与输出按批次完成，可能略晚于指定时限 |
| `--check` | 结束后用退出码表示是否有命中，适合自动化检查 |

`--tail`、`--from-line`、`--all` 三者互斥。`--once` 不能与等待、轮询或时限选项同用。连续监控可按 Ctrl+C 结束，外部中断时不保证输出最终汇总。

监控状态下，只有 LF 或 CRLF 结束的记录才会发出命中。分多次写入的半行会留到下次读完。空文件首次写入时重新检测编码，手动指定的编码优先。截断或同名替换会从新文件首行检查，旧文件未写完的末行不会拼到新文件。文件暂时消失或被独占时，已开始的监控会自动等待和重试。

如果不能重复报告历史告警，可用 `--wait --tail 0`。即使文件在启动时被占用，首次成功打开时也跳过已写完的行。若需要捕获文件创建到首次可读之间的故障，单用 `--wait`，或用 `--all` 明确要求从头检查。轮转后始终从第一行开始。

## 接入检查脚本

以下 PowerShell 示例等待最多 60 秒，发现第一条命中就结束。

```powershell
.\target\release\lumelog.exe watch --file ecu.log --wait --min-level error --max 1 --timeout-ms 60000 --check
switch ($LASTEXITCODE) {
    0 { Write-Output "监控结束，未发现命中" }
    3 { Write-Output "发现故障候选，请检查上方的 match 记录" }
    2 { throw "请检查命令参数" }
    default { throw "输入不可读或检查未完成" }
}
```

若需检查已经结束的任务，包括无换行的最后一条，运行 `lumelog watch --file ecu.log --once --check`。运行中可见的半行仍可能改变，连续模式只对已完成的记录作出判断。需要保存 JSONL 时请使用独立的输出路径，重定向到输入文件会被命令行环境提前截断。

| 退出码 | 含义 |
| --- | --- |
| 0 | 正常结束。带 `--check` 时表示检查范围内无命中 |
| 1 | 文件、引擎、输出失败或截止时输入仍不可用。带 `--check` 且未发现命中时，解码异常、记录超限、到达时限仍有完整行未检查也返回 1 |
| 2 | 参数错误 |
| 3 | 带 `--check` 且检查发现命中 |

## 读取事件

每行是独立的 JSON 对象。先匹配 `event`，再读取相应字段。以下示例来自单条记录的命中。

```json
{"event":"match","generation":1,"line":2,"column":1,"length":5,"level":"error","text":"ERROR first","mark":[0,5],"partial":false}
```

- `ready` 给出编码、字节长度、已有记录数和起始行号。`first_write` 表示空文件收到首批内容。若写入程序分段发送 BOM，`encoding_changed` 会在首行补齐编码信息时修正最初判断，文件代次不变。`rotation` 表示文件轮转，`generation` 递增。
- `match` 每条源记录最多一次，`line` 和 `column` 从 1 开始，列号和长度以 UTF-16 单元计。`text` 是可能截断的预览。`mark` 是预览内从 0 开始、右端不含的高亮区间。按文字或正则匹配时 `level` 为 `null`。单次扫描中的未换行末条带有 `partial=true`。
- `waiting` 表示暂不可读。原文件恢复后发出 `resumed`，新文件可读时发出相应的打开或轮转事件。`warning` 报告一批记录中跳过的行数与解码状态。
- `summary` 中的 `next_line` 给出当前文件下一条未检查的行号，尚未打开任何文件时为 `null`。例如用 `--once --max 20` 分批检查固定的存档文件，若 `pending` 为真，下一批可加 `--from-line` 并传入该值。行号无法核对文件身份。上一次退出后若发生了轮转、替换或截断，应重新判断起点。`--once` 也会消耗仍可能补写的末行，持续写入时建议用连续模式。
- `summary` 给出结束原因 `once`、`max`、`idle` 或 `timeout`，以及跨轮转累计的 `scanned`、`matched`、`skipped` 和 `invalid`。`pending` 表示当前索引中仍有未处理的记录，可能只是半行。`incomplete` 表示到达总时限仍有完整行未检查。`waiting` 表示截止时仍在等待输入。

该命令先构建行索引，所用内存随行数增加。预览每批最多保留 1,024 条，核对文件身份与既有前缀后才输出。监控通过轮询识别变化，可能看不到两次检查之间已被移走的短命文件，或文件身份、大小、修改时间均未变的原位改写。
