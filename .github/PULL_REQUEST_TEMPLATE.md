## 📝 变更摘要 / Summary

<!-- 请简述本次 PR 解决的问题、核心改动及设计取舍。/ Briefly describe what this PR solves, key changes, and design trade-offs. -->

- 🔗 关联 Issue / Related Issue: <!-- e.g. Closes #123 或 无 / None -->

> 💡 **协作与 CI 提示 / PR & CI Notice**：动手修改前请先在对应 Issue 留言认领或先开 **Draft PR** 占位，避免多人重复撞车；保持单个 PR 聚焦单一议题（详见 [参与贡献与 PR 指南](https://github.com/architect9331/MaaPetit/blob/main/docs/zh-cn/develop/contributing.md) / [Contributing Guide](https://github.com/architect9331/MaaPetit/blob/main/docs/en-us/develop/contributing.md)）。推送后 `CI` 工作流将运行 `preflight`（清单与 `.github` YAML 校验），并按改动路径自动触发 `python-checks` / `client-checks` / `rust-checks`（均不读取仓库 Secrets；首次贡献者的 Fork PR 需等待维护者批准触发 CI）。

---

## 🏷️ 变更类型 / Change Type

- [ ] ✨ `feat`: 新功能 / New feature
- [ ] 🐛 `fix`: Bug 修复 / Bug fix
- [ ] ⚡ `perf`: 性能或识别效率优化 / Performance or accuracy improvement
- [ ] ♻️ `refactor`: 重构（无行为变更）/ Refactoring (no functional change)
- [ ] 📖 `docs`: 文档或双语翻译 / Documentation or localization
- [ ] 🧪 `test`: 测试用例 / Tests
- [ ] 👷 `ci`: CI / 构建与发布脚本 / CI or build workflow
- [ ] 🔧 `chore`: 杂项维护 / Maintenance

## 📦 影响范围 / Scope

- [ ] `agent/`（Python 视觉识别 / 自定义动作 / 寻路 / `ort_ctypes`）
- [ ] `client/src/`（React + TypeScript + Vite 前端界面与规划工作台）
- [ ] `client/src-tauri/`（Tauri v2 / Rust 宿主 / HDR `CustomController` / 本地 Web 服务）
- [ ] `tasks/` / `options/` / `resource/` / `interface.json`（任务配置 / 管线 / 模板 / 模型 / `i18n`）
- [ ] `ai/`（本地 stdio MCP 服务 `ai/mcp_server.py`）
- [ ] `docs/` / `README` / `CHANGELOG` / `THIRD_PARTY_NOTICES`（中英对照文档与 `docs/nav.json`）
- [ ] `scripts/` / `build/` / `.github/`（构建、校验、依赖锁与模板/工作流）

---

## ✅ 验证结果 / Verification

<!-- 如实勾选已执行的检查，未执行的请保持未勾选并在下方注明原因，切勿省略或伪造结果。/ Check only what you actually ran; list unexecuted checks honestly below. -->

- [ ] `uv run --frozen python scripts/release.py check`（源码清单、依赖锁、客户端三端版本号、OCR 模型哈希与 JSON/语法校验）
- [ ] `uv run --frozen pytest`（全量 Python 单元测试）
- [ ] `pnpm --dir client run build`（前端 `tsc` 类型检查 + `vite build`，改动 `client/src/` 时勾选）
- [ ] `cargo check --manifest-path client/src-tauri/Cargo.toml --locked`（改动 `client/src-tauri/` 时勾选）
- [ ] `cargo test --manifest-path client/src-tauri/Cargo.toml --lib --locked`（改动 `client/src-tauri/` 时勾选）
- [ ] 🎮 游戏内实机运行验收（分辨率/比例、窗口或全屏、Windows HDR 状态与测试轮数：<!-- e.g. 1920x1080 16:9 窗口，HDR 关，连续 20 竿通过 -->）

**⚠️ 未执行项与原因 / Unexecuted Checks & Notes**：
- <!-- e.g. 仅修改文档与模板，未运行前端/Rust 编译及游戏内实机验证 -->

---

## 📸 截图或录屏（可选）/ Screenshots (Optional)

<!-- 涉及界面改动建议附亮/暗主题对比截图；**务必遮黑游戏右下角 UID、角色/好友昵称与岛名！** / For UI changes, light/dark theme screenshots are helpful. **Mask any in-game UID, nicknames, and island names!** -->

---

## 🛡️ 安全、隐私与规范清单 / Safety, Privacy & Quality Checklist

- [ ] **👁️ 纯视觉与外部输入 / Pure Vision & Input**：仅基于画面视觉识别与外部键鼠模拟，无进程内存读写、注入或网络封包篡改；无自动付费/抽卡/登出操作。
- [ ] **🔒 隐私、密钥与仓库卫生 / Privacy, Secrets & Hygiene**：未提交任何 Token（如 GitHub Token / Webhook URL）、密钥、真实玩家 UID、个人绝对路径、未脱敏截图、运行期产物（`.build/`、`artifacts/`、`config/`、`logs/`、`debug/`）或个人本地 AI 辅助文件（`AGENTS*.md`、`CLAUDE*.md`、`.cursor/` 等）。
- [ ] **🧩 配置兼容与最小改动 / Compatibility & Minimal Diff**：未重命名既有 `tasks/*.json` / `options/*.json` 公开 `name`（避免老用户 `config/mxu-MaaPetit.json` 失效）；未对无关文件批量格式化，未破坏既有诊断脱敏与遥测边界。
- [ ] **🔢 版本号与锁文件同步 / Version & Lockfile Sync**：日常 PR 未手动修改 `interface.json` 或 `client/` 版本号（由 `Build Windows x64` 自动递增）；如调整 Python 依赖或 OCR 模型，已同步更新锁文件（`pyproject.toml` + `uv.lock` + `.python-version` / `build/runtime.lock.json` / `build/resource-models.lock.json`）。
- [ ] **🌐 双语与文档同步 / Bilingual Parity**：新增/修改任务 `$` 文案已同步 `resource/i18n/zh_cn.json` 与 `en_us.json`；前端文案已同步 `client/src/i18n/locales/`；文档已同步 `docs/zh-cn/`、`docs/en-us/` 及 `docs/nav.json`。
- [ ] **📄 编码与换行 / Encoding & EOL**：文本文件均为 **UTF-8 无 BOM**，保持既有文件换行约定（如 `.github/` 使用 LF、`CHANGELOG.md` 保持 CRLF）。
- [ ] **⚖️ 许可与署名 / Licensing**：引入第三方组件或素材时已在 `licenses/` 保存许可原文并在 `THIRD_PARTY_NOTICES.md` 署名；提交内容兼容 `AGPL-3.0-only`。
- [ ] **📋 更新日志 / Changelog**：如为用户可见变更，已在 `CHANGELOG.md` 顶部 `## [待发布]` 下按玩家视角补充简明条目并附 `@你的GitHubID`（纯内部重构、测试或模板调整可不写）。
- [ ] **🔑 提交签名 / Signed Commits**（推荐）：提交已附 GPG / SSH 签名（`git commit -S`）。
