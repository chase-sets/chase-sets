import { describe, expect, it } from "vitest";
import { ensureAnonymousSavedListOwnerId, readAnonymousSavedListOwnerId } from "./anonymous-cookie";

function request(cookie: string) {
  return new Request("https://marketplace.example.test/search", { headers: { cookie } });
}

describe("anonymous Saved List cookie", () => {
  it("reads the owner beside a cookie whose value cannot be decoded", () => {
    expect(readAnonymousSavedListOwnerId(request("other=%; chase_sets_anonymous_saved_lists=anon_owner"))).toBe(
      "anon_owner",
    );
  });

  it("starts a new owner when its own value cannot be decoded", () => {
    const unreadable = request("chase_sets_anonymous_saved_lists=%E0%A4%A");
    expect(readAnonymousSavedListOwnerId(unreadable)).toBeNull();
    expect(ensureAnonymousSavedListOwnerId(unreadable)).toMatch(/^anon_/);
  });
});
