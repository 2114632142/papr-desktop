import { describe,it,expect,vi } from "vitest";
import { render,screen } from "@testing-library/react";
import { fireEvent } from "@testing-library/react";
import RefreshStatus from "./RefreshStatus";
vi.mock("react-i18next",()=>({useTranslation:()=>({t:(k:string)=>k})}));
describe("RefreshStatus",()=>{
 it("success displays finishedAt and source counts",()=>{render(<RefreshStatus status={{kind:"success",newArticles:2,succeededSources:1,failedSources:2,finishedAt:123}} onRetry={vi.fn()}/>); expect(screen.getByRole("status").textContent).toContain("refreshStatus.lastRefresh"); expect(screen.getByRole("status").textContent).toContain("refreshStatus.sources");});
 it("error retry button click",async()=>{const retry=vi.fn(); render(<RefreshStatus status={{kind:"error",message:"refreshFailed"}} onRetry={retry}/>); fireEvent.click(screen.getByRole("button")); expect(retry).toHaveBeenCalledTimes(1);});
});

