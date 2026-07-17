# Papr Experience Stability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复 Papr 当前已确认的界面回归，并让手动/后台刷新及数据库启动失败具有可见、可重试且不泄露凭据的状态。

**Architecture:** `App` 继续拥有设置弹窗和全局布局；日报通过明确 prop 请求打开设置。刷新指标由 `papr-core` 汇总、Tauri scheduler 统一返回并发送事件，前端用一个专用 hook 管理单飞、重试与最近状态。启动阶段始终管理轻量 `StartupStatusState`，前端确认状态正常后才挂载主应用，失败则显示独立恢复页。

**Tech Stack:** React 19、TypeScript、Vitest 3、Testing Library、Zustand、Tauri 2、Rust、SQLite、React Query。

## Global Constraints

- 不改变 Papr 三栏阅读结构，不新增智能收件箱、新闻聚类、日报历史或定时生成。
- 不修改数据库 schema、同步协议、订阅抓取算法或刷新间隔。
- 不自动删除、覆盖、重建或修复用户数据库。
- 诊断信息不得包含 API Key、同步密码或 Newsletter 凭据。
- 不迁移 Newsletter 凭据，不改造 IMAP 取消机制。
- 每项实现先写失败测试，再写最小实现；每个任务单独提交。

---

## File Map

- `src/components/DigestView.tsx`：接收设置入口回调并本地化本地日报链接。
- `src/components/SettingsDialog.tsx`：语义化设置分区导航。
- `src/locales/{en,zh,ja}.json`：修复侧栏键层级并增加刷新/启动文案。
- `crates/papr-core/src/ingestion/refresh.rs`：汇总每次刷新成功/失败源数量。
- `src-tauri/src/scheduler.rs`：返回刷新结构并发送后台刷新状态事件。
- `src-tauri/src/commands.rs`：向前端返回结构化刷新结果和启动状态。
- `src/hooks/useRefreshController.ts`：手动刷新单飞、重试及后台状态去重。
- `src/components/RefreshStatus.tsx`：显示最近刷新结果和重试按钮。
- `src-tauri/src/startup.rs`：隔离可测试的数据库初始化和安全诊断状态。
- `src/components/StartupFailure.tsx`：启动失败恢复界面。
- `src/main.tsx`：启动状态确认后再挂载 `App`。
- `vitest.config.ts`：迁移为 node/components 两个 Vitest projects。

---

### Task 1: 修复本地化、日报设置入口和设置导航

**Files:**
- Modify: `src/components/DigestView.tsx:57-94,339-345,486-500`
- Modify: `src/App.tsx:344,536-540`
- Modify: `src/components/SettingsDialog.tsx:120-131`
- Modify: `src/styles.css`（设置导航按钮 reset 与 `:focus-visible`）
- Modify: `src/locales/en.json:488-500`
- Modify: `src/locales/zh.json:488-500`
- Modify: `src/locales/ja.json:488-500`
- Test: `src/components/DigestView.test.tsx`
- Test: `src/components/SettingsDialog.test.tsx`

**Interfaces:**
- Produces: `DigestView({ onOpenSettings }: { onOpenSettings: (section?: string) => void })`。
- Consumes: `App.openSettings(section?: string)` 和现有 `digest.configureAi`、`sidebar.watchedBadge` 文案。

- [ ] **Step 1: 写失败的日报设置入口与导航语义测试**

```tsx
it("opens advanced settings through the owner callback", async () => {
  getSetting.mockResolvedValue(null);
  const onOpenSettings = vi.fn();
  renderDigest(onOpenSettings);
  fireEvent.click(await screen.findByText("digest.configureAi"));
  expect(onOpenSettings).toHaveBeenCalledWith("advanced");
});

it("exposes settings sections as semantic buttons", () => {
  renderSettings("general");
  const current = screen.getByRole("button", { name: /通用|General|一般/ });
  expect(current.getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByRole("button", { name: /阅读|Reading|読書/ }));
  expect(screen.getByRole("button", { name: /阅读|Reading|読書/ }).getAttribute("aria-current"))
    .toBe("page");
});
```

- [ ] **Step 2: 运行定向测试并确认失败**

