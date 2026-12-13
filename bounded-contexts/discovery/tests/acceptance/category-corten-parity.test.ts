import { resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { assertCategoryCortenParityDatabase, categoryCortenParityTarget } from "./category-corten-parity.test-support";

const owner = "discovery_category_corten_parity";
const marker = "a".repeat(64);
const secret = "b".repeat(64);
const fixture = `postgresql://${owner}:${secret}@127.0.0.1:55439/${owner}`;
const binary = resolve("category_list_corten_parity");

it("requires every opt-in and binds the dedicated loopback URL before opening a pool", () => {
  expect(categoryCortenParityTarget()).toBeUndefined();
  expect(categoryCortenParityTarget(fixture, marker, binary)).toEqual({ url: fixture, marker, binary });
  expect(() => categoryCortenParityTarget(fixture)).toThrow();
  expect(() => categoryCortenParityTarget(fixture, "wrong-marker", binary)).toThrow();
  expect(() => categoryCortenParityTarget(fixture, marker, "relative-binary")).toThrow();

  for (const wrong of [
    fixture.replace("127.0.0.1", "localhost"),
    fixture.replace("127.0.0.1", "203.0.113.2"),
    fixture.replace(":55439", ""),
    fixture.replace(":55439", ":5432"),
    fixture.replace(`/${owner}`, "/other_database"),
    fixture.replace(`${owner}:`, "another_owner:"),
    `${fixture}?application_name=unknown`,
  ]) {
    expect(() => categoryCortenParityTarget(wrong, marker, binary)).toThrow();
  }
});

it("rejects a foreign marker before checking for an empty fixture", async () => {
  const query = vi.fn().mockResolvedValueOnce({ rows: [{ identity: false }] });
  await expect(assertCategoryCortenParityDatabase({ query }, marker)).rejects.toThrow("unbound");
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0]?.[1]).toEqual([owner, `discovery-category-corten-parity:${marker}`]);
});

it("requires a locked, unused fixture even after identity matches", async () => {
  for (const failed of ["locked", "namespaces", "relations", "extensions"]) {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ identity: true }] })
      .mockResolvedValueOnce({
        rows: [{ locked: true, namespaces: true, relations: true, extensions: true, [failed]: false }],
      });
    await expect(assertCategoryCortenParityDatabase({ query }, marker)).rejects.toThrow("claimed or nonempty");
    expect(query).toHaveBeenCalledTimes(2);
  }
  const query = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ identity: true }] })
    .mockResolvedValueOnce({ rows: [{ locked: true, namespaces: true, relations: true, extensions: true }] });
  await expect(assertCategoryCortenParityDatabase({ query }, marker)).resolves.toBeUndefined();
});
