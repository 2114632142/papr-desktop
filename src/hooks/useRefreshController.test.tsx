import { renderHook, act, waitFor } from "@testing-library/react";
import { vi, describe, it, expect, beforeEach } from "vitest";
import { useRefreshController } from "./useRefreshController";
import * as api from "../api";
vi.mock("../api",()=>({refreshFeeds:vi.fn()}));
const {listenMock}=vi.hoisted(()=>({listenMock:vi.fn()})); vi.mock("@tauri-apps/api/event",()=>({listen:listenMock}));
let eventHandler:any; let resolveListen:any;
beforeEach(()=>{vi.clearAllMocks(); eventHandler=undefined; resolveListen=undefined; listenMock.mockImplementation((_n:string, h:any)=>{eventHandler=h; return new Promise(r=>resolveListen=r)});});
const ok={newArticles:1,succeededSources:2,failedSources:0,finishedAt:100};
describe("useRefreshController",()=>{
 it("pending single-flight",()=>{const fn=vi.mocked(api.refreshFeeds); fn.mockReturnValue(new Promise(()=>{})); const {result}=renderHook(()=>useRefreshController(vi.fn())); act(()=>{result.current.refresh({feedId:2}); result.current.refresh({feedId:3});}); expect(fn).toHaveBeenCalledTimes(1); expect(fn).toHaveBeenCalledWith(undefined,{feedId:2});});
 it("reject preserves scope and retries same scope",async()=>{const fn=vi.mocked(api.refreshFeeds); fn.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(ok); const {result}=renderHook(()=>useRefreshController(vi.fn())); act(()=>result.current.refresh({folderId:3})); await waitFor(()=>expect(result.current.status).toEqual({kind:"error",message:"refreshStatus.refreshFailed"})); act(()=>result.current.retry()); await waitFor(()=>expect(result.current.status.kind).toBe("success")); expect(fn).toHaveBeenNthCalledWith(2,undefined,{folderId:3});});
 it("manual success calls result and onFetched",async()=>{const fn=vi.mocked(api.refreshFeeds); fn.mockResolvedValue(ok); const fetched=vi.fn(); const {result}=renderHook(()=>useRefreshController(fetched)); act(()=>result.current.refresh()); await waitFor(()=>expect(result.current.status.kind).toBe("success")); expect(result.current.status).toMatchObject(ok); expect(fetched).toHaveBeenCalledTimes(1);});
 it("ignores background=false",async()=>{const {result}=renderHook(()=>useRefreshController(vi.fn())); await waitFor(()=>expect(eventHandler).toEqual(expect.any(Function))); act(()=>eventHandler({payload:{background:false,result:ok,error:null}})); expect(result.current.status.kind).toBe("idle");});
 it("deduplicates duplicate background error",()=>{const {result}=renderHook(()=>useRefreshController(vi.fn())); const p={background:true,result:null,error:"refresh_failed"}; act(()=>{eventHandler({payload:p});eventHandler({payload:p});}); expect(result.current.status).toEqual({kind:"error",message:"refreshStatus.refreshFailed"});});
 it("background success resets error dedup",()=>{const {result}=renderHook(()=>useRefreshController(vi.fn())); const err={background:true,result:null,error:"refresh_failed"}; act(()=>eventHandler({payload:err})); act(()=>eventHandler({payload:{background:true,result:ok,error:null}})); act(()=>eventHandler({payload:err})); expect(result.current.status.kind).toBe("error");});
 it("unmount before listen resolves immediately unlistens",async()=>{const unlisten=vi.fn(); const {unmount}=renderHook(()=>useRefreshController(vi.fn())); await waitFor(()=>expect(resolveListen).toEqual(expect.any(Function))); unmount(); resolveListen(unlisten); await Promise.resolve(); expect(unlisten).toHaveBeenCalledTimes(1);});
});


