import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import * as api from "../api";
import type { RefreshEventPayload, RefreshRunResult, RefreshScope } from "../types";
export type RefreshStatus = {kind:"idle"}|{kind:"running"}|({kind:"success"}&RefreshRunResult)|{kind:"error";message:string};
export function useRefreshController(onFetched:()=>void){
 const [refreshing,setRefreshing]=useState(false); const [status,setStatus]=useState<RefreshStatus>({kind:"idle"});
 const lock=useRef(false), scopeRef=useRef<RefreshScope|undefined>(undefined); const lastErr=useRef<string|null>(null);
 const refresh=(scope?:RefreshScope)=>{ if(lock.current)return; lock.current=true; scopeRef.current=scope; setRefreshing(true); setStatus({kind:"running"}); api.refreshFeeds(undefined,scope).then(r=>{setStatus({kind:"success",...r}); lastErr.current=null; onFetched();}).catch(e=>{const message=e instanceof Error?e.message:String(e); lastErr.current=message; setStatus({kind:"error",message});}).finally(()=>{lock.current=false;setRefreshing(false);}); };
 const retry=()=>refresh(scopeRef.current);
 useEffect(()=>{let off:any; listen<RefreshEventPayload>("refresh-status",e=>{const p=e.payload;if(p.error){if(lastErr.current===p.error)return;lastErr.current=p.error;setStatus({kind:"error",message:p.error});} else if(p.result){lastErr.current=null;setStatus({kind:"success",...p.result});onFetched();}}).then(x=>off=x); return()=>{off?.()};},[onFetched]);
 return {refreshing,status,refresh,retry};
}
