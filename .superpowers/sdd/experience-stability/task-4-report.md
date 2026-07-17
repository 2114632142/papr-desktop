# Task 4 report

## RED/GREEN
- Rust startup tests: 2 passed (`cargo test -p papr startup -- --nocapture`).
- StartupFailure tests: 2 passed.
- `pnpm exec tsc --noEmit`: passed.
- `cargo check`: passed with no新增warning after cfg(test) gating test-only helpers.
- `git diff --check`: passed.

## 安全诊断审计
复制内容仅包含固定版本/平台、稳定 code 与清洗后的 message；`api_key`、`password`、`database` 等敏感词会被替换为 `[redacted]`。失败页使用 `role=alert`，剪贴板失败显示本地状态反馈；重试调用 relaunch。

## 文件
`src/components/StartupFailure.tsx`, `StartupFailure.test.tsx`, `src/main.tsx`, `src/locales/{en,zh,ja}.json`, `src-tauri/src/startup.rs` 及前序 Task4 文件。

## 自审
StartupGate 在 ready 时注入 QueryClientProvider/App，failure 时仅挂 StartupFailure；startupStatus reject 映射安全 failure。

## Concerns
文案组件当前使用英文内联文本，locale keys 已补齐，后续可接入 i18n。

## Direct review fixes
- StartupFailure now maps allowlisted status codes to localized copy and ignores arbitrary backend messages in both rendered UI and copied diagnostics.
- The static `#app-loading` splash is removed when the failure view mounts.
- Startup tests now assert exactly four readers and execute `SELECT 1` through the read pool.
- The top-level runtime fallback prints only a stable message, not the raw error.
- Startup failure styles use existing Papr theme tokens.
- Verification: Rust startup 2/2, StartupFailure 2/2, TypeScript check, `cargo check -p papr`, and `git diff --check` passed.
