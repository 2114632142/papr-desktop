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

/** Snapshot of a finished (or last-good) digest for one day + edition. */
type DigestSnapshot = {
  markdown: string;
  generatedAt: number | null;
  mode: "ai" | "local";
};

type DigestEdition = "morning" | "evening";

/** In-memory cache for the current JS session (fast path). */
const sessionCache = new Map<string, DigestSnapshot>();

/** localStorage key — survives leaving the digest pane, app restarts, and HMR. */
const PERSIST_PREFIX = "papr.digest.v1:";
/** How many calendar days of digests to keep on disk. */
const ARCHIVE_RETENTION_DAYS = 60;

function persistKey(day: string, edition: DigestEdition): string {
  return `${PERSIST_PREFIX}${day}:${edition}`;
}

function readPersisted(day: string, edition: DigestEdition): DigestSnapshot | null {
  const mem = sessionCache.get(`${day}:${edition}`);
  if (mem?.markdown?.trim()) return mem;
  try {
    const raw = localStorage.getItem(persistKey(day, edition));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as DigestSnapshot;
    if (!parsed || typeof parsed.markdown !== "string" || !parsed.markdown.trim()) {
      return null;
    }
    const snap: DigestSnapshot = {
      markdown: parsed.markdown,
      generatedAt:
        typeof parsed.generatedAt === "number" ? parsed.generatedAt : null,
      mode: parsed.mode === "ai" ? "ai" : "local",
    };
    sessionCache.set(`${day}:${edition}`, snap);
    return snap;
  } catch {
    return null;
  }
}

function writePersisted(
  day: string,
  edition: DigestEdition,
  snap: DigestSnapshot,
): void {
  if (!snap.markdown.trim()) return;
  sessionCache.set(`${day}:${edition}`, snap);
  // SQLite is the durable source of truth (and is included in Papr backups).
  // Keep localStorage as a small instant-read cache / backwards-compatible
  // migration path; a DB write failure must never discard a readable digest.
  void api
    .saveDigestArchive({
      day,
      edition,
      markdown: snap.markdown,
      mode: snap.mode,
      generatedAt: snap.generatedAt,
    })
    .catch(() => {
      // localStorage/session cache remains a readable fallback if the DB write
      // happens during shutdown or a migration failure.
    });
  try {
    localStorage.setItem(persistKey(day, edition), JSON.stringify(snap));
    pruneOldArchives();
  } catch {
    /* quota / private mode — session + SQLite archive still persist it */
  }
}

/** All days that have at least one stored edition, newest first. */
function listArchivedDays(): string[] {
  const days = new Set<string>();
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(PERSIST_PREFIX)) continue;
      // papr.digest.v1:YYYY-MM-DD:morning
      const rest = k.slice(PERSIST_PREFIX.length);
      const day = rest.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(day);
    }
  } catch {
    /* ignore */
  }
  for (const key of sessionCache.keys()) {
    const day = key.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) days.add(day);
  }
  return Array.from(days).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
}

function pruneOldArchives(): void {
  try {
    const cutoff = shiftDayKey(todayKey(), -(ARCHIVE_RETENTION_DAYS - 1));
    const toRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k?.startsWith(PERSIST_PREFIX)) continue;
      const day = k.slice(PERSIST_PREFIX.length, PERSIST_PREFIX.length + 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) toRemove.push(k);
    }
    for (const k of toRemove) localStorage.removeItem(k);
  } catch {
    /* ignore */
  }
}

function todayKey(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Shift a YYYY-MM-DD key by `delta` calendar days (local timezone). */
function shiftDayKey(key: string, delta: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const date = new Date(y, (m ?? 1) - 1, d ?? 1);
  date.setDate(date.getDate() + delta);
  const yy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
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
    readArticle: string;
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
      md += `- **${a.title}**${when} · [${labels.readArticle}](papr://article/${a.id})\n`;
    }
    if (list.length > 3) {
      md += `- _+${list.length - 3}_\n`;
    }
    md += "\n";
  }
  return md;
}

interface Props { onOpenSettings: (section?: string) => void }

