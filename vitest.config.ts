import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// Pure logic modules run in node. Component tests (Settings live previews)
// need a DOM via jsdom and the React plugin for JSX/TSX transforms.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          include: [
            "extension/test/**/*.test.{js,ts}",
            "src/lib/**/*.test.ts",
          ],
          environment: "node",
        },
      },
      {
        plugins: [react()],
        test: {
          name: "components",
          include: [
            "src/components/**/*.test.tsx",
            "src/hooks/**/*.test.tsx",
          ],
          environment: "jsdom",
        },
      },
    ],
  },
});
