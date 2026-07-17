import { describe,it,expect,vi,afterEach } from "vitest";
import { render,screen,cleanup } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import RefreshStatus from "./RefreshStatus";
afterEach(()=>cleanup());
vi.mock("react-i18next",()=>({useTranslation:()=>({t:(k:string)=>k === "refreshStatus.refreshFailed" ? "Refresh failed" : k})}));
describe("RefreshStatus",()=>{
 it("success displays finishedAt and source counts",()=>{render(<RefreshStatus status={{kind:"success",newArticles:2,succeededSources:1,failedSources:2,finishedAt:123}} onRetry={vi.fn()}/>); expect(screen.getByRole("status").textContent).toContain("refreshStatus.lastRefresh"); expect(screen.getByRole("status").textContent).toContain("refreshStatus.sources");});
 it("error retry button click",async()=>{const retry=vi.fn(); render(<RefreshStatus status={{kind:"error",message:"refreshStatus.refreshFailed"}} onRetry={retry}/>); fireEvent.click(screen.getByRole("button")); expect(screen.getByRole("status").textContent).toContain("Refresh failed"); expect(screen.getByRole("status").textContent).not.toContain("refreshStatus.refreshFailed"); expect(retry).toHaveBeenCalledTimes(1);});
});

