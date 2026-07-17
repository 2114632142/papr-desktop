import { describe,it,expect,vi } from "vitest";
import { render,screen } from "@testing-library/react";
import RefreshStatus from "./RefreshStatus";
vi.mock("react-i18next",()=>({useTranslation:()=>({t:(k:string)=>k})}));
describe("RefreshStatus",()=>{it("renders success and error retry accessibly",()=>{const retry=vi.fn(); const {rerender}=render(<RefreshStatus status={{kind:"success",newArticles:2,succeededSources:1,failedSources:0,finishedAt:123}} onRetry={retry}/>); expect(screen.getByRole("status")).toBeTruthy(); rerender(<RefreshStatus status={{kind:"error",message:"offline"}} onRetry={retry}/>); expect(screen.getByRole("button",{name:"common.retry"})).toBeTruthy();});});
