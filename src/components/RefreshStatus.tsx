import type { RefreshStatus as Status } from "../hooks/useRefreshController";
import { useTranslation } from "react-i18next";

export default function RefreshStatus({
  status,
  onRetry,
}: {
  status: Status;
  onRetry: () => void;
}) {
  const { t } = useTranslation();

  if (status.kind === "idle" || status.kind === "running") return null;

  if (status.kind === "error") {
    return (
      <span className="sb-refresh-status" role="status">
        {t(status.message)}{" "}
        <button type="button" aria-label={t("common.retry")} onClick={onRetry}>
          {t("common.retry")}
        </button>
      </span>
    );
  }

  const time = new Date(status.finishedAt).toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });

  return (
    <span
      className="sb-refresh-status"
      role="status"
      aria-label={t("refreshStatus.lastRefresh")}
      title={`${t("refreshStatus.lastRefresh")}: ${time} · ${t("refreshStatus.sources", {
        success: status.succeededSources,
        failed: status.failedSources,
      })}`}
    >
      <span className="sb-refresh-label">{t("refreshStatus.lastRefresh")}</span>
      <span className="sb-refresh-sep">: </span>
      <span className="sb-refresh-nums">{time}</span>
      <span className="sb-refresh-sep"> · </span>
      <span className="sb-refresh-nums">
        {t("refreshStatus.sources", {
          success: status.succeededSources,
          failed: status.failedSources,
        })}
      </span>
    </span>
  );
}
