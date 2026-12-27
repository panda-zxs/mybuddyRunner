# mybuddyRunner

`mybuddyRunner` 是 MyBuddy 的 GitHub Actions 控制仓库。MyBuddy 和 MyBuddy Core 源码、任务计划、Core 依赖和正式构建制品通过 `mybuddyUpdateServer` 传输。工作流不保存 GitLab、OSS 地址或对应凭据。

Windows 会把 GitLab ZIP 的单层根目录内容移动到短路径后再安装依赖，避免 Bun 的 `node_modules/.bun/...` 与 NSIS 模板路径超过传统 260 字符上限。该处理同时用于 Desktop 和 Core 源码。

## GitHub 配置

GitHub 仓库侧仅需配置 **2 个密钥**（配置在 Repository secrets 或 `MYBUDDY` Environment secrets 中均可；切换备用仓库时只需配置这两项，无需再同步公钥、WPS 密钥或 Apple 证书）：

- `MYBUDDY_UPDATE_SERVER_URL`：Update Server 的 HTTPS 域名根地址，例如 `https://mybuddy.mingya.com.cn`，不附加 `/releases`、`/admin` 或渠道路径。
- `MYBUDDY_BUILD_SECRET`：在 Update Server 管理台创建的构建密钥。明文只在创建响应中显示一次，可设置到期时间或永不过期（建议每个备用 Runner 仓库独立签发一把，便于单独吊销）。

其余桌面端与签名配置（`MYBUDDY_PILOT_UPDATE_PUBLIC_KEYS`、`MYBUDDY_PILOT_OSS_HOST`、`WPS365_APP_SECRET` 及 macOS Developer ID 证书/公证 API Key）统一保存在 `mybuddyUpdateServer` 数据库的“系统设置 → 服务配置”中，由 Runner 在活跃任务的桌面打包阶段通过 `MYBUDDY_BUILD_SECRET` 按目标平台最小权限拉取并自动 `::add-mask::` 脱敏。

构建 job 显式绑定 `MYBUDDY` Environment（当新仓库仅配置 Repository secrets 时会自动继承）。工作流不接受 dispatch 输入的服务器地址，避免构建密钥被发送到任意域名。

手工触发 `.github/workflows/build.yml` 时只输入管理台创建的 `bt_...` 任务 ID。

任务模式由 Update Server 决定：`core` 构建 `mybuddyCore`；`desktop` 构建 `mybuddy` 并使用任务绑定的已校验 Core 候选；`bundle` 先准备 Core，再将任务绑定的 Core 注入 Desktop。所有平台的 Core 产物统一为 `mybuddy-core-{target}.zip`。Update Server 按 Core commit 和目标平台保存 Core 构建缓存；命中缓存时 workflow 跳过对应的 Rust 编译。Core 已将共用能力集成到自身，构建仅需 Core 和 Desktop 源码。

本 Runner 接受 schema 3 构建计划，要求 MyBuddyCore v0.2.2 或更新版本。部署时先升级 Update Server（生成新计划并移除退役源码配置），再切换 Runner；旧计划保持原摘要，不能交给新 Runner 重建。新建任务必须冻结包含本次改动的 Fork commit。Desktop 通过 `MYBUDDY_BACKEND_LOCAL_BUNDLE_DIR` 和 `MYBUDDY_BACKEND_VERSION` 接收任务绑定的 Core。

支持 `darwin-arm64`、`darwin-x64`、`windows-x64`、`windows-arm64`、`linux-x64`、`linux-arm64`。每个矩阵任务把制品直接上传到 Update Server 的任务暂存区。

## Desktop 分支与运行时显式映射（Electron / Tauri）

新版构建计划（schema 4）固定 Desktop 的 `desktopBranch` 和 `desktopRuntime`，并在打包前校验冻结源码是否包含对应运行时的打包配置。组合任务的 Core 源码分支须与 Desktop 一致：

