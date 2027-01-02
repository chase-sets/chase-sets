import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { joinRecords, planNativeParity } from "./native-parity-runs.mjs";

const roots = [];
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), "native-parity-runs-"));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const cart = "bounded-contexts/checkout/features/cart/cart-native-runner-parity.db.test.ts";
const cartText = `
  const name = "checkout_cart_runner_parity";
  const binary = process.env.CHECKOUT_CART_RUNNER_BINARY;
  const comment = "checkout-cart-runner-parity:" + marker;
`;
const crate = "bounded-contexts/checkout/features/cart/cart-runner";
const probe = {
  [`${crate}/examples/cart_runner_parity.rs`]: "",
  [`${crate}/Cargo.toml`]: `[[example]]\nname = "cart_runner_parity"\nrequired-features = ["native-postgres", "loopback"]\n\n[features]\n`,
};

describe("the runs of a parity dispatch", () => {
  it("plans each spec of the API host once for each PostgreSQL version", () => {
    const root = repository({ "deployables/platform-api/__tests__/native-checkout-parity.test.ts": "" });
    const runs = planNativeParity(root, { specs: "checkout, checkout", postgres: "both" });
    expect(runs.map(({ kind, name, postgres }) => [kind, name, postgres])).toEqual([
      ["host", "checkout", "16"],
      ["host", "checkout", "18"],
    ]);
  });

  it("runs without TypeScript only what has a record", () => {
    const record = { [cart.replace(".test.ts", ".recorded.txt")]: "" };
    const api = { "deployables/platform-api/__tests__/native-checkout-parity.test.ts": "" };
    const opens = { [cart]: `${cartText} await openRecordedIncumbent({});` };
    const plan = (files, specs = cart, recorded = "alone", postgres = "both") =>
      planNativeParity(repository({ ...probe, ...files }), { specs, postgres, recorded });
    expect(plan({ ...opens, ...record }).map(({ postgres }) => postgres)).toEqual(["16", "18"]);
    expect(() => plan(opens)).toThrow(`${cart} has no record yet`);
    expect(() => plan({ [cart]: cartText, ...record })).toThrow(`${cart} records nothing`);
    expect(() => plan({ ...opens, ...record, ...api }, `${cart} checkout`)).toThrow("checkout records nothing");
    // A first record has no file before it, and takes both servers.
    expect(plan(opens, cart, "write")).toHaveLength(2);
    expect(() => plan({ [cart]: cartText }, cart, "write")).toThrow(`${cart} records nothing`);
    expect(() => plan(opens, cart, "write", "16")).toThrow("both PostgreSQL versions");
    expect(() => plan(opens, cart, "true")).toThrow("compare, alone or write");
  });

  it("joins what both servers wrote, and only where it is the same", () => {
    const path = cart.replace(".test.ts", ".recorded.txt");
    const text = (majors, row = "1") => `# A record.\nfrom TypeScript on PostgreSQL ${majors}\n\n## a\n  ${row}\n`;
    const join2 = (...texts) => {
      const from = repository(Object.fromEntries(texts.map((written, run) => [`recorded-${run}/${path}`, written])));
      const to = repository({});
      expect(joinRecords(from, to)).toEqual([path]);
      return readFileSync(join(to, path), "utf8");
    };
    expect(join2(text("18"), text("16"))).toBe(text("16 18"));
    // Both met the record that was there.
    expect(join2(text("16 18"), text("16 18"))).toBe(text("16 18"));
    expect(() => join2(text("16"), text("18", "2"))).toThrow(`${path}: PostgreSQL 16 and 18 did not write the same`);
    expect(() => join2(text("16"))).toThrow("not written on PostgreSQL 16 and 18");
    expect(() => join2(text("16 18"))).toThrow("not written on PostgreSQL 16 and 18");
    expect(() => join2(text("16 18"), "nothing")).toThrow("did not write the same");
    expect(() => joinRecords(repository({}), repository({}))).toThrow("no run wrote a record");
  });

  it("reads what a runner's server and probe are called from its spec", () => {
    const root = repository({ [cart]: cartText, ...probe });
    expect(planNativeParity(root, { specs: cart, postgres: "16" })).toEqual([
      {
        kind: "runner",
        name: "cart",
        workspace: "bounded-contexts/checkout",
        file: "features/cart/cart-native-runner-parity.db.test.ts",
        prefix: "CHECKOUT_CART_RUNNER",
        cluster: "checkout_cart_runner_parity",
        comment: "checkout-cart-runner-parity",
        example: "cart_runner_parity",
        crate,
        features: "native-postgres,loopback",
        pictures: false,
        postgres: "16",
      },
    ]);
  });

  it("asks a spec's own support before the support it shares", () => {
    const folder = dirname(cart);
    const root = repository({
      [cart]: `import "x"; import { a } from "./cart-native-runner-parity.test-support"; import { b } from "./list-native-runner-parity.test-support";`,
      [`${folder}/cart-native-runner-parity.test-support.ts`]: cartText,
      [`${folder}/list-native-runner-parity.test-support.ts`]: cartText
        .replaceAll("cart", "list")
        .replace("CART", "LIST"),
      ...probe,
    });
    expect(planNativeParity(root, { specs: cart, postgres: "18" })[0].prefix).toBe("CHECKOUT_CART_RUNNER");
  });

  it("refuses what it cannot run", () => {
    const root = repository({
      [cart]: cartText,
    });
    const plan =
      (specs, postgres = "16") =>
      () =>
        planNativeParity(root, { specs, postgres });
    expect(plan("")).toThrow("between 1 and 30");
    expect(plan("checkout")).toThrow("does not exist at this commit");
    expect(plan("checkout", "17")).toThrow("16, 18 or both");
    expect(plan("bounded-contexts/checkout/../cart-native-runner-parity.db.test.ts")).toThrow("no runner parity spec");
    expect(plan('checkout";echo')).toThrow("no runner parity spec");
    expect(plan("checkout,catalog")).toThrow(/native-checkout-parity.*\n.*native-catalog-parity/u);
    // No example of its name: the probe cannot be told.
    expect(plan(cart)).toThrow("cannot tell its probe, found 0");
  });

  it("says which specs need the picture maker", () => {
    const root = repository({ [cart]: `${cartText} process.env.CHECKOUT_CART_RUNNER_PICTURE_MAKER`, ...probe });
    expect(planNativeParity(root, { specs: cart, postgres: "16" })[0].pictures).toBe(true);
  });
});