Run: `pnpm exec vitest run src/components/DigestView.test.tsx src/components/SettingsDialog.test.tsx`

Expected: 日报测试因组件没有 `onOpenSettings` prop 失败；设置测试因导航项不是 button 失败。

- [ ] **Step 3: 实现明确回调、语义按钮和本地化修复**

```tsx
interface Props {
  onOpenSettings: (section?: string) => void;
}

export default function DigestView({ onOpenSettings }: Props) {
  const openSettingsAi = useCallback(
    () => onOpenSettings("advanced"),
    [onOpenSettings],
  );
  // existing component body
}
```

```tsx
{view === "digest" ? (
  <DigestView onOpenSettings={openSettings} />
) : (
  <Reader onToast={showToast} />
)}
```

```tsx
<button
  type="button"
  key={s.id}
  className={`settings-nav-item ${section === s.id ? "active" : ""}`}
  aria-current={section === s.id ? "page" : undefined}
  onClick={() => setSection(s.id)}
>
  <span className="nav-ico"><Icon name={s.icon} size={15} /></span>
  {t(s.labelKey)}
</button>
```

把 `watchFeed`、`unwatchFeed`、`watchedBadge`、`toastWatched`、`toastUnwatched` 放回三个语言文件的 `sidebar` 对象；为 `digest` 增加 `readArticle`，本地 fallback 使用 `t("digest.readArticle")` 生成 Markdown 链接，不再硬编码 `Read`。

为 `.settings-nav-item` 补 `width: 100%`、`border: 0`、继承字体和文本左对齐，并使用现有 focus ring token 增加 `.settings-nav-item:focus-visible`，避免改成 button 后出现浏览器默认样式。

- [ ] **Step 4: 运行测试、类型检查并确认通过**

Run: `pnpm exec vitest run src/components/DigestView.test.tsx src/components/SettingsDialog.test.tsx && pnpm exec tsc --noEmit`

Expected: 两个测试文件通过，TypeScript 无错误。

- [ ] **Step 5: 提交界面修复**

```bash
git add src/App.tsx src/components/DigestView.tsx src/components/DigestView.test.tsx src/components/SettingsDialog.tsx src/components/SettingsDialog.test.tsx src/styles.css src/locales/en.json src/locales/zh.json src/locales/ja.json
git commit -m "fix: repair digest settings and navigation labels"
```

---

### Task 2: 让核心刷新返回成功和失败源数量

**Files:**
- Modify: `crates/papr-core/src/ingestion/refresh.rs:33-42,174-291,300-375`
- Test: `crates/papr-core/src/ingestion/refresh.rs` 内联 `#[cfg(test)]`

**Interfaces:**
- Produces: `RefreshSummary { new_articles, succeeded_sources, failed_sources, ran }`。
- Produces: `NewsletterPollSummary { new_articles, succeeded_sources, failed_sources }`，仅在 refresh 模块内部使用。
- Consumes: 现有 `RefreshProgress::FeedDone`，不改变其序列化格式。

- [ ] **Step 1: 写失败的汇总计数测试**

在 refresh 模块测试中用本地 mock HTTP feed 构造一个成功源和一个返回错误的源，断言：

```rust
assert_eq!(summary.new_articles, 1);
assert_eq!(summary.succeeded_sources, 1);
assert_eq!(summary.failed_sources, 1);
assert!(summary.ran);
```

另加空 `Due` 测试：

```rust
assert_eq!(summary.succeeded_sources, 0);
assert_eq!(summary.failed_sources, 0);
assert!(!summary.ran);
```

- [ ] **Step 2: 运行核心定向测试并确认编译失败**

Run: `cargo test -p papr-core ingestion::refresh -- --nocapture`

Expected: `RefreshSummary` 尚无 `succeeded_sources` 和 `failed_sources` 字段。

- [ ] **Step 3: 实现最小汇总结构**

```rust
#[derive(Clone, Copy, Debug)]
pub struct RefreshSummary {
    pub new_articles: usize,
    pub succeeded_sources: usize,
    pub failed_sources: usize,
    pub ran: bool,
}

#[derive(Default)]
struct NewsletterPollSummary {
    new_articles: usize,
    succeeded_sources: usize,
    failed_sources: usize,
}
```

