import { describe, expect, it } from "vitest";
import {
  candidateFailures,
  cssValues,
  declarations,
  fixture,
  sha256,
  stylesheet,
  stylesheetStructure,
} from "./token-contract";

const structureDigest = "f28665a21a81d5d71a1545aaa2d417ce8e11e3b508798a6eb2269c947a6676c5";

function assertDeclarationInventory(css: string) {
  const blocks = declarations(css).filter((block) => block.entries.length > 0);
  const actual = blocks.map((block) => ({
    count: block.entries.length,
    sha256: sha256(block.entries.map(([name]) => name).join("\n")),
  }));
  expect(
    actual,
    `declaration inventory by block: ${JSON.stringify(blocks.map((block) => ({ selector: block.selector, names: block.entries.map(([name]) => name) })))}`,
  ).toEqual([
    { count: 135, sha256: "65f3596886611f003ffed03405d16040ee5225138155bbecf9ab3d4981bd099f" },
    { count: 74, sha256: "c97bec0eb96fcb0b6032978c92ea68172e1dc8516761b00b0aa26394d01ebc10" },
    { count: 74, sha256: "527e13f89ae127f6b6434f1f2db0d34a78a13017199d8c372b209076d4a919a7" },
    { count: 74, sha256: "527e13f89ae127f6b6434f1f2db0d34a78a13017199d8c372b209076d4a919a7" },
    { count: 90, sha256: "5bcab69f6e1fc56577a339ccb2f041c110251764dcceca9ec8d32988473fe777" },
    { count: 14, sha256: "90c3dd2c5be06f45999fdbda901c6915c17b71ab40c0dedf90b32ba71568a92f" },
  ]);
}

describe("Ink & Foil token values", () => {
  for (const mode of ["light", "dark"] as const) {
    const actual = cssValues(mode);
    for (const [name, entry] of Object.entries(fixture[mode])) {
      it(`${mode}/${name} resolves to the independent candidate`, () => {
        expect(actual[name]).toBe(entry.candidate);
      });
    }
  }

  it("preserves every selector, declaration name/order, alias, import, font, foil and geometry byte", () => {
    assertDeclarationInventory(stylesheet);
    expect(sha256(stylesheetStructure(stylesheet))).toBe(structureDigest);
    console.log(`stylesheet declaration inventory: ${JSON.stringify(declarations(stylesheet))}`);
  });

  it("rejects a one-value drift by mode/property with every other input frozen", () => {
    const mutant = stylesheet.replace("--primary: #4845c6;", "--primary: #1d5fd6;");
    expect(mutant).not.toBe(stylesheet);
    expect(candidateFailures(stylesheet)).toEqual([]);
    expect(candidateFailures(mutant)).toContain("light/--primary: #1d5fd6 != #4845c6");
  });

  it("names an added declaration and its block when the inventory fails", () => {
    const mutant = stylesheet.replace("--primary: #4845c6;", "--primary: #4845c6;\n    --unregistered: #4845c6;");
    expect(() => assertDeclarationInventory(mutant)).toThrow("--unregistered");
  });

  it.each([
    ["added declaration in light block", "--primary: #4845c6;", "--primary: #4845c6;\n    --unregistered: #4845c6;"],
    ["equal-valued alias rebound", "--accent: var(--primary);", "--accent: var(--color-primary);"],
    ["press timing drift", "--motion-press: 85ms;", "--motion-press: 850ms;"],
    ["font import", '@import "@fontsource/space-grotesk/latin-400.css";', ""],
  ])("rejects %s independently of candidate value equality", (_label, before, after) => {
    const mutant = stylesheet.replace(before!, after!);
    expect(mutant).not.toBe(stylesheet);
    expect(sha256(stylesheetStructure(mutant))).not.toBe(structureDigest);
  });

  it("rejects drift in the already-landed foil without defining another foil value", () => {
    const entry = Object.entries(fixture.light).find(([name]) => name.includes("logo-mid"));
    expect(entry).toBeDefined();
    const [name, value] = entry!;
    const mutant = stylesheet.replace(`${name}: ${value.candidate};`, `${name}: transparent;`);
    expect(mutant).not.toBe(stylesheet);
    expect(sha256(stylesheetStructure(mutant))).not.toBe(structureDigest);
  });

  it("retains the explicitly excluded trust hues", () => {
    expect(cssValues("light")["--trust"]).toBe("#0f766e");
    expect(cssValues("dark")["--trust"]).toBe("#2dd4bf");
  });
});
