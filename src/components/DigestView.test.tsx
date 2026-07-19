import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const listArticles = vi.fn();
const getSetting = vi.fn();
const aiDigest = vi.fn();
const cancelAiDigest = vi.fn();
const listDigestArchiveDays = vi.fn();
const getDigestArchive = vi.fn();
const saveDigestArchive = vi.fn();

vi.mock("../api", () => ({
  listArticles: (...args: unknown[]) => listArticles(...args),
  getSetting: (...args: unknown[]) => getSetting(...args),
  aiDigest: (...args: unknown[]) => aiDigest(...args),
  cancelAiDigest: (...args: unknown[]) => cancelAiDigest(...args),
  listDigestArchiveDays: (...args: unknown[]) => listDigestArchiveDays(...args),
  getDigestArchive: (...args: unknown[]) => getDigestArchive(...args),
  saveDigestArchive: (...args: unknown[]) => saveDigestArchive(...args),
}));

vi.mock("../store", () => ({
  useUi: (sel: (s: { openArticle: () => void }) => unknown) =>
    sel({ openArticle: vi.fn() }),
}));

vi.mock("../toast", () => ({
  toast: { show: vi.fn() },
  reportError: vi.fn(),
}));

const tStable = (key: string, opts?: { count?: number }) =>
  opts && opts.count != null ? `${key}:${opts.count}` : key;

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: tStable,
    i18n: { language: "en" },
  }),
}));

vi.mock("../i18n", () => ({
  default: { t: (key: string) => key, language: "en" },
}));

import DigestView from "./DigestView";

function renderDigest(onOpenSettings = vi.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <DigestView onOpenSettings={onOpenSettings} />
    </QueryClientProvider>,
  );
}

describe("DigestView", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listArticles.mockResolvedValue([
      {
        id: 1,
        feedId: 1,
        feedTitle: "Feed A",
        sourceType: "rss",
        title: "Hello",
        author: null,
        snippet: "s",
        imageUrl: null,
        url: "https://example.com/1",
        publishedAt: new Date().toISOString(),
        isRead: false,
        isStarred: false,
        readLater: false,
      },
    ]);
    getSetting.mockImplementation(async (k: string) =>
      k === "ai_api_key" ? "sk-test" : null,
    );
    cancelAiDigest.mockResolvedValue(undefined);
    listDigestArchiveDays.mockResolvedValue([]);
    getDigestArchive.mockResolvedValue(null);
    saveDigestArchive.mockResolvedValue(undefined);
  });
  afterEach(() => cleanup());

  it("cancel invokes cancelAiDigest while generation is busy", async () => {
    aiDigest.mockImplementation(
      (_edition: string, _id: string, _cb: (ev: unknown) => void) =>
        new Promise(() => {}),
    );
    renderDigest();
    await waitFor(() => expect(aiDigest).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByText("digest.cancel")).toBeTruthy());
    fireEvent.click(screen.getByText("digest.cancel"));
    await waitFor(() => expect(cancelAiDigest).toHaveBeenCalled());
  });

  it("first-run cancel restores the pre-run empty snapshot", async () => {
    let push: ((ev: { type: string; data?: unknown }) => void) | null = null;
    aiDigest.mockImplementation(
      (_edition: string, _id: string, cb: (ev: { type: string; data?: unknown }) => void) => {
        push = cb;
        return new Promise(() => {});
      },
    );

    renderDigest();
    await waitFor(() => expect(aiDigest).toHaveBeenCalled());
    expect(push).toBeTruthy();
    push!({ type: "delta", data: "# Partial digest" });
    await waitFor(() => expect(screen.getByText("Partial digest")).toBeTruthy());

    fireEvent.click(screen.getByText("digest.cancel"));

    await waitFor(() => expect(cancelAiDigest).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText("Partial digest")).toBeNull());
  });

  it("renders morning and evening edition controls", async () => {
    aiDigest.mockImplementation(
      (_edition: string, _id: string, _cb: (ev: unknown) => void) =>
        new Promise(() => {}),
    );
    renderDigest();
    await waitFor(() => expect(screen.getByText("digest.morning")).toBeTruthy());
    expect(screen.getByText("digest.evening")).toBeTruthy();
  });

  it("opens advanced settings through the owner callback", async () => {
    getSetting.mockResolvedValue(null);
    const onOpenSettings = vi.fn();
    renderDigest(onOpenSettings);
    fireEvent.click(await screen.findByText("digest.configureAi"));
    expect(onOpenSettings).toHaveBeenCalledWith("advanced");
  });
});