RSS `Outcome::NotModified` 和 `Outcome::Updated` 增加成功数，`Outcome::Failed` 和 JoinSet task error 增加失败数；Newsletter 每个 mailbox 成功或失败各计一次。`Due` 空跑四个字段均返回零/false。

- [ ] **Step 4: 运行核心测试**

Run: `cargo test -p papr-core ingestion::refresh -- --nocapture`

Expected: 新增计数测试及原有 refresh 测试通过。

- [ ] **Step 5: 提交刷新指标**

```bash
git add crates/papr-core/src/ingestion/refresh.rs
git commit -m "feat: report refresh source outcomes"
```

---

### Task 3: 接入桌面刷新状态、后台事件和重试

**Files:**
- Modify: `src-tauri/src/scheduler.rs:21-105`
- Modify: `src-tauri/src/commands.rs:346-361`
- Modify: `src/api.ts:81-95`
- Modify: `src/types.ts:201-207`
- Create: `src/hooks/useRefreshController.ts`
- Create: `src/hooks/useRefreshController.test.tsx`
- Create: `src/components/RefreshStatus.tsx`
- Create: `src/components/RefreshStatus.test.tsx`
- Modify: `src/components/Sidebar.tsx:16-27,849-875`
- Modify: `src/App.tsx:102-105,247-257,301-332,526-534`
- Modify: `src/locales/en.json`
- Modify: `src/locales/zh.json`
- Modify: `src/locales/ja.json`

**Interfaces:**
- Produces Rust/TypeScript `RefreshRunResult { newArticles, succeededSources, failedSources, finishedAt }`。
- Produces Tauri event `refresh-status` with `RefreshEventPayload { result, background, error }`。
- Produces `useRefreshController(onFetched)` returning `{ refreshing, status, refresh, retry }`。
- `Sidebar` consumes `refreshStatus` and `onRetryRefresh`。

```ts
export type RefreshScope = { feedId?: number; folderId?: number };
export interface RefreshRunResult {
  newArticles: number;
  succeededSources: number;
  failedSources: number;
  finishedAt: number;
}
export interface RefreshEventPayload {
  result: RefreshRunResult | null;
  background: boolean;
  error: string | null;
}
```

- [ ] **Step 1: 写失败的 hook 单飞、统计、失败和重试测试**

```ts
it("keeps one in-flight refresh and exposes retry after failure", async () => {
  refreshFeeds.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({
    newArticles: 0,
    succeededSources: 3,
    failedSources: 0,
    finishedAt: 100,
  });
  const { result } = renderHook(() => useRefreshController(onFetched));
  act(() => { result.current.refresh(); result.current.refresh(); });
  expect(refreshFeeds).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(result.current.status.kind).toBe("error"));
  act(() => result.current.retry());
  await waitFor(() => expect(result.current.status.kind).toBe("success"));
  expect(refreshFeeds).toHaveBeenCalledTimes(2);
});
```

再写后台事件去重测试：相同失败指纹在连续事件中只调用一次错误 toast，成功事件清除失败指纹。

- [ ] **Step 2: 运行 hook 测试并确认失败**

Run: `pnpm exec vitest run src/hooks/useRefreshController.test.tsx src/components/RefreshStatus.test.tsx`

Expected: hook 和组件尚不存在。

- [ ] **Step 3: 在 scheduler 返回并发送结构化结果**

```rust
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshRunResult {
    pub new_articles: usize,
    pub succeeded_sources: usize,
    pub failed_sources: usize,
    pub finished_at: i64,
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshEventPayload {
    pub result: Option<RefreshRunResult>,
    pub background: bool,
    pub error: Option<String>,
}
```

`refresh_all` 返回 `AppResult<RefreshRunResult>`；每次实际运行完成后发送：

```rust
let _ = app.emit("refresh-status", RefreshEventPayload {
    result: Some(result.clone()),
    background: progress.is_none(),
    error: None,
});
```

后台 `refresh_all` 返回错误时发送 `error` 事件；错误只含稳定、已清洗的用户文案，完整错误继续进入本地日志。`Due` 空跑不发送提示事件。

- [ ] **Step 4: 实现前端 hook 和状态组件**