- `master` 使用 `electron`，支持 `darwin-arm64`、`darwin-x64`、`windows-x64`、`windows-arm64`、`linux-x64`、`linux-arm64`。
- `tauri` 使用 `tauri`，支持 `darwin-arm64`、`darwin-x64`、`windows-x64`、`windows-arm64`。Runner 在 `build.yml` → `platform.yml` 中完成 Rust 编译、资源准备、macOS 签名和公证、Windows NSIS 安装自检，以及更新制品生成与上传。

重试历史 schema 4（含切换窗口期的 `master`/Tauri 或 `electron`/Electron 计划）与旧 schema 3 计划均沿用各自冻结的运行时。仅构建 Core 的任务无需 Desktop 分支或运行时，仍支持所有 Core 目标。

## 构建执行与缓存

主工作流负责冻结计划、Core 验证和最终回传。每个目标调用 `platform.yml`，内部按该平台的 Core → Desktop 顺序执行。平台之间互不等待。一个平台失败时，其他平台继续构建并上传，Update Server 可先归档已完成且通过验证的目标。

### 失败平台单独重试

首次构建后，Update Server 对同一任务**最多自动补跑 3 次**。每次保留源码、版本和构建号，只派发尚未完成的工作。例如 4 个目标中只有 macOS ARM64 失败，下一轮矩阵只包含 macOS ARM64。如果这个平台的 Core 已上传，只补做 Desktop。

- `coreCachedTargets` 表示已验证的 Core。`coreStagedTargets` 表示同一任务已上传、仍需验证的 Core。两者互斥，都跳过对应平台的编译。Desktop 通过原有任务依赖接口读取已上传的 Core。
- `desktopCachedTargets` 中的目标跳过桌面打包。两项工作都完成的平台不进入矩阵。如果只剩全局 `verify-core`，就单独运行验证。验证失败时暂存的包继续保留，不能作为已验证的 Core 使用。
- `prepare` 成功后，平台或验证失败时，`complete` 回调携带 `X-MyBuddy-Platform-Retry: true`。托管 Runner 未接单或任务超时被标为取消时，需要 GitHub 的明确记录。人工取消、原因不明的取消和准备计划失败均不申请重试。仅由 Update Server 调度补跑，Runner 不额外发起整批重跑。
- 每轮沿用 Update Server 返回的 `X-MyBuddy-Task-Attempt`。旧轮次不能向新轮次上传或回传结果。桌面包先传辅助文件，再传主安装包，最后登记对应的 `.exe.blockmap`、`.zip.blockmap` 或 `.AppImage.blockmap`。Windows 的 ZIP 及其 blockmap 在 EXE 之前上传。断传后优先复用已登记的文件，缺少的 blockmap 根据实际恢复的包重新生成。

升级时先部署支持该协议的 Update Server，再更新 Runner 的工作流分支。旧任务计划可省略 `coreStagedTargets`。

### 构建缓存

Desktop 的最终安装包版本由已冻结任务计划写入：UI 版本来自 GitLab Desktop tag，构建号由 Update Server 分配。源码根 `package.json` 的版本可能尚未随 tag 更新，Runner 在安装依赖后将其改为任务中的 `applicationVersion`；源码 commit 仍必须与任务计划一致。

