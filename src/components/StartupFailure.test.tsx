import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import "../i18n";
const { relaunch } = vi.hoisted(() => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch }));
import { StartupFailure } from "./StartupFailure";

describe("StartupFailure", () => {
  afterEach(() => cleanup());
  beforeEach(() => { relaunch.mockReset(); Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } }); });
  it("renders localized recovery actions and copies allowlisted diagnostics", async () => {
    document.body.insertAdjacentHTML("beforeend", '<div id="app-loading">loading</div>');
    render(<StartupFailure status={{ ready:false, code:"database_unavailable", message:"api_key password secret database contents" }} />);
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(document.getElementById("app-loading")).toBeNull();
    expect(screen.queryByText(/api_key|password|secret database/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" })); expect(relaunch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled());
    const copied = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(copied).toContain("database_unavailable"); expect(copied).not.toContain("api_key"); expect(copied).not.toContain("password");
    expect(copied).not.toContain("secret database contents");
  });
  it("shows local feedback when clipboard fails", async () => {
    (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("denied"));
    render(<StartupFailure status={{ ready:false, code:"x", message:"failure" }} />);
    fireEvent.click(screen.getByRole("button", { name: "Copy diagnostics" }));
    expect((await screen.findByRole("status")).textContent).toContain("Unable to copy diagnostics");
  });
});