```ts
export type RefreshStatus =
  | { kind: "idle" }
  | { kind: "running" }
  | ({ kind: "success" } & RefreshRunResult)
  | { kind: "error"; message: string };

export function useRefreshController(onFetched: () => void): {
  refreshing: boolean;
  status: RefreshStatus;
  refresh: (scope?: RefreshScope) => void;
  retry: () => void;
}
```

`refresh` 使用同步 `useRef` 单飞锁，保存最后 scope；成功后调用 `onFetched`，失败后保留 retry。`RefreshStatus` 在侧栏底部刷新按钮旁显示最后时间和“成功 N / 失败 N”，失败状态包含 `common.retry` 按钮。后台相同错误使用 `useRef` 指纹去重，成功事件重置指纹。

- [ ] **Step 5: 运行刷新测试和类型检查**

Run: `pnpm exec vitest run src/hooks/useRefreshController.test.tsx src/components/RefreshStatus.test.tsx && pnpm exec tsc --noEmit && cargo check`

Expected: hook/组件测试通过，前后端结构字段一致，Rust/TS 编译通过。

- [ ] **Step 6: 提交刷新状态闭环**

```bash
git add src-tauri/src/scheduler.rs src-tauri/src/commands.rs src/api.ts src/types.ts src/hooks/useRefreshController.ts src/hooks/useRefreshController.test.tsx src/components/RefreshStatus.tsx src/components/RefreshStatus.test.tsx src/components/Sidebar.tsx src/App.tsx src/locales/en.json src/locales/zh.json src/locales/ja.json
git commit -m "feat: surface refresh health and retry"
```

---

### Task 4: 将数据库启动失败变为可见恢复状态

**Files:**
- Create: `src-tauri/src/startup.rs`
- Modify: `src-tauri/Cargo.toml`（测试使用锁文件现有的 `tempfile = "3.27.0"`）
- Modify: `src-tauri/src/lib.rs:55-112,307-310`
- Modify: `src-tauri/src/commands.rs`
- Modify: `src/api.ts`
- Create: `src/components/StartupFailure.tsx`
- Create: `src/components/StartupFailure.test.tsx`
- Modify: `src/main.tsx:31-48`
- Modify: `src/styles.css`
- Modify: `src/locales/en.json`
- Modify: `src/locales/zh.json`
- Modify: `src/locales/ja.json`

**Interfaces:**
- Produces `StartupStatus { ready: boolean, code: string | null, message: string | null }`。
- Produces Tauri command `startup_status(State<StartupStatusState>) -> StartupStatus`，不依赖 `AppState`。
- Produces `initialize_database(data_dir: &Path) -> AppResult<AppState>`。

- [ ] **Step 1: 写失败的 Rust 初始化错误传播测试**

```rust
#[test]
fn invalid_data_directory_returns_safe_status() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let status = startup_status_for_result(initialize_database(file.path()));
    assert!(!status.ready);
    assert_eq!(status.code.as_deref(), Some("database_unavailable"));
    assert!(!status.message.as_deref().unwrap_or_default().contains("api_key"));
}
```

另写成功临时目录测试，断言创建 `papr.db`、四个 reader 并返回 ready；测试结束仅由 tempfile 自动清理测试目录，不操作用户数据。

- [ ] **Step 2: 运行 Rust 测试并确认失败**

Run: `cargo test -p papr startup -- --nocapture`

Expected: `startup` 模块和 helper 尚不存在。

- [ ] **Step 3: 实现始终可用的启动状态**

```rust
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupStatus {
    pub ready: bool,
    pub code: Option<String>,
    pub message: Option<String>,
}

pub struct StartupStatusState(pub StartupStatus);
```

在 `src-tauri/Cargo.toml` 增加：

```toml
[dev-dependencies]
tempfile = "3.27.0"
```

`setup` 不再使用 `expect` 或忽略 `create_dir_all`：先运行初始化 helper；成功时管理 `AppState` 和 ready 状态，失败时记录完整本地日志、只管理清洗后的 failure 状态并返回 `Ok(())`，使 WebView 可以显示恢复页。顶层 `.run(...).expect(...)` 改为 `if let Err(error) = ... { eprintln!("Papr runtime error: {error}"); }`。

