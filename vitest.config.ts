import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Pure logic modules run in node. Component tests (Settings live previews)
// need a DOM via jsdom and the React plugin for JSX/TSX transforms.
export default defineConfig({
  plugins: [react()],
  test: {
    include: [
      "extension/test/**/*.test.{js,ts}",
      "src/lib/**/*.test.ts",
      "src/components/**/*.test.tsx",
      "src/hooks/**/*.test.tsx",
    ],
    environmentMatchGlobs: [
      ["src/components/**/*.test.tsx", "jsdom"],
      ["src/hooks/**/*.test.tsx", "jsdom"],
      ["**/*", "node"],
    ],
  },
});
