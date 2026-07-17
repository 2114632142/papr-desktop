import React from "react";
import { relaunch } from "@tauri-apps/plugin-process";
import { useTranslation } from "react-i18next";
import type { StartupStatus } from "../api";

export function StartupFailure({ status }: { status: StartupStatus }) {
  const { t } = useTranslation();
  const [feedback, setFeedback] = React.useState("");

  React.useEffect(() => {
    document.getElementById("app-loading")?.remove();
  }, []);

  const diagnosticCode = status.code === "database_unavailable"
    ? status.code
    : "startup_unavailable";
  const safeMessage = status.code === "database_unavailable"
    ? t("startupFailure.body")
    : t("startupFailure.unknown");

  const copy = async () => {
    const text = `Papr\ncode: ${diagnosticCode}\nmessage: ${safeMessage}\nplatform: ${navigator.platform}`;
    try {
      await navigator.clipboard.writeText(text);
      setFeedback(t("startupFailure.copied"));
    } catch {
      setFeedback(t("startupFailure.copyFailed"));
    }
  };

  return (
    <main className="startup-failure" role="alert">
      <div className="startup-failure-card">
        <h1>{t("startupFailure.title")}</h1>
        <p>{safeMessage}</p>
        <div className="startup-failure-actions">
          <button type="button" onClick={() => void relaunch()}>
            {t("startupFailure.retry")}
          </button>
          <button type="button" onClick={() => void copy()}>
            {t("startupFailure.copy")}
          </button>
        </div>
        {feedback && <p role="status">{feedback}</p>}
      </div>
    </main>
  );
}
