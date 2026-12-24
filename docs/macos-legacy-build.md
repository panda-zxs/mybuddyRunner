# macOS 11+ Legacy 独立 CI 打包说明

本流程用于为 **macOS 11 / 12 / 13.0–13.4**（`arm64` 与 `x64`）单独打包带正式 Apple Developer ID 签名与 Apple 公证（Notarization）的 DMG 安装包，完全复用现有 `mybuddyUpdateServer` 与 `mybuddyRunner` 的 `MYBUDDY_BUILD_SECRET` 及私有 OSS，**零新增 GitHub Secret，零改动 `master` 主流程**：

- 不改动 [build.yml](../.github/workflows/build.yml) / [platform.yml](../.github/workflows/platform.yml) / 发布数据库表 / 官网或自动更新通道；
- GitHub Actions 侧完全复用仅有的 `MYBUDDY_UPDATE_SERVER_URL` 与 `MYBUDDY_BUILD_SECRET`，桌面更新公钥、WPS 密钥及 Apple 签名/公证凭据全部由 `mybuddyUpdateServer` 数据库按本次活跃 `run_nonce` 动态下发，**无需在 GitHub 额外配置任何 Secret**；
- 源码由本机 `git archive` 打包，经 Update Server 预签名直传至私有 OSS 临时前缀 `mybuddy-legacy-sources/<run_nonce>/`，CI 校验 SHA-256 后拉取编译，并在 `finalize` 阶段 `if: always()` 自动删除；
- 成品 DMG 经 Update Server 预签名分片直传至私有 OSS 独立前缀 `mybuddy-legacy/macos/<version>/`，通过 Update Server 暴露永久免登录下载入口（实时 307 跳转到带最新 V4 签名的私有 OSS URL，任意时间均可下载）：
  - `https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/arm64/<version>`
  - `https://mybuddy.mingya.com.cn/releases/api/v1/legacy-downloads/macos/x64/<version>`

---

## 1. 一次性前提

1. **部署更新后的 `mybuddyUpdateServer`**（新增了独立的 `/releases/ci/v1/legacy/...` 和 `/releases/api/v1/legacy-downloads/macos/:arch/:version` 路由，零数据库迁移）；
2. **推送 `mybuddyRunner` 到 `origin/main`**（GitHub 要求 `workflow_dispatch` 文件存在于默认分支 `main`）；
3. **本机写入 `.env.legacy-build`**（已在 `.gitignore` 中忽略，只需 1 行构建密钥；GitHub 凭据自动复用本机 `git credential`）：

```dotenv
MYBUDDY_BUILD_SECRET=你的构建密钥（与 GitHub Environment MYBUDDY 里的同名或新建一个均可）
# MYBUDDY_UPDATE_SERVER_URL=https://mybuddy.mingya.com.cn  # 默认值，可省略
```

---

## 2. 本地一键触发打包

先确保本地 `mybuddy` 和 `mybuddyCore` 的 `feat/macos-legacy-compat` 分支已提交最新改动，然后在 `mybuddyRunner` 目录运行：

```bash
# 同时打 macOS arm64 + x64，并等待返回两个永久下载直链
node scripts/trigger-macos-legacy-build.mjs --version 1.1.187-legacy.1
```

常用参数：

```bash
# 仅打单架构
node scripts/trigger-macos-legacy-build.mjs --version 1.1.187-legacy.1 --targets arm64
node scripts/trigger-macos-legacy-build.mjs --version 1.1.187-legacy.1 --targets x64

# 覆盖已存在的同版本安装包
node scripts/trigger-macos-legacy-build.mjs --version 1.1.187-legacy.1 --allow-overwrite

# 仅触发，不阻塞等待（完成后可在 GitHub Actions Summary 查看链接）
node scripts/trigger-macos-legacy-build.mjs --version 1.1.187-legacy.1 --no-wait
```