export default function DigestView({ onOpenSettings }: Props) {
  const { t, i18n } = useTranslation();
  const openArticle = useUi((s) => s.openArticle);
  const today = todayKey();
  // Which calendar day is on screen — defaults to today; user can step back
  // through archived digests saved on previous opens.
  const [day, setDay] = useState(today);
  const [edition, setEdition] = useState<DigestEdition>("morning");
  // Bump when archives change so the history picker re-renders.
  const [archiveTick, setArchiveTick] = useState(0);
  const dayLabel = formatDayLabel(day, i18n.language);
  const isToday = day === today;

  // Candidate pool for stats + local fallback. Only meaningful for "today" —
  // historical digests are pure archive reads (no re-query of old feeds).
  const candidates = useQuery({
    queryKey: ["digest-candidates", day],
    queryFn: () => api.listArticles({ kind: "today" }, false, null, false, 80, 0),
    staleTime: 60_000,
    enabled: isToday,
  });

  // SQLite-backed archive is the durable source; localStorage below remains a
  // fast cache and migration fallback for digests saved before v23.
  const archiveDaysQ = useQuery({
    queryKey: ["digest-archive-days", archiveTick],
    queryFn: api.listDigestArchiveDays,
    staleTime: 15_000,
  });
  const selectedArchiveQ = useQuery({
    // archiveTick forces a fresh DB read immediately after a save.
    queryKey: ["digest-archive", day, edition, archiveTick],
    queryFn: () => api.getDigestArchive(day, edition),
    staleTime: 15_000,
  });
  const archivedDays = useMemo(() => {
    const days = new Set([
      ...(archiveDaysQ.data ?? []),
      ...listArchivedDays(), // migration fallback for pre-v23 localStorage data
      today,
    ]);
    return Array.from(days).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  }, [archiveDaysQ.data, archiveTick, today]);

  // Once the archive days have loaded, don't force historical navigation back
  // to today just because the old localStorage cache happens to be empty.
  useEffect(() => {
    if (
      !archiveDaysQ.isLoading &&
      day !== today &&
      !archivedDays.includes(day)
    ) {
      setDay(today);
    }
  }, [archiveDaysQ.isLoading, archivedDays, day, today]);

  const aiKey = useQuery({
    queryKey: ["setting", "ai_api_key"],
    queryFn: () => api.getSetting("ai_api_key"),
    staleTime: 30_000,
  });
  // Local OpenAI-compatible proxies may run without a key — treat any configured
  // base URL / provider as "AI ready" the same way summaries do.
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
    if (!isToday) return "";
    return buildLocalDigest(candidates.data ?? [], dayLabel, {
      title: t("digest.title"),
      covering: (s) => t("digest.localCovering", s),
      readArticle: t("digest.readArticle"),
    });
  }, [candidates.data, dayLabel, t, isToday]);

  const restoreSnapshot = useCallback((snapshot: DigestSnapshot) => {
    setMarkdown(snapshot.markdown);
    setGeneratedAt(snapshot.generatedAt);
    setMode(snapshot.mode);
  }, []);

  const goDay = useCallback(
    (next: string) => {
      // Leaving mid-generation: cancel so we don't write into the wrong day.
      if (requestIdRef.current) {
        const id = requestIdRef.current;
        requestIdRef.current = null;
        runRef.current++;
        api.cancelAiDigest(id).catch(() => {});
      }
      setBusy(false);
      setFailed(false);
      setErrorMsg(null);
      setProgressLabel(null);
      setRetry(0);
      setDay(next);
    },
    [],
  );

  const goPrevDay = useCallback(() => {
    const prev = shiftDayKey(day, -1);
    // Prefer a day that has an archive; otherwise allow stepping one day back
    // so the user can still land on "yesterday" before anything was saved.
    goDay(prev);
  }, [day, goDay]);

  const goNextDay = useCallback(() => {
    if (isToday) return;
    const next = shiftDayKey(day, 1);
    // Don't walk past today.
    goDay(next > today ? today : next);
  }, [day, goDay, isToday, today]);

  // Drive generation / archive restore.
  useEffect(() => {
    // Prefer the SQLite archive, fall back to pre-v23 localStorage migration.
    const dbArchive = selectedArchiveQ.data;
    const cached: DigestSnapshot | null = dbArchive
      ? {
          markdown: dbArchive.markdown,
          generatedAt: dbArchive.generatedAt,
          mode: dbArchive.mode,
        }
      : readPersisted(day, edition);

    // Wait for archive lookup before deciding a historical date is empty.
    if (selectedArchiveQ.isLoading) return;

    // Historical day: never call AI — only show what was saved.
    if (!isToday) {
      if (cached) {
        restoreSnapshot(cached);
        setFailed(false);
        setErrorMsg(null);
      } else {
        setMarkdown("");
        setGeneratedAt(null);
        setMode("local");
      }
      setBusy(false);
      setProgressLabel(null);
      return;
    }

    if (aiKey.isLoading || candidates.isLoading) return;

    if (cached && retry === 0) {
      restoreSnapshot(cached);
      setBusy(false);
      setFailed(false);
      setErrorMsg(null);
      setProgressLabel(null);
      return;
    }

    if (!hasAiKey) {
      const at = cached?.generatedAt ?? Date.now();
      const snap: DigestSnapshot = {
        markdown: localMarkdown,
        generatedAt: at,
        mode: "local",
      };
      setMode("local");
      setMarkdown(localMarkdown);
      setGeneratedAt(at);
      setBusy(false);
      setFailed(false);
      setErrorMsg(null);
      if (localMarkdown.trim()) {
        writePersisted(day, edition, snap);
        setArchiveTick((n) => n + 1);
      }
      return;
    }

    const run = ++runRef.current;
    let cancelled = false;
    let settled = false;
    let sawErrorEvent = false;
    let acc = "";
    const previous = readPersisted(day, edition);
    preRunSnapshotRef.current = previous ?? {
      markdown,
      generatedAt,
      mode,
    };
    let streaming = false;

    if (previous?.markdown) {
      restoreSnapshot(previous);
    }

    setMode("ai");
    setBusy(true);
    setFailed(false);
    setErrorMsg(null);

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
          const snap: DigestSnapshot = {
            markdown: text,
            generatedAt: at,
            mode: "ai",
          };
          writePersisted(day, edition, snap);
          setArchiveTick((n) => n + 1);
          setMarkdown(text);
          setGeneratedAt(at);
          setMode("ai");
        } else if (previous) {
          restoreSnapshot(previous);
        }
      })
      .catch((e) => {
        if (cancelled || runRef.current !== run) return;
        if (!sawErrorEvent) {
          setFailed(true);
          setErrorMsg(errorText(e));
        }
        if (previous?.markdown) {
          restoreSnapshot(previous);
        } else if (localMarkdown) {
          const at = Date.now();
          setMarkdown(localMarkdown);
          setMode("local");
          setGeneratedAt(at);
          writePersisted(day, edition, {
            markdown: localMarkdown,
            generatedAt: at,
            mode: "local",
          });
          setArchiveTick((n) => n + 1);
        } else if (streaming) {
          /* partial */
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
      if (!settled && runRef.current === run) {
        const partial = acc.trim();
        if (partial.length > 80) {
          writePersisted(day, edition, {
            markdown: partial,
            generatedAt: Date.now(),
            mode: "ai",
          });
          setArchiveTick((n) => n + 1);
        }
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    day,
    edition,
    hasAiKey,
    aiKey.isLoading,
    candidates.isLoading,
    retry,
    isToday,
    selectedArchiveQ.data,
    selectedArchiveQ.isLoading,
  ]);

  const regenerate = useCallback(() => {
    if (!isToday) return; // history is read-only
    setRetry((n) => n + 1);
  }, [isToday]);

  const cancel = useCallback(async () => {
    const requestId = requestIdRef.current;
    runRef.current++;
    if (requestId) {
      try {
        await api.cancelAiDigest(requestId);
      } catch {
        /* ignore */
      }
    }
    requestIdRef.current = null;
    const snap = readPersisted(day, edition) ?? preRunSnapshotRef.current;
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

  const openSettingsAi = useCallback(() => onOpenSettings("advanced"), [onOpenSettings]);

  // Click handler for rendered markdown: `papr://article/{id}` opens in-app;
  // http(s) opens externally. Also recover links that the model emitted as
  // bare `papr://…` text (no markdown) by matching the attribute after render.
  const onProseClick = useCallback(
    (e: React.MouseEvent) => {
      const link = (e.target as HTMLElement).closest("a");
      if (!link) return;
      const raw = link.getAttribute("href");
      if (!raw) return;
      e.preventDefault();
      e.stopPropagation();

      // Accept papr://article/42 and accidental variants the model may emit.
      const m = raw.match(/^papr:\/\/(?:article\/)?(\d+)/i);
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

  const html = useMemo(() => {
    if (!markdown) return "";
    // Make the bold title itself a deep link when the model only linked
    // "Read" — so the whole headline is clickable, not just the trailing word.
    const enriched = markdown.replace(
      /\*\*([^*]+)\*\*([^\n]*?)\[([^\]]*)\]\(papr:\/\/article\/(\d+)\)/gi,
      (_m, title: string, mid: string, label: string, id: string) =>
        `[**${title}**](papr://article/${id})${mid}[${label}](papr://article/${id})`,
    );
    return renderMarkdown(enriched);
  }, [markdown]);

  const loading = busy && !markdown;
  const empty =
    !busy &&
    !failed &&
    !markdown &&
    (isToday
      ? !candidates.isLoading && (candidates.data?.length ?? 0) === 0
      : true);

  const archiveEmpty = !isToday && !markdown && !busy;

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
              {!isToday && (
                <span className="digest-archive-badge">{t("digest.archiveBadge")}</span>
              )}
            </h2>
            <div className="digest-bar-meta">
              {isToday ? (
                candidates.isLoading ? (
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
                          : t("digest.generatedAt", {
                              time: formatClock(generatedAt),
                            })}
                      </>
                    )}
                  </>
                )
              ) : generatedAt != null ? (
                t("digest.archiveMeta", {
                  time: formatClock(generatedAt),
                  edition: t(`digest.${edition}`),
                })
              ) : (
                t("digest.archiveEmpty")
              )}
            </div>
          </div>
        </div>
        <div className="digest-bar-actions">
          <div className="digest-day-nav" role="group" aria-label={t("digest.historyLabel")}>
            <button
              type="button"
              className="digest-btn digest-btn-icon"
              onClick={goPrevDay}
              disabled={busy}
              title={t("digest.prevDay")}
              aria-label={t("digest.prevDay")}
            >
              <span className="digest-chevron-flip" aria-hidden>
                <Icon name="chevron-right" size={14} />
              </span>
            </button>
            <select
              className="digest-day-select"
              value={day}
              disabled={busy}
              onChange={(e) => goDay(e.target.value)}
              aria-label={t("digest.historyLabel")}
            >
              {archivedDays.map((d) => (
                <option key={d} value={d}>
                  {d === today
                    ? t("digest.todayOption", { date: formatDayLabel(d, i18n.language) })
                    : formatDayLabel(d, i18n.language)}
                </option>
              ))}
              {/* Allow jumping to yesterday even before any archive exists. */}
              {!archivedDays.includes(shiftDayKey(today, -1)) && (
                <option value={shiftDayKey(today, -1)}>
                  {formatDayLabel(shiftDayKey(today, -1), i18n.language)}
                </option>
              )}
            </select>
            <button
              type="button"
              className="digest-btn digest-btn-icon"
              onClick={goNextDay}
              disabled={busy || isToday}
              title={t("digest.nextDay")}
              aria-label={t("digest.nextDay")}
            >
              <Icon name="chevron-right" size={14} />
            </button>
          </div>
          <div className="digest-editions" role="group" aria-label={t("digest.editionLabel")}>
            {(["morning", "evening"] as DigestEdition[]).map((value) => (
              <button
                key={value}
                className="digest-btn"
                aria-pressed={edition === value}
                onClick={() => {
                  setEdition(value);
                  setRetry(0);
                }}
              >
                {t(`digest.${value}`)}
              </button>
            ))}
          </div>
          {busy && (
            <button className="digest-btn" onClick={cancel}>
              {t("digest.cancel")}
            </button>
          )}
          {hasAiKey && isToday && (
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
              <span style={{ marginLeft: 4 }}>
                {progressLabel || t("digest.generating")}
              </span>
            </div>
          )}
          {isOffline && (
            <div className="digest-banner" role="status">
              <Icon name="alert" size={13} />
              <span>{t("digest.offlineSnapshot")}</span>
            </div>
          )}

          {(empty || archiveEmpty) && !loading && (
            <div className="empty digest-empty">
              <div className="glyph">
                <Icon name="sparkle" size={22} />
              </div>
              <div>
                {archiveEmpty ? t("digest.archiveEmpty") : t("digest.empty")}
              </div>
              <div style={{ fontSize: 11.5, color: "var(--muted-2)" }}>
                {archiveEmpty
                  ? t("digest.archiveEmptyHint")
                  : t("digest.emptyHint")}
              </div>
              {archiveEmpty && (
                <button
                  className="empty-retry"
                  style={{ marginTop: 12 }}
                  onClick={() => goDay(today)}
                >
                  {t("digest.backToToday")}
                </button>
              )}
            </div>
          )}

          {failed && !busy && isToday && (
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

          {!hasAiKey &&
            !aiKey.isLoading &&
            !empty &&
            isToday &&
            mode === "local" &&
            markdown && (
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
