import { describe, expect, it } from "vitest";
import { createTrackedProgram, enumerateTrackedRoots, withTemporaryCorpus } from "./tracked-program.mjs";

const compilerOptions = { module: "Preserve", moduleResolution: "Bundler", strict: true, noEmit: true };
const corpus = {
  "tsconfig.json": JSON.stringify({ compilerOptions, include: ["**/*"] }),
  "contracts/event-core/event-store.ts": "export type EventStore = Readonly<{ readAll: () => void }>;\n",
};

describe("tracked TypeScript program", () => {
  it("loads every tracked production source and no test, build output or file outside the workspaces", async () => {
    await withTemporaryCorpus(
      {
        ...corpus,
        "packages/any/deep/module.ts": "export const kept = true;\n",
        "bounded-contexts/any/support/neutral.mts": "export const kept = true;\n",
        "packages/any/deep/module.test.ts": "export {};\n",
        "bounded-contexts/any/tests/fixture.ts": "export {};\n",
        "packages/any/dist/module.js": "export {};\n",
        "scripts/tool.mjs": "export {};\n",
      },
      async (root) => {
        const roots = enumerateTrackedRoots(root);
        expect(roots).toEqual([
          "bounded-contexts/any/support/neutral.mts",
          "contracts/event-core/event-store.ts",
          "packages/any/deep/module.ts",
        ]);
        expect(createTrackedProgram(root, roots).getRootFileNames()).toHaveLength(roots.length);
      },
    );
  });

  it("refuses a program that would miss a tracked source", async () => {
    await withTemporaryCorpus(corpus, async (root) => {
      expect(() => createTrackedProgram(root, enumerateTrackedRoots(root).slice(1))).toThrow(
        /construction roots differ; missing=\[contracts\/event-core\/event-store\.ts\]/,
      );
    });
  });

  it.each([
    ["an unreadable configuration", "{ invalid json"],
    [
      "options that contradict each other",
      JSON.stringify({ compilerOptions: { ...compilerOptions, isolatedDeclarations: true }, include: ["**/*"] }),
    ],
  ])("refuses %s", async (_, tsconfig) => {
    await withTemporaryCorpus({ ...corpus, "tsconfig.json": tsconfig }, async (root) => {
      expect(() => createTrackedProgram(root, enumerateTrackedRoots(root))).toThrow();
    });
  });

  it("keeps a temporary corpus inside its own repository", async () => {
    await expect(withTemporaryCorpus({ "../escape.ts": "export {};" }, async () => undefined)).rejects.toThrow(
      /escapes its repository/,
    );
  });
});
