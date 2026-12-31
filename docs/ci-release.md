# GitHub CI 与发布产物

## 产物

打 `v*` 标签后，`.github/workflows/release.yml` 会构建并上传：

- Windows：NSIS `.exe` 与 `.msi`
- macOS：Intel 和 Apple Silicon `.dmg`
- Linux：`.deb` 与 `.AppImage`
- HarmonyOS：已签名 `LogLume-harmonyos-arm64.hap` 与 `LogLume-harmonyos-x86_64.hap`
- 深开鸿 KaihongOS：已签名 `LogLume-kaihongos-x86_64.hap`
- 宣传页：静态站点目录

普通 push 和 pull request 会额外构建 `site/dist`，用于检查宣传页没有损坏。

## 鸿蒙签名 Secrets

签名材料不进入 Git。仓库需要配置以下 Actions Secrets：

| Secret | 内容 |
| --- | --- |
| `OHOS_RELEASE_STORE_B64` | `.p12` 文件的 base64 |
| `OHOS_RELEASE_PROFILE_B64` | `.p7b` 文件的 base64 |
| `OHOS_RELEASE_CERT_B64` | `.cer` 文件的 base64 |
| `OHOS_RELEASE_STORE_PASSWORD` | keystore 密码 |
| `OHOS_RELEASE_KEY_ALIAS` | 例如 `loglume` |
| `OHOS_RELEASE_KEY_PASSWORD` | key 密码 |
| `OHOS_RELEASE_SIGN_ALG` | 通常为 `SHA256withECDSA` |

工作流优先读取上述 `OHOS_RELEASE_*` 名称，同时兼容旧的 `HARMONY_SIGN_*` 名称。截图中出现的 `Missing GitHub Secret: OHOS_RELEASE_STORE_B64` 表示仓库还没有配置主命名的签名材料。

PowerShell 生成 base64 示例：

```powershell
[Convert]::ToBase64String([IO.File]::ReadAllBytes('C:\path\loglume.p12'))
```

工作流在 runner 上临时恢复 `.sign/sign-config.json5` 和签名文件。`.sign/sign-config.json5`、`.p12`、`.p7b`、`.cer` 已加入忽略规则，不能提交到仓库。`app/harmony/.sign/sign-config.example.json5` 只提供字段模板。

## Self-hosted runner

GitHub-hosted runner 没有 DevEco Studio 和 Harmony SDK。需要准备 Windows self-hosted runner，并分别添加以下标签：

- `self-hosted`, `windows`, `harmonyos`
- `self-hosted`, `windows`, `kaihongos`

HarmonyOS 工作流会在同一 runner 标签上分别产出 `arm64` 和 `x86_64` HAP。当前工程只包含 ArkTS/资源模块，没有原生 `.so`，因此两种 ABI 使用同一套 Hvigor 构建结果并以 ABI 区分产物名。KaihongOS 产物固定标记为 `x86_64`。

两台 runner 都需要在默认路径安装 DevEco Studio，或者把安装路径调整到 `app/harmony/build.ps1` 的 `-DevEco` 默认值。runner 需要 Node.js、Java、Hvigor、ohpm、HDC，并能访问项目依赖镜像。

## 宣传页

宣传页源码在 `site/`，本地构建：

```powershell
npm --prefix site run build
```

输出在 `site/dist`。CI 会上传这个目录作为 `lumelog-marketing-site` artifact，release workflow 会按标签再上传一份带版本名的 artifact。
