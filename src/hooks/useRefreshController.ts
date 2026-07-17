import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import * as api from "../api";
import type { RefreshEventPayload, RefreshRunResult, RefreshScope } from "../types";
export type RefreshStatus = {kind:"idle"}|{kind:"running"}|({kind:"success"}&RefreshRunResult)|{kind:"error";message:string};
export function useRefreshController(onFetched:()=>void){
 const [refreshing,setRefreshing]=useState(false); const [status,setStatus]=useState<RefreshStatus>({kind:"idle"});
 const lock=useRef(false), scopeRef=useRef<RefreshScope|undefined>(undefined); const backgroundError=useRef<string|null>(null);
 const refresh=(scope?:RefreshScope)=>{ if(lock.current)return; lock.current=true; scopeRef.current=scope; setRefreshing(true); setStatus({kind:"running"}); api.refreshFeeds(undefined,scope).then(r=>{setStatus({kind:"success",...r}); onFetched();}).catch(()=>{setStatus({kind:"error",message:"refreshStatus.refreshFailed"});}).finally(()=>{lock.current=false;setRefreshing(false);}); };
 const retry=()=>refresh(scopeRef.current);
 useEffect(()=>{let disposed=false; let off:(()=>void)|undefined; listen<RefreshEventPayload>("refresh-status",e=>{const p=e.payload;if(!p.background)return; if(p.error){if(backgroundError.current===p.error)return;backgroundError.current=p.error;setStatus({kind:"error",message:"refreshStatus.refreshFailed"});} else if(p.result){backgroundError.current=null;setStatus({kind:"success",...p.result});onFetched();}}).then(unlisten=>{if(disposed)unlisten();else off=unlisten;}); return()=>{disposed=true;off?.();};},[onFetched]);
 return {refreshing,status,refresh,retry};
}
