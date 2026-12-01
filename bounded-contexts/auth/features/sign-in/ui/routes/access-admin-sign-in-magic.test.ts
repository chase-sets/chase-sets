import { expect, it } from "vitest";
import * as adapter from "../../../../routes/access-admin/sign-in-magic";
import * as route from "./access-admin-sign-in-magic";

it("re-exports the access-admin magic-link sign-in route unchanged", () => {
  expect(adapter.default).toBe(route.default);
  expect(adapter.loader).toBe(route.loader);
  expect(adapter.meta).toBe(route.meta);
});
