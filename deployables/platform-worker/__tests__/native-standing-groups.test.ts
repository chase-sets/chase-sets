import { describe, expect, it } from "vitest";
import { nativeGroupStatus, standingGroups } from "../src/native-standing-groups";

describe("groups that stand still", () => {
  it("are those only the native host can run and it did not take", () => {
    const handled = { subscriptionRunners: [{}] };
    const taken = { subscriptionRunners: [{ nativeHost: true }] };
    const refused = { subscriptionRunners: [{ nativeHost: true }, { nativeHost: true }] };
    expect(standingGroups([handled, taken, refused], [{ group: taken }])).toEqual([refused]);
    expect(standingGroups([handled, taken], [{ group: taken }])).toEqual([]);
  });

  it("are told apart from a fallback and from a host that has not completed a pass", () => {
    const group = { dispatched: true, confirmed: false, standing: false };
    expect(nativeGroupStatus(group)).toEqual({ mode: "native", confirmed: false });
    expect(nativeGroupStatus({ ...group, confirmed: true })).toEqual({ mode: "native", confirmed: true });
    expect(nativeGroupStatus({ ...group, dispatched: false })).toEqual({ mode: "off", fallback: true });
    expect(nativeGroupStatus({ ...group, dispatched: false, standing: true })).toEqual({ mode: "off", standing: true });
  });
});
