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

const structureDigest = "b15e0bc4aebd346d8ce70f9e42edb8b2525968dfe52ebc70486ad87bf4b4358a";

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
    { count: 141, sha256: "4e1b2ad8be1ae85cbcdddaf148efffd68ca9cfb012549997e6935edbb73f6c5f" },
    { count: 80, sha256: "59721cfd23df0da906ce9f29ad2d7623833797b1c96a4f79278197b0eaf1da24" },
    { count: 74, sha256: "78380d1c7808918286c3610b5366f27c4617d21ca99c19f6c8e73566d207f0eb" },
    { count: 74, sha256: "78380d1c7808918286c3610b5366f27c4617d21ca99c19f6c8e73566d207f0eb" },
    { count: 90, sha256: "5bcab69f6e1fc56577a339ccb2f041c110251764dcceca9ec8d32988473fe777" },
    { count: 14, sha256: "7d2ac05eab1ddf809aeb903795e3a4aa15b69290a131aa7489c123483c8976fa" },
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
