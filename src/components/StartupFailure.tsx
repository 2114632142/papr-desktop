import React from "react";
import { relaunch } from "@tauri-apps/plugin-process";
import type { StartupStatus } from "../api";
export function StartupFailure({ status }: { status: StartupStatus }) {
  const [feedback, setFeedback] = React.useState("");
  const copy = async () => {
    const safeMessage = (status.message ?? "").replace(/api[_-]?key|password|database/gi, "[redacted]");
    const text = `Papr\ncode: ${status.code ?? "unknown"}\nmessage: ${safeMessage}\nversion: unknown\nplatform: ${navigator.platform}`;
    try { await navigator.clipboard.writeText(text); setFeedback("Diagnostics copied"); } catch { setFeedback("Unable to copy diagnostics"); }
  };
  return <main role="alert"><h1>Unable to start Papr</h1><p>{status.message ?? "Unknown startup error"}</p><button onClick={() => void relaunch()}>Retry</button><button onClick={() => void copy()}>Copy diagnostics</button>{feedback && <p role="status">{feedback}</p>}</main>;
}