- [ ] **Step 4: 写失败的启动恢复页测试**

```tsx
it("offers relaunch and copies only safe diagnostics", async () => {
  render(<StartupFailure status={{
    ready: false,
    code: "database_unavailable",
    message: "Database could not be opened",
  }} />);
  fireEvent.click(screen.getByRole("button", { name: /重试|Retry|再試行/ }));
  expect(relaunch).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: /复制|Copy|コピー/ }));
  expect(writeText).toHaveBeenCalledWith(expect.stringContaining("database_unavailable"));
});
```

- [ ] **Step 5: 启动检查完成后再挂载主应用**

```tsx
async function bootstrap() {
  const status = await api.startupStatus();
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        {status.ready ? (
          <QueryClientProvider client={queryClient}><App /></QueryClientProvider>
        ) : (
          <StartupFailure status={status} />
        )}
      </ErrorBoundary>
    </React.StrictMode>,
  );
}

void bootstrap();
```

重试调用已有 `@tauri-apps/plugin-process` 的 `relaunch()`；复制仅包含版本、平台、稳定错误 code 和清洗后的 message，不包含设置值或数据库内容。

- [ ] **Step 6: 运行启动测试和编译检查**

Run: `cargo test -p papr startup -- --nocapture && pnpm exec vitest run src/components/StartupFailure.test.tsx && pnpm exec tsc --noEmit && cargo check`

Expected: Rust 初始化测试、恢复页测试、TS/Rust 检查全部通过。

- [ ] **Step 7: 提交启动恢复**

```bash
git add src-tauri/Cargo.toml src-tauri/src/startup.rs src-tauri/src/lib.rs src-tauri/src/commands.rs src/api.ts src/components/StartupFailure.tsx src/components/StartupFailure.test.tsx src/main.tsx src/styles.css src/locales/en.json src/locales/zh.json src/locales/ja.json
git commit -m "fix: show recoverable database startup errors"
```

---

### Task 5: 迁移 Vitest 配置并完成全链路验收

**Files:**
- Modify: `vitest.config.ts`
- Verify only: all files changed by Tasks 1-4

**Interfaces:**
- Produces Vitest projects `node` 和 `components`，保留现有测试文件匹配范围。

- [ ] **Step 1: 将弃用配置改为两个 projects**

```ts
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: ["extension/test/**/*.test.{js,ts}", "src/lib/**/*.test.ts"],
          environment: "node",
        },
      },
      {
        plugins: [react()],
        test: {
          name: "components",
          include: ["src/components/**/*.test.tsx", "src/hooks/**/*.test.tsx"],
          environment: "jsdom",
        },
      },
    ],
  },
});
```

- [ ] **Step 2: 运行完整自动化验证**

Run: `pnpm test`

Expected: 全部测试通过，输出中不再出现 `environmentMatchGlobs is deprecated`。

Run: `pnpm build`

Expected: TypeScript 和 Vite production build 成功。

Run: `cargo check && cargo test --workspace`

Expected: Rust workspace 编译和测试全部通过。

- [ ] **Step 3: 在当前 Tauri dev 窗口进行真实验收**

逐项验证：

1. 关注源显示“已关注”，日报链接显示当前语言，不出现原始 i18n key。
2. 日报“去配置 AI”直接打开高级设置。
3. 设置左侧导航可 Tab 聚焦，Enter/Space 切换，焦点样式可见。
4. 连续点击刷新只产生一次请求；完成后显示时间、成功数和失败数。
5. 模拟一个失效 feed 后出现失败状态和重试按钮；后台相同失败不重复刷 toast。
6. 使用隔离临时 app-data 启动模拟数据库不可写，显示恢复页；不得改动真实用户数据库。

- [ ] **Step 4: 检查变更范围并提交配置**

Run: `git diff --check && git status --short`

Expected: 无空白错误；只出现计划内文件。

```bash
git add vitest.config.ts
git commit -m "test: split Vitest node and component projects"
```

- [ ] **Step 5: 记录最终证据**

Run: `git log --oneline -6 && git status --short`

Expected: 设计、计划及四个实现提交可见，工作树干净；在最终报告中只汇总测试数量、关键 UI 验收结果和提交哈希，不粘贴长日志。
