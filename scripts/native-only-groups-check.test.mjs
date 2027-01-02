import { describe, expect, it } from "vitest";
import { standaloneGroups } from "../deployables/platform-worker/src/native-shared-groups.ts";
import {
  assessNativeOnlyGroups,
  checkNativeOnlyGroups,
  mayReadStatus,
  nativeOnlyGroups,
  newWorkerPods,
} from "./native-only-groups-check.mjs";

const digest = `sha256:${"a".repeat(64)}`;
const pod = (name, image = digest, more = {}) => ({
  metadata: { name, ...more },
  spec: { containers: [{ image: `registry.example/platform@${image}` }] },
  status: { conditions: [{ type: "Ready", status: "True" }] },
});
const served = { mode: "native", confirmed: true };
const silent = { mode: "native", confirmed: false };
const status = (category, cases) => ({ discoveryCategoryHost: category, nativeProjectionGroups: { cases } });
const groups = ["category", "cases"];

describe("the release's check of groups only the native host runs", () => {
  it("names Discovery's two groups and every registered group without TypeScript handlers", () => {
    expect(nativeOnlyGroups).toEqual(["category", "search", ...standaloneGroups()]);
  });

  it("takes a group as served once the host of a new pod has", () => {
    expect(assessNativeOnlyGroups([status(served, served)], groups)).toEqual({ waiting: [], standing: [] });
    expect(assessNativeOnlyGroups([status(served, silent), status(silent, served)], groups).waiting).toEqual([]);
    expect(assessNativeOnlyGroups([status(served, silent)], groups)).toEqual({ waiting: ["cases"], standing: [] });
    expect(assessNativeOnlyGroups([status(served, { mode: "off", standing: true })], groups).standing).toEqual([
      "cases",
    ]);
    // A worker that is not told of the group does not run it either.
    expect(assessNativeOnlyGroups([status(served, undefined)], groups).standing).toEqual(["cases"]);
    expect(assessNativeOnlyGroups([], groups)).toEqual({ waiting: groups, standing: [] });
  });

  it("reads Discovery's two groups where the status has them", () => {
    const both = { discoveryCategoryHost: served, discoverySearchHost: served };
    expect(assessNativeOnlyGroups([both], ["category", "search"]).waiting).toEqual([]);
    expect(assessNativeOnlyGroups([{ ...both, discoverySearchHost: silent }], ["category", "search"]).waiting).toEqual([
      "search",
    ]);
  });

  it("asks only the release's own ready pods", () => {
    const unready = { ...pod("unready"), status: { conditions: [{ type: "Ready", status: "False" }] } };
    const old = pod("old", `sha256:${"b".repeat(64)}`);
    const ending = pod("ending", digest, { deletionTimestamp: "2027-01-01T00:00:00Z" });
    expect(newWorkerPods([old, unready, ending, pod("new")], digest)).toEqual(["new"]);
  });

  it("leaves out the check only where the cluster itself says that this login may not read the status", () => {
    const asked = [];
    expect(mayReadStatus((args) => (asked.push(args.join(" ")), "yes\n"), "shop")).toBe(true);
    expect(asked).toEqual(["auth can-i get pods --subresource=proxy --namespace shop"]);
    const failing = (stdout) => () => {
      throw Object.assign(new Error("kubectl"), { status: 1, stdout });
    };
    expect(mayReadStatus(failing("no\n"), "shop")).toBe(false);
    expect(mayReadStatus(failing("no - no RBAC policy matched\n"), "shop")).toBe(false);
    for (const stdout of ["", null, undefined]) expect(mayReadStatus(failing(stdout), "shop")).toBe(true);
  });

  const run = (answers) => {
    let at = 0;
    let asked = 0;
    return checkNativeOnlyGroups({
      readPods: () => [pod("new")],
      readStatus: () => {
        const answer = answers[Math.min(asked++, answers.length - 1)];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      digest,
      budgetMs: 60_000,
      delayMs: 10_000,
      now: () => at,
      sleep: async (ms) => void (at += ms),
      groups,
    });
  };

  it("waits for a host that is starting and for a status it could not read", async () => {
    const unread = Object.assign(new Error("secret body"), { status: 1 });
    await expect(run([unread, status(silent, silent), status(served, served)])).resolves.toEqual(["new"]);
  });

  it("fails with the group's name when the host refused it, or stays silent", async () => {
    await expect(run([status(served, { mode: "off", standing: true })])).rejects.toThrow(
      "The native host refused cases at start.",
    );
    await expect(run([status(served, silent)])).rejects.toThrow(
      "Within 60 s the new worker reported: no pass of cases yet.",
    );
    const unread = Object.assign(new Error("secret body"), { status: 1 });
    await expect(run([unread])).rejects.toThrow(/^(?!.*secret).*kubectl exited 1/u);
  });

  it("fails a release that names a group no new pod owns, also while a pod of the release before still does", async () => {
    const statuses = { old: status(served, served), new: status(served, undefined) };
    const asked = [];
    await expect(
      checkNativeOnlyGroups({
        readPods: () => [pod("old", `sha256:${"b".repeat(64)}`), pod("new")],
        readStatus: (name) => (asked.push(name), statuses[name]),
        digest,
        budgetMs: 60_000,
        delayMs: 10_000,
        now: () => 0,
        sleep: async () => undefined,
        groups,
      }),
    ).rejects.toThrow("cases");
    expect(asked).toEqual(["new"]);
  });
});
