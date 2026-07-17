// First-class daily digest view that owns the reading pane.
//
// P0 surface: stream the existing `ai_digest` command into a structured
// markdown briefing, fall back to a local per-feed scan when no AI key is
// configured, and turn `papr://article/{id}` links into in-app navigation.

import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api";
import { useUi } from "../store";
import { renderMarkdown } from "../lib/markdown";
import { relTime } from "../lib/feedMeta";
import { errorText } from "../lib/errors";
import { isMac } from "../lib/platform";
import { reportError, toast } from "../toast";
import type { ArticleSummary } from "../types";
import Icon from "./Icon";

/** Session cache so re-entering the digest view the same day doesn't re-stream
 *  unless the user explicitly regenerates. Keyed by calendar day in local TZ. */
type DigestSnapshot = {
  markdown: string;
  generatedAt: number | null;
  mode: "ai" | "local";
};

const sessionCache = new Map<string, DigestSnapshot>();
type DigestEdition = "morning" | "evening";

function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function formatClock(ts: number): string {
  return new Date(ts).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDayLabel(key: string, lang: string): string {
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  const locale = { zh: "zh-CN", en: "en-US", ja: "ja-JP" }[lang] ?? "en-US";
  return date.toLocaleDateString(locale, {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

/** Local (no-AI) briefing: group today's-ish recent articles by feed. */
function buildLocalDigest(
  items: ArticleSummary[],
  dayLabel: string,
  labels: {
    title: string;
    covering: (stats: { sources: number; articles: number; unread: number }) => string;
  },
): string {
  if (items.length === 0) return "";

  const byFeed = new Map<string, ArticleSummary[]>();
  for (const a of items) {
    const list = byFeed.get(a.feedTitle) ?? [];
    list.push(a);
    byFeed.set(a.feedTitle, list);
  }
  const feeds = byFeed.size;
  const unread = items.filter((a) => !a.isRead).length;

  let md = `# ${labels.title} · ${dayLabel}\n\n`;
  md += `> ${labels.covering({ sources: feeds, articles: items.length, unread })}\n\n`;

  for (const [feed, list] of byFeed) {
    md += `### ${feed}\n`;
    for (const a of list.slice(0, 3)) {
      const when = a.publishedAt ? ` · ${relTime(a.publishedAt)}` : "";
      md += `- **${a.title}**${when} · [Read](papr://article/${a.id})\n`;
    }
    if (list.length > 3) {
      md += `- _+${list.length - 3}_\n`;
    }
    md += "\n";
  }
  return md;
}

export default function DigestView() {
  const { t, i18n } = useTranslation();
  const openArticle = useUi((s) => s.openArticle);
  const day = todayKey();
  const [edition, setEdition] = useState<DigestEdition>("morning");
  const dayLabel = formatDayLabel(day, i18n.language);

  // Candidate pool for stats + local fallback: local-calendar "today" rows.
  // Backend AI still uses digest_source (recent cap); FE stats/local scan use today.
  const candidates = useQuery({
    queryKey: ["digest-candidates", day],
    queryFn: () => api.listArticles({ kind: "today" }, false, null, false, 80, 0),
    staleTime: 60_000,
  });

  const aiKey = useQuery({
    queryKey: ["setting", "ai_api_key"],
    queryFn: () => api.getSetting("ai_api_key"),
    staleTime: 30_000,
  });
  const hasAiKey = !!(aiKey.data && aiKey.data.trim().length > 0);

  const [markdown, setMarkdown] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [generatedAt, setGeneratedAt] = useState<number | null>(null);
  const [mode, setMode] = useState<"ai" | "local">("local");
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(!navigator.onLine);
  // Bump to force a regenerate even when a session cache exists.
  const [retry, setRetry] = useState(0);
  const runRef = useRef(0);
  const requestIdRef = useRef<string | null>(null);
  const preRunSnapshotRef = useRef<DigestSnapshot>({
    markdown: "",
    generatedAt: null,
    mode: "local",
  });

  // Keep offline badge honest: browser connectivity only. Config/API failures
  // use the error banner, not the offline snapshot label.
  useEffect(() => {
    const on = () => setIsOffline(false);
    const off = () => setIsOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  const stats = useMemo(() => {
    const items = candidates.data ?? [];
    const feeds = new Set(items.map((a) => a.feedId)).size;
    const unread = items.filter((a) => !a.isRead).length;
    return { total: items.length, feeds, unread };
  }, [candidates.data]);

  const localMarkdown = useMemo(() => {
    return buildLocalDigest(candidates.data ?? [], dayLabel, {
      title: t("digest.title"),
      covering: (stats) => t("digest.localCovering", stats),
    });
  }, [candidates.data, dayLabel, t]);

  const restoreSnapshot = useCallback((snapshot: DigestSnapshot) => {
    setMarkdown(snapshot.markdown);
    setGeneratedAt(snapshot.generatedAt);
    setMode(snapshot.mode);
  }, []);

  // Drive generation: prefer AI when a key is configured; otherwise show the
  // local scan. Session-cache hits skip the network entirely.
  useEffect(() => {
    if (aiKey.isLoading || candidates.isLoading) return;

    const cacheKey = `${day}:${edition}`;
    const cached = sessionCache.get(cacheKey);
    if (cached && retry === 0) {
      restoreSnapshot(cached);
      setBusy(false);
      setFailed(false);
      setErrorMsg(null);
      return;
    }

    if (!hasAiKey) {
      setMode("local");
      setMarkdown(localMarkdown);
      setGeneratedAt(Date.now());
      setBusy(false);
      setFailed(false);
      setErrorMsg(null);
      if (localMarkdown) {
        sessionCache.set(cacheKey, {
          markdown: localMarkdown,
          generatedAt: Date.now(),
          mode: "local",
        });
      }
      return;
    }

    const run = ++runRef.current;
    let cancelled = false;
    let settled = false;
    let sawErrorEvent = false;
    let acc = "";
    // Keep the previous readable digest on screen while a new run streams.
    // Only swap in streamed text after the first delta of this run.
    const previous = sessionCache.get(cacheKey) ?? null;
    preRunSnapshotRef.current = {
      markdown,
      generatedAt,
      mode,
    };
    let streaming = false;

    setMode("ai");
    setBusy(true);
    setFailed(false);
    setErrorMsg(null);
    // Intentionally do NOT clear markdown / generatedAt — old snapshot stays
    // until a successful replacement (or an explicit local fallback).

    const requestId = crypto.randomUUID();
    requestIdRef.current = requestId;
    setProgressLabel(t("digest.stageWriting"));
    api
      .aiDigest(edition, requestId, (ev) => {
        if (cancelled || runRef.current !== run) return;
        if (ev.type === "start") {
          setProgressLabel(t("digest.stageCollecting", { count: ev.data.total }));
        } else if (ev.type === "stage") {
          setProgressLabel(
            ev.data === "formatting"
              ? t("digest.stageFormatting")
              : t("digest.stageWriting"),
          );
        } else if (ev.type === "delta") {
          acc += ev.data;
          streaming = true;
          setMarkdown(acc);
        } else if (ev.type === "error") {
          sawErrorEvent = true;
          setFailed(true);
          setErrorMsg(ev.data);
        }
      })
      .then(() => {
        if (cancelled || runRef.current !== run) return;
        const text = acc.trim();
        if (text) {
          const at = Date.now();
          // Only cache complete successful streams — never partial cancel debris.
          sessionCache.set(cacheKey, { markdown: text, generatedAt: at, mode: "ai" });
          setMarkdown(text);
          setGeneratedAt(at);
          setMode("ai");
        } else if (previous) {
          setMarkdown(previous.markdown);
          setGeneratedAt(previous.generatedAt);
        }
      })
      .catch((e) => {
        if (cancelled || runRef.current !== run) return;
        if (!sawErrorEvent) {
          setFailed(true);
          setErrorMsg(errorText(e));
        }
        // Soft-fall back to the local scan on failure so the view is never
        // empty. Config/key errors stay on the error banner — not offline.
        if (localMarkdown) {
          setMarkdown(localMarkdown);
          setMode("local");
          setGeneratedAt(Date.now());
        } else if (previous) {
          setMarkdown(previous.markdown);
          setGeneratedAt(previous.generatedAt);
        } else if (streaming) {
          // Partial stream without a usable fallback — restore nothing extra.
        }
      })
      .finally(() => {
        settled = true;
        if (requestIdRef.current === requestId) {
          requestIdRef.current = null;
        }
        if (runRef.current === run) {
          setBusy(false);
          setProgressLabel(null);
        }
      });

    return () => {
      cancelled = true;
      // Navigating away mid-run: restore the last good snapshot for this
      // edition so re-entry is never stuck on a truncated fragment.
      if (!settled && runRef.current === run) {
        restoreSnapshot(preRunSnapshotRef.current);
      }
    };
    // `retry` intentionally forces a re-run. Omit markdown/generatedAt/mode so
    // streaming setState does not restart the effect; omit `t` because i18n
    // identity can change across renders without a real language switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [day, edition, hasAiKey, aiKey.isLoading, candidates.isLoading, retry]);

  const regenerate = useCallback(() => {
    // Keep sessionCache so the current markdown stays visible while retrying.
    setRetry((n) => n + 1);
  }, []);

  const cancel = useCallback(async () => {
    const requestId = requestIdRef.current;
    const cacheKey = `${day}:${edition}`;
    runRef.current++;
    if (requestId) {
      try {
        await api.cancelAiDigest(requestId);
      } catch {
        /* ignore */
      }
    }
    requestIdRef.current = null;
    const snap = sessionCache.get(cacheKey) ?? preRunSnapshotRef.current;
    restoreSnapshot(snap);
    setBusy(false);
    setProgressLabel(null);
    setFailed(false);
    setErrorMsg(null);
  }, [day, edition, restoreSnapshot]);

  const copyMarkdown = useCallback(async () => {
    if (!markdown) return;
    try {
      await navigator.clipboard.writeText(markdown);
      toast.show(t("digest.copied"));
    } catch (e) {
      reportError(e);
    }
  }, [markdown, t]);

  const openSettingsAi = useCallback(() => {
    // Settings is owned by App; fire a lightweight custom event rather than
    // threading a callback through every intermediate. App listens once.
    window.dispatchEvent(
      new CustomEvent("papr:open-settings", { detail: { section: "advanced" } }),
    );
  }, []);

  // Click handler for rendered markdown: `papr://article/{id}` opens in-app;
  // everything else is ignored here (external links are rare in the digest).
  const onProseClick = useCallback(
    (e: React.MouseEvent) => {
      const link = (e.target as HTMLElement).closest("a");
      if (!link) return;
      const raw = link.getAttribute("href");
      if (!raw) return;
      e.preventDefault();

      const m = raw.match(/^papr:\/\/article\/(\d+)/i);
      if (m) {
        const id = Number(m[1]);
        if (Number.isFinite(id)) openArticle(id);
        return;
      }
      // Absolute http(s) — open externally via the same plugin the reader uses.
      if (/^https?:/i.test(raw) || /^https?:/i.test(link.href)) {
        import("@tauri-apps/plugin-opener")
          .then(({ openUrl }) => openUrl(link.href))
          .catch(() => {});
      }
    },
    [openArticle],
  );

  const html = useMemo(
    () => (markdown ? renderMarkdown(markdown) : ""),
    [markdown],
  );

  const loading = busy && !markdown;
  const empty =
    !busy &&
    !failed &&
    !markdown &&
    !candidates.isLoading &&
    (candidates.data?.length ?? 0) === 0;

  return (
    <div className="reader digest-view" role="main" aria-label={t("digest.title")}>
      {isMac && <div className="reader-toolbar" data-tauri-drag-region />}

      <div className="digest-bar">
        <div className="digest-bar-main">
          <span className="accent-ico digest-bar-ico">
            <Icon name="sparkle-fill" size={15} />
          </span>
          <div className="digest-bar-text">
            <h2 className="digest-bar-title">
              {t("digest.title")}
              <span className="digest-bar-date"> · {dayLabel}</span>
            </h2>
            <div className="digest-bar-meta">
              {candidates.isLoading ? (
                t("common.loading")
              ) : (
                <>
                  {t("digest.stats", {
                    sources: stats.feeds,
                    articles: stats.total,
                    unread: stats.unread,
                  })}
                  {generatedAt != null && (
                    <>
                      {" · "}
                      {mode === "local"
                        ? t("digest.localBadge")
                        : t("digest.generatedAt", { time: formatClock(generatedAt) })}
                    </>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="digest-bar-actions">
          <div className="digest-editions" role="group" aria-label={t("digest.editionLabel")}>
            {(["morning", "evening"] as DigestEdition[]).map((value) => <button key={value} className="digest-btn" aria-pressed={edition === value} onClick={() => { setEdition(value); setRetry(0); }}>{t(`digest.${value}`)}</button>)}
          </div>
          {busy && <button className="digest-btn" onClick={cancel}>{t("digest.cancel")}</button>}
          {hasAiKey && (
            <button
              className="digest-btn"
              onClick={regenerate}
              disabled={busy}
              title={t("digest.regenerate")}
            >
              <Icon name="refresh" size={13} />
              <span>{t("digest.regenerate")}</span>
            </button>
          )}
          <button
            className="digest-btn"
            onClick={copyMarkdown}
            disabled={!markdown}
            title={t("digest.copy")}
          >
            <Icon name="copy" size={13} />
            <span>{t("digest.copy")}</span>
          </button>
        </div>
      </div>

      <div className="reader-scroll digest-scroll" aria-live="polite" aria-busy={busy}>
        <div className="article reader-content digest-content">
          {loading && (
            <div className="ai-loading digest-loading">
              <span className="ai-dot" />
              <span className="ai-dot" />
              <span className="ai-dot" />
              <span style={{ marginLeft: 4 }}>{progressLabel || t("digest.generating")}</span>
            </div>
          )}
          {isOffline && <div className="digest-banner" role="status"><Icon name="alert" size={13} /><span>{t("digest.offlineSnapshot")}</span></div>}

          {empty && (
            <div className="empty digest-empty">
              <div className="glyph">
                <Icon name="sparkle" size={22} />
              </div>
              <div>{t("digest.empty")}</div>
              <div style={{ fontSize: 11.5, color: "var(--muted-2)" }}>
                {t("digest.emptyHint")}
              </div>
            </div>
          )}

          {failed && !busy && (
            <div className="ai-error digest-error">
              <Icon name="alert" size={18} />
              <span>{errorMsg || t("digest.error")}</span>
              <div className="digest-error-actions">
                {hasAiKey ? (
                  <button className="empty-retry" onClick={regenerate}>
                    <Icon name="refresh" size={12} />
                    {t("common.retry")}
                  </button>
                ) : (
                  <button className="empty-retry" onClick={openSettingsAi}>
                    <Icon name="settings" size={12} />
                    {t("digest.configureAi")}
                  </button>
                )}
              </div>
            </div>
          )}

          {!hasAiKey && !aiKey.isLoading && !empty && mode === "local" && markdown && (
            <div className="digest-banner">
              <Icon name="sparkle" size={13} />
              <span>{t("digest.noKeyHint")}</span>
              <button className="digest-banner-btn" onClick={openSettingsAi}>
                {t("digest.configureAi")}
              </button>
            </div>
          )}

          {html && (
            <div
              className="ai-prose digest-prose"
              onClick={onProseClick}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}

          {busy && markdown && (
            <div className="digest-streaming" aria-hidden="true">
              <span className="ai-dot" />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
