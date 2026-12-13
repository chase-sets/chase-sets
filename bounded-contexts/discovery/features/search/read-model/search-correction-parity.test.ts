import { expect, it } from "vitest";
import { compareSearchCorrection, incumbentSearchCorrection } from "./search-correction-parity.test-support";

const binary = process.env.DISCOVERY_SEARCH_CORRECTION_PARITY_BINARY;

it("observes protected phrases, constrained rewrites, and the shared incumbent lookup budget", async () => {
  const [phrase, finalPrefix, protectedPrefix, shared, over, ties, literal, cjk, served, absent, cached] = (
    await incumbentSearchCorrection()
  ).map(({ expected }) => expected);
  expect(phrase?.attempts[0]?.queries?.simple).toBe(
    "(zard | (charizard <-> bottle)) & (jungel | jungle) & ((004 <-> 102) | (4 <-> 102)) & (136a)",
  );
  expect(finalPrefix?.attempts[0]?.queries?.simple).toBe("(pika) & (char | char:*)");
  expect(protectedPrefix?.attempts[0]?.queries).toBeNull();
  expect(shared?.lookups.map(({ bindings }) => bindings[0])).toEqual(["alpha", "bravo", "charlie"]);
  expect(shared?.attempts[1]?.queries?.simple).toBe("(alpha | alphax) & (charlie | charliex) & (delta)");
  expect(over?.attempts[0]?.queries).toBeNull();
  expect(ties?.attempts[0]?.queries).toBeNull();
  expect(ties?.attempts[1]?.queries?.simple).toBe("(abcdefgh | abczefgx | abczefgy)");
  expect(literal?.attempts[0]?.queries).toBeNull();
  expect(cjk?.attempts[0]?.queries?.simple).toBe("(リザ <-> ザー <-> ード) & (chraizard | charizard)");
  expect(cjk?.lookups.map(({ bindings }) => bindings[0])).toEqual(["chraizard"]);
  expect(served?.lookups).toEqual([]);
  expect(served?.attempts[0]?.protectedQuery).toBe("(tsp) & (136a) & ((op01 <-> 000) | (op01 <-> 0))");
  expect(absent?.attempts[0]?.queries?.simple).toBe("(charzard | charizard) & (4 <-> 102)");
  expect(cached?.lookups.map(({ bindings }) => bindings[0])).toEqual(["absent"]);
});

it.skipIf(!binary)("matches incumbent correction predicates and exact term lookups in Rust", async () => {
  if (!binary) throw new Error("Expected the locked Rust search correction example.");
  expect(await compareSearchCorrection(binary)).toBe(11);
});
