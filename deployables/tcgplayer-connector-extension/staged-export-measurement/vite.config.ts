import { resolve } from "node:path";
import { defineConfig } from "vite";
import { createWorkspaceSourceAliases } from "../../../scripts/workspace-source-aliases.mjs";

// Build only the diagnostic worker. Never emit a manifest or write to a connector handoff.
export default defineConfig({
  resolve: { alias: createWorkspaceSourceAliases() },
  build: {
    outDir: resolve(import.meta.dirname, "../../../.tmp/staged-export-measurement"),
    emptyOutDir: false,
    rolldownOptions: {
      input: resolve(import.meta.dirname, "../src/staged-export-measurement.ts"),
      output: { entryFileNames: "background.js", codeSplitting: false },
    },
  },
});
