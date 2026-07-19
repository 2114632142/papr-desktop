import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import * as api from "../api";

/**
 * Stats Panel — reading statistics as plain text (no charts).
 */
export default function StatsPanel() {
  const { t, i18n } = useTranslation();

  const weeklyStats = useQuery({
    queryKey: ["stats", "weekly"],
    queryFn: () => api.statsTimeframe(7),
  });

  const monthlyStats = useQuery({
    queryKey: ["stats", "monthly"],
    queryFn: () => api.statsTimeframe(30),
  });

  const topFeeds = useQuery({
    queryKey: ["stats", "topFeeds"],
    queryFn: () => api.topFeedsByEngagement(5),
  });

  const streak = useQuery({
    queryKey: ["stats", "streak"],
    queryFn: () => api.readingStreak(),
  });

  const isLoading =
    weeklyStats.isLoading ||
    monthlyStats.isLoading ||
    topFeeds.isLoading ||
    streak.isLoading;

  const daily = useMemo(() => {
    const rows = weeklyStats.data?.dailyBreakdown ?? [];
    return [...rows].reverse();
  }, [weeklyStats.data]);

  const formatDay = (iso: string) => {
    // iso is "YYYY-MM-DD"
    const [y, m, d] = iso.split("-").map(Number);
    if (!y || !m || !d) return iso;
    const date = new Date(y, m - 1, d);
    const locale =
      { zh: "zh-CN", en: "en-US", ja: "ja-JP" }[i18n.language] ?? "en-US";
    return date.toLocaleDateString(locale, { month: "short", day: "numeric" });
  };

  return (
    <div className="reader stats-container">
      <div className="stats-title">{t("stats.title")}</div>

      {isLoading ? (
        <div className="stats-loading">{t("stats.loading")}</div>
      ) : (
        <>
          <div className="stats-text-grid">
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.thisWeek")}</span>
              <span className="stats-text-value">
                {t("stats.articlesCount", {
                  count: weeklyStats.data?.totalRead ?? 0,
                })}
              </span>
            </div>
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.thisMonth")}</span>
              <span className="stats-text-value">
                {t("stats.articlesCount", {
                  count: monthlyStats.data?.totalRead ?? 0,
                })}
              </span>
            </div>
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.avgDaily")}</span>
              <span className="stats-text-value">
                {t("stats.avgDailyValue", {
                  value: (streak.data?.avgArticlesPerDay ?? 0).toFixed(1),
                })}
              </span>
            </div>
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.starredWeek")}</span>
              <span className="stats-text-value">
                {t("stats.articlesCount", {
                  count: weeklyStats.data?.totalStarred ?? 0,
                })}
              </span>
            </div>
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.streak")}</span>
              <span className="stats-text-value">
                {t("stats.streakValue", {
                  days: streak.data?.currentStreakDays ?? 0,
                })}
              </span>
            </div>
            <div className="stats-text-row">
              <span className="stats-text-label">{t("stats.lastRead")}</span>
              <span className="stats-text-value">
                {streak.data?.lastReadDate
                  ? formatDay(streak.data.lastReadDate)
                  : t("stats.never")}
              </span>
            </div>
          </div>

          {daily.length > 0 && (
            <div className="stats-section">
              <h3 className="stats-section-title">{t("stats.dailyTitle")}</h3>
              <ul className="stats-text-list">
                {daily.map((d) => (
                  <li key={d.date} className="stats-text-list-row">
                    <span className="stats-text-label">{formatDay(d.date)}</span>
                    <span className="stats-text-value">
                      {t("stats.dayLine", {
                        read: d.articlesRead,
                        starred: d.articlesStarred,
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {topFeeds.data && topFeeds.data.length > 0 && (
            <div className="stats-section">
              <h3 className="stats-section-title">{t("stats.topFeedsTitle")}</h3>
              <ol className="stats-text-list stats-text-list-numbered">
                {topFeeds.data.map((f, i) => (
                  <li key={f.feedId} className="stats-text-list-row">
                    <span className="stats-text-label" title={f.title}>
                      {i + 1}. {f.title}
                    </span>
                    <span className="stats-text-value">
                      {t("stats.feedLine", {
                        read: f.articlesRead,
                        starred: f.articlesStarred,
                      })}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      )}
    </div>
  );
}
