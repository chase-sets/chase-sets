import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as observation from "../../connector-feed/domain/seller-sign-in-observation";
import { createSellerSignIn } from "../domain/seller-sign-in";
import { evaluate } from "./coordinator-mutation-support";

const t1 = "2026-12-15T10:00:00.000Z";
const t2 = "2026-12-15T10:05:00.000Z";
const header = (value: string) => ({ "X-Channel-Seller-Sign-In": value });
const source = readFileSync(new URL("../domain/seller-sign-in.ts", import.meta.url), "utf8");
const mutant = (from: string, to: string) => {
  if (source.split(from).length !== 2) throw new Error(`anchor: ${from}`);
  return evaluate(source.replace(from, to), {
    "../../connector-feed/domain/seller-sign-in-observation": observation,
  }).createSellerSignIn as typeof createSellerSignIn;
};

describe("seller-local sign-in observation", () => {
  it("sends nothing until a read observes, then the latest observation on every claim", () => {
    const pass = createSellerSignIn().begin("a");
    expect(pass.header()).toEqual({});
    pass.observe(false, t1);
    expect(pass.header()).toEqual(header(`signed-out ${t1}`));
    pass.observe(true, t2);
    // Level-triggered: reading it never clears it; only a later observation replaces it.
    expect(pass.header()).toEqual(header(`signed-in ${t2}`));
    expect(pass.header()).toEqual(header(`signed-in ${t2}`));
  });
  it("keeps it across passes of the same pairing, and starts empty after a restart", () => {
    const signIn = createSellerSignIn();
    signIn.begin("a", 1).observe(true, t1);
    expect(signIn.begin("a", 1).header()).toEqual(header(`signed-in ${t1}`));
    // A restarted worker has no memory: nothing is sent until a fresh read observes.
    expect(createSellerSignIn().begin("a", 1).header()).toEqual({});
  });
  it("starts a new pairing empty and ignores a read from the old pairing that finishes later", () => {
    const run = (create: typeof createSellerSignIn) => {
      const signIn = create();
      const old = signIn.begin("a", 1);
      old.observe(false, t1);
      const repaired = signIn.begin("a", 2);
      const fresh = repaired.header();
      // The old pairing's in-flight read completes after the new pairing began.
      old.observe(true, t2);
      return { fresh, after: repaired.header(), old: old.header() };
    };
    expect(run(createSellerSignIn)).toEqual({ fresh: {}, after: {}, old: {} });
    // Without the epoch fence the old pairing's read becomes the new pairing's observation.
    const unfenced = mutant("if (epoch === started) latest =", "latest =");
    expect(run(unfenced).after).toEqual(header(`signed-in ${t2}`));
    // Without the reset the new pairing inherits the old observation.
    const inherited = mutant("        latest = undefined;\n", "");
    expect(run(inherited).fresh).toEqual(header(`signed-out ${t1}`));
  });
  it("treats another connection like another pairing", () => {
    const signIn = createSellerSignIn();
    signIn.begin("a").observe(true, t1);
    expect(signIn.begin("b").header()).toEqual({});
  });
});
