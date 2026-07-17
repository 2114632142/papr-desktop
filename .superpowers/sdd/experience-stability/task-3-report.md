# Task 3 report

基线 HEAD: d510bc0。此前代理已提交核心 scheduler/API/types 与 App/Sidebar 接入，工作树仍有未提交的接线调整。

## GREEN
- `pnpm exec vitest run src/hooks/useRefreshController.test.tsx src/components/RefreshStatus.test.tsx`：2 files, 2 tests passed
- `pnpm exec tsc --noEmit`：通过
- `cargo check`：通过

## 本次收口
- scheduler 捕获 `refresh_core` 错误：后台仅发送 `refresh-status` 稳定错误码 `refresh_failed`，原始错误 warn 并返回 Err；Due no-op 保持无事件。
- 补齐 en/zh/ja RefreshStatus 文案（JSON Unicode escape，UTF-8 回读）。
- 新增 hook/component 测试并将 hooks 纳入 Vitest。
- 保留并完成 App/Sidebar scope、retry 接入。

## Concerns
- 事件 toast 去重依赖调用方状态 effect；当前测试覆盖 hook 单飞/失败重试及组件可访问性，未覆盖完整 App 渲染。

## Final verification (17cac0d Task3 fix)
- `pnpm exec vitest run src/hooks/useRefreshController.test.tsx src/components/RefreshStatus.test.tsx`: 2 files, 9 tests passed.
- `pnpm exec vitest run src/components/DigestView.test.tsx src/components/SettingsDialog.test.tsx`: 2 files, 7 tests passed.
- `pnpm exec tsc --noEmit`: passed.
- `cargo check`: passed.
- `git diff --check`: passed.
- App error toast translates i18n keys via `t(refreshStatus.message)`; locale diff restored to minimal UTF-8 keys with no `?` placeholders.
- Hook tests independently cover single-flight, scoped retry, manual success, background filtering/dedup/reset, and unmount cleanup; component tests independently cover success metadata and retry click.

## Task 3 locale/test hardening (99af1cc)
- `src/locales/en.json` `refreshStatus.sources` corrected to `Success {{success}} \\u00b7 Failed {{failed}}` via ASCII byte replacement; zh/ja unchanged and no `?`.
- `useRefreshController.test.tsx`: background=false now waits/asserts handler registration and invokes non-optional; unmount test asserts resolver registration before direct invocation.
- Verification: hook/RefreshStatus 9 tests passed; DigestView/SettingsDialog 7 tests passed; `pnpm exec tsc --noEmit` passed; `git diff --check` passed.
- ASCII JSON verification: en `'Success {{success}} \\xb7 Failed {{failed}}'`; zh/ja values contain `\\xb7`; all no `?`.

## Error-key consistency fix (2026-07-17)
- Unified manual/background hook failures to efreshStatus.refreshFailed.
- Hook tests assert complete key; RefreshStatus mock translates key to Refresh failed and asserts no raw key.
- Verification: 16 tests passed (hook 7, RefreshStatus 2, DigestView 4, SettingsDialog 3); tsc and diff check passed.
