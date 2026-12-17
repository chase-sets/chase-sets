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

const structureDigest = "31b19b2063102fccaf176ca2103cead1ba7f6c4f13838f84567b36a00dc463be";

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
    { count: 134, sha256: "5c042192f96023e17585797f6ad7e29f62f2fb076189ccea0c2c07063fd7ca4d" },
    { count: 73, sha256: "e66a09a5211251a55e6b9bc75b37d6d1d3bf14a2ed29dbb78ae815fd39b7fe2b" },
    { count: 73, sha256: "ed3437b18bff8339d280adf0c964f03a8d5d971b036e9a9c81dbc735b085a9d0" },
    { count: 73, sha256: "ed3437b18bff8339d280adf0c964f03a8d5d971b036e9a9c81dbc735b085a9d0" },
    { count: 90, sha256: "07c8338c3d221b605c7d1105315b4b43ed8d453e569d82fe4f1d68a45957f5e2" },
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
