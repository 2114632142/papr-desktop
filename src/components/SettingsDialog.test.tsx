// Live settings previews: static markers must stay mounted when reader size,
// leading and density change, and they must sit under the same CSS variables /
// data-density the rest of the app uses (applied on <html> like App.tsx).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/app", () => ({
  getVersion: () => Promise.resolve("0.0.0-test"),
}));

vi.mock("@tauri-apps/plugin-autostart", () => ({
  disable: vi.fn(async () => {}),
  enable: vi.fn(async () => {}),
  isEnabled: vi.fn(async () => false),
}));

vi.mock("../api", () => ({
  listFeeds: vi.fn(async () => []),
  getSetting: vi.fn(async () => null),
  listFolders: vi.fn(async () => []),
  setSetting: vi.fn(async () => {}),
  refreshTray: vi.fn(async () => {}),
}));

vi.mock("../hooks/articleActions", () => ({
  useArticleActions: () => ({}),
}));

vi.mock("../hooks/useFocusTrap", () => ({
  useFocusTrap: () => {},
}));

vi.mock("../lib/updater", () => ({
  checkForUpdates: vi.fn(async () => null),
}));

vi.mock("../lib/download", () => ({
  downloadFile: vi.fn(async () => {}),
}));

import "../i18n";
import { READER_FONTS, useUi } from "../store";
import SettingsDialog from "./SettingsDialog";

function renderSettings(initialSection: string) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SettingsDialog
        initialSection={initialSection}
        onClose={() => {}}
        onToast={() => {}}
        onAddFeed={() => {}}
      />
    </QueryClientProvider>,
  );
}

/** Mirror App.tsx: push reader CSS vars + density onto the document root so the
 *  static previews inherit the same live tokens the real reader/list use. */
function applyLiveTokens() {
  const { density, readerFont, readerSize, readerLeading, readerWidth } =
    useUi.getState();
  const root = document.documentElement;
  root.dataset.density = density;
  const font = READER_FONTS[readerFont];
  root.style.setProperty("--reader-font", font.stack);
  root.style.setProperty("--reader-font-adjust", font.adjust);
  root.style.setProperty("--reader-size", `${readerSize}px`);
  root.style.setProperty("--reader-leading", String(readerLeading / 100));
  root.style.setProperty("--reader-width", `${readerWidth}px`);
}

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  // Reset to known defaults so tests don't bleed through localStorage.
  // ReaderFont must be a key of READER_FONTS ("serif" | "sans" | "hyperlegible");
  // an unknown id leaves `font` undefined and applyLiveTokens() throws on font.stack.
  act(() => {
    useUi.getState().setDensity("cozy");
    useUi.getState().setReader({ readerSize: 17, readerLeading: 165, readerWidth: 680 });
    useUi.getState().setReaderFont("serif");
  });
  applyLiveTokens();
});

describe("SettingsDialog live previews", () => {
  it("exposes settings sections as semantic buttons", () => {
    renderSettings("general");
    const current = screen.getByRole("button", { name: /通用|General|一般/ });
    expect(current.getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: /阅读|Reading|読書/ }));
    expect(screen.getByRole("button", { name: /阅读|Reading|読書/ }).getAttribute("aria-current")).toBe("page");
  });

  it("keeps the density preview mounted under a changed data-density", () => {
    renderSettings("appearance");

    const preview = document.querySelector(".settings-density-preview");
    expect(preview).not.toBeNull();
    expect(preview!.querySelectorAll(".settings-density-preview-row").length).toBeGreaterThan(0);
    expect(document.documentElement.dataset.density).toBe("cozy");

    act(() => {
      useUi.getState().setDensity("compact");
    });
    applyLiveTokens();

    // Marker stays rendered; density token on the root is what the mini list inherits.
    const after = document.querySelector(".settings-density-preview");
    expect(after).not.toBeNull();
    expect(after!.querySelectorAll(".settings-density-preview-row").length).toBeGreaterThan(0);
    expect(document.documentElement.dataset.density).toBe("compact");
    expect(screen.getByText(/density preview|列表密度预览|リスト密度/i)).toBeTruthy();
  });

  it("keeps the reading preview mounted under changed size and leading CSS vars", () => {
    renderSettings("reading");

    const preview = document.querySelector(".settings-reading-preview");
    expect(preview).not.toBeNull();
    expect(preview!.querySelector(".settings-reading-preview-body")).not.toBeNull();
    expect(document.documentElement.style.getPropertyValue("--reader-size")).toBe("17px");
    expect(document.documentElement.style.getPropertyValue("--reader-leading")).toBe("1.65");
    expect(document.documentElement.style.getPropertyValue("--reader-font")).toBe(
      READER_FONTS.serif.stack,
    );

    act(() => {
      useUi.getState().setReader({ readerSize: 20, readerLeading: 180 });
    });
    applyLiveTokens();

    const after = document.querySelector(".settings-reading-preview");
    expect(after).not.toBeNull();
    expect(document.documentElement.style.getPropertyValue("--reader-size")).toBe("20px");
    expect(document.documentElement.style.getPropertyValue("--reader-leading")).toBe("1.8");
    expect(document.documentElement.style.getPropertyValue("--reader-font")).toBe(
      READER_FONTS.serif.stack,
    );
    expect(document.documentElement.style.getPropertyValue("--reader-font-adjust")).toBe(
      READER_FONTS.serif.adjust,
    );
    // Static sample copy remains present under the new tokens.
    expect(
      after!.querySelector(".settings-reading-preview-body")?.textContent?.length,
    ).toBeGreaterThan(0);
    expect(screen.getByText(/reading preview|阅读预览|読書プレビュー/i)).toBeTruthy();
  });
});
