import { renderHook, act, waitFor } from "@testing-library/react";
import { vi, describe, it, expect } from "vitest";
import { useRefreshController } from "./useRefreshController";
import * as api from "../api";
vi.mock("../api",()=>({refreshFeeds:vi.fn()}));
vi.mock("@tauri-apps/api/event",()=>({listen:vi.fn(()=>Promise.resolve(()=>{}))}));
describe("useRefreshController",()=>{
 it("single-flights and retries failed scope",async()=>{const fn=vi.mocked(api.refreshFeeds); let resolve!:any; fn.mockReturnValueOnce(new Promise(r=>resolve=r)); const onFetched=vi.fn(); const {result}=renderHook(()=>useRefreshController(onFetched)); act(()=>{result.current.refresh({feedId:2}); result.current.refresh({feedId:2});}); expect(fn).toHaveBeenCalledTimes(1); resolve({newArticles:1,succeededSources:2,failedSources:0,finishedAt:100}); await waitFor(()=>expect(result.current.status.kind).toBe("success")); fn.mockRejectedValueOnce(new Error("offline")); act(()=>result.current.refresh({folderId:3})); await waitFor(()=>expect(result.current.status.kind).toBe("error")); fn.mockResolvedValueOnce({newArticles:0,succeededSources:3,failedSources:0,finishedAt:101}); act(()=>result.current.retry()); await waitFor(()=>expect(result.current.status.kind).toBe("success")); expect(fn).toHaveBeenCalledTimes(3); });
});