- 验证成功记录绑定 Core commit、固定 Ubuntu 24.04、宿主系统/架构、工具链和验证脚本/配置/下载规则摘要。仅成功保存、仅精确命中；打包规则变化不再触发重复验证。缓存淘汰时重新验证。
- `core-verification.json` 管理工具链及编译配置；`verify-core.sh` 分别输出格式、Clippy、测试耗时，每分钟输出编译进程 CPU/内存摘要，失败立即退出。验证 job 限时 90 分钟，各平台 job 限时 120 分钟。
- Core 验证和发布的 Cargo 依赖缓存分别管理，所有平台 Core 与 Desktop 源码均解压至稳定相对路径（`core-src` / `core-verify-src` / `src`）；测试失败也保留依赖缓存，Tauri Rust 依赖缓存按目标平台跨 commit 增量复用。Linux arm64 cross 只缓存宿主下载与工具，命中时跳过重新编译安装 `cross`。
- Core 发布 ZIP 在平台校验后、上传前保存跨任务精确缓存（键绑定目标平台、Core commit、Core tag 和 Runner 打包规则摘要）；即使 `bundle` 任务的 Desktop 阶段失败，`complete` 也会在 `verify-core` 通过时通知 Update Server 将已上传的 Core 立即晋升到服务端 `CoreCache`，使同任务重试和后续新建任务直接跳过 Core 编译。
- Core job 先查询 Update Server 中该任务、该平台已经登记的制品；存在时直接复用，跳过本地缓存恢复、编译和上传。即使 Runner 更新使缓存键失效，也不会用重新打包的 ZIP 覆盖已登记字节。仅 404 才继续构建，认证、服务或元数据错误立即失败。
- Desktop 整包缓存绑定任务、Desktop/Core 来源、打包规则、应用版本与更新配置摘要，且**仅在上传 Update Server 失败时才写入 Actions 缓存**，避免正常成功构建向 10GB 缓存池写入数 GB 一次性安装包而淘汰 Rust 编译缓存。命中后跳过 Bun 安装和重新打包。
- Desktop 包下载（Bun/npm）与 Electron 工具下载分开缓存；按宿主系统、架构、目标和依赖版本隔离。仍执行 frozen-lockfile 安装，不缓存 node_modules。
- 安装依赖后单独准备锁定版本的 Electron。官方 release 下载遇到暂时性错误时有限重试，再切换到带只读 GitHub Token 的官方 asset API；不再依赖单一 npm 镜像。沿用源码中的 `@electron/get` 校验官方 SHA-256，缓存写入 `ELECTRON_CACHE`。源码原有运行时校验确认版本、系统和架构后，字节码编译器与 electron-builder 共用同一份已校验的分发包；源码 tag、任务版本、签名和完整性保护不变。
- Bun 优先从 GitHub 安装；失败后使用官方 npm `@oven/bun-*` 原生二进制包备用下载路径，各平台固定 1.4.2。备用安装按宿主架构选择，禁用安装脚本，由 npm 校验包完整性并限制重试和总耗时；通过版本与架构检查后才加入 PATH，同时提供 bun/bunx。任一路径安装后均再次检查实际执行版本；两条路径都失败则停止打包。该安装方式使用 Bun [官方支持的 npm 分发渠道](https://bun.sh/docs/installation)。
- Computer Use 在编译前按冻结源码中的版本、目标和 SHA-256 预下载；Release 地址暂时失败时切换官方 GitHub Release Asset API，摘要不符立即停止。校验后的原始归档单独跨任务缓存，并在后续编译或签名失败前保存；缓存命中仍校验摘要。只写入现有打包脚本识别的 `out/.computer-use-cache`，不改冻结源码或跳过组件校验。API 路径也失败时停止，绝不输出缺少组件的安装包。
- GitHub API 下载仅在预下载步骤使用内置的只读 `github.token`，不传给客户端源码、CDN 或其他站点。显式处理重定向并刷新签名下载地址，CDN 403 可重新获取一次地址；API 权限错误立即停止，限流只在短等待预算内重试。失败日志包含域名、认证方式和限流计数，不包含令牌或签名 URL。
- 视频编码器 FFmpeg 也在编译前准备并缓存。`scripts/video-tools-release.json` 固定官方 b6.1.1 的压缩包、解压后二进制、LICENSE 与 README 摘要；源码版本不匹配时停止。Windows ARM64 沿用源码规定的 x64 编码器。准备结果写入既有 `resources/video-tools/<platform>-<arch>` 格式，原打包钩子复核后无需联网。
- 源码/依赖下载最多尝试 4 次，每次最长 5 分钟、总体最多 10 分钟；计划请求每次 30 秒、总体 2 分钟。只重试暂时性网络/服务端故障，认证失败不重试；拒绝重定向，下载写入临时文件后再替换。摘要验证发生在重试之外，不重试校验失败。
- 不自动提高 Rust 编译并发；收集耗时和内存数据后再调整。首次缓存填充仍需冷编译，实际收益需后续 Actions 运行验证。

## macOS 签名或公证长时间等待

Core 和 Desktop 的 `darwin-x64` 均使用 `macos-15-intel` 原生 Intel Runner，
`darwin-arm64` 均使用 `macos-26` ARM Runner，使 Rust 编译、安装包的原生依赖、
字节码编译和签名使用对应架构；已完成的 Core 仍按原规则复用。
Runner 标签与架构对应关系见 [GitHub 官方说明](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)。

当 GitHub macOS ARM64 等托管 Runner 资源紧张导致 job 排队超时被系统取消
（`The job was not acquired by Runner of type hosted`、`runner_name` 为空且无已执行步骤，
且不存在人工取消或真实构建失败）时：
- `build.yml` 的 `complete` job 为兼容现有部署，同时附带 `X-MyBuddy-Runner-Retryable: true`，与平台重试共用同一次数上限。
- `native-downloads.yml` 等独立验证 workflow 由 `auto-retry-runner-drop.yml` 监听 `workflow_run`，
  在同样严格校验通过后退避调用 `rerun-failed-jobs`（最多自动重试 2 次）。

macOS 使用当前 job 的临时钥匙串，解锁有效期设为 6 小时，并通过
`CSC_KEYCHAIN` 明确传给 electron-builder；Build Desktop 前再次解锁。
随后用同一证书签名临时探针并请求 Apple 时间戳，3 分钟内确认私钥访问和
时间戳服务可用，再开始完整打包；失败立即停止并保留该步骤日志。
结束时清理证书、钥匙串和公证私钥。设置参考
[GitHub 的证书安装说明](https://docs.github.com/en/actions/how-tos/deploy/deploy-to-third-party-platforms/sign-xcode-applications)。

`Build Desktop` 的最后一条 `signing` 日志不能单独判断卡在签名：
electron-builder 也可能已经签完并在等待 Apple 公证。
Runner 开启 `electron-osx-sign` 日志，并每分钟输出当前构建进程树中
`codesign`、`notarytool`、`stapler` 等进程的名称、运行时间和 CPU；
不输出进程参数、环境变量或公证凭据。
macOS 构建最多 45 分钟，超时终止整个构建进程组并报失败；
GitHub step 的 50 分钟限制提供外层兜底。Windows/Linux 执行方式保持原样。

当前运行和 GitHub 的 Re-run 使用原 workflow revision。要采用修复后的
Runner，需要把该 revision 合入配置的 Runner ref 后，从 Pilot/Update Server
重新派发任务；可复用的 Core 和已完成目标仍按原计划规则复用。

签名安装包先执行已上传制品核对和上传；若传输失败再保存到任务缓存以便重试秒传。
连接超时及临时服务错误最多尝试 4 次；权限错误、制品冲突和缺失结果
交给原有校验处理。重试恢复缓存后仍会与任务已登记制品核对，保持相同字节。

### 公证 Accepted 后 stapler 失败

Apple 返回 `Accepted` 表示公证通过，随后 `stapler staple` 还需要获取并附加
公证票据；这两个步骤分别可能失败，见
[Apple 公证流程说明](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)。
如果日志已出现 `Accepted`，随后报 `xcrun stapler staple` 失败，
应查看票据操作的错误，而不是直接判定签名失败或重新提交公证。
旧客户端构建脚本的 “App notarization has not completed” 只是本地票据
校验失败后的笼统提示，不能推翻 Apple 的 `Accepted` 结果。

Runner 在 macOS Desktop 构建期间为 `xcrun stapler staple/validate` 添加薄包装，
把原生退出码和输出记录到 Runner 临时目录；无论构建成功或失败，后续
`Show macOS stapler diagnostics` 步骤都会输出这些记录，避免被客户端钩子
缓冲输出后丢失。其他 `xcrun` 命令直接交给 `/usr/bin/xcrun`，不记录公证凭据。

`NSURLErrorDomain Code=-1005` 表示请求过程中连接断开；原生退出码 `68`
伴随该错误时，归类为临时网络故障。它可能发生在获取票据或验证票据阶段，
不能仅凭退出码判断是哪一端断开，见
[Apple 对连接断开的说明](https://developer.apple.com/library/archive/qa/qa1941/_index.html)。
Runner 对明确临时网络故障和超时进行有限重试：

- `staple`：最多 6 次，每次最长 45 秒，总预算 240 秒；重试间隔依次为
  5、15、30、45、60 秒，等待时间也计入预算。
- `validate`：最多 3 次，每次最长 60 秒，总预算 90 秒；重试间隔为 5、15 秒。
- `staple` 返回票据记录暂未找到时仍最多尝试 3 次；`validate` 提示没有附加
  票据则直接失败。单独的退出码 65 或 68、票据验证失败、证书信任及权限
  错误也不会触发网络重试。

每次失败会输出原生退出码、故障分类和可识别的网络错误码；详细输出过大时
优先保留每次尝试和最终结果摘要。预算不足时提前停止，重试耗尽仍报失败，
保留原有票据、签名和 Gatekeeper 验证要求。该处理覆盖 `.app` 和 `.dmg`
的票据操作，不改冻结的客户端源码，也不自动重新签名或重新提交公证。

## 本地校验

### 上传返回 409 与失败任务重跑

构建失败后的结果回调会把 Update Server 中的任务标记为失败。GitHub 的
“Re-run failed jobs”继续执行原运行，不能恢复服务端任务的可上传状态。
应在 Pilot／Update Server 构建中心重试原任务并重新派发；服务端会复用已完成的
平台和登记制品。已成功或取消的任务应使用现有制品或创建新任务。

Runner 在获取计划、各平台恢复缓存前，以及实际上传前核对任务状态，平台级
检查也覆盖只重跑失败 job 的情况。需先升级 Update Server，使计划响应带有
`X-MyBuddy-Task-Status`；旧服务继续兼容，但只能在上传冲突时提示恢复操作。
上传时同一任务、组件、平台、文件名下已登记且 SHA-256、大小一致的制品直接
跳过，摘要不同或元数据缺失仍报错。409 只输出服务端允许的错误码和任务状态，
不打印响应正文或临时签名地址。

分片完成与数据库登记之间发生暂时故障时，Update Server 会在重试时读取最终
对象并核对完整摘要及大小，再恢复登记；Runner 保留相同的分片回执重试。
持续失败会输出完成分片、读取校验或数据库登记的具体阶段及本站请求 ID。

采用新 Runner 修复需要从构建中心重新派发；对旧 GitHub 运行点 Re-run 仍使用
该运行冻结的 Runner revision。最初失败的上传错误应保留，后续 409 不能替代
对首次失败原因的调查。

```bash
npm test
```

`native-downloads.yml` 还会在 macOS ARM64/Intel、Windows ARM64/x64 Runner 上检查真实下载：
强制模拟 Release 504 后使用真实的 GitHub API 认证和 CDN，验证 Bun/bunx、Computer Use 摘要、FFmpeg 本机执行和离线缓存。
该验证不读取构建任务或发布密钥，不创建或发布客户端安装包；完整签名打包仍由正式任务验证。

Core 的格式、Clippy 和工作区测试由 `verify-core` job 执行，通过后才运行各平台发布构建。开发机不执行 Rust 编译或测试；正式构建任务均从 Update Server 创建和派发。
