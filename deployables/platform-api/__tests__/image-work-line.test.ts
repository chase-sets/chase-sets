import { describe, expect, it, vi } from "vitest";
import { createImageWorkLine } from "../src/image-work-line";

function held() {
  let finish = () => {};
  const work = vi.fn(() => new Promise<string>((resolve) => (finish = () => resolve("done"))));
  return { work, finish: () => finish() };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe("image work line", () => {
  it("runs one piece of work at a time, in the order asked", async () => {
    const imageWork = createImageWorkLine();
    const works = [held(), held(), held()];
    const all = works.map(({ work }) => imageWork(work));
    const started = () => works.map(({ work }) => work.mock.calls.length);

    await turn();
    expect(started()).toEqual([1, 0, 0]);
    works[0]!.finish();
    await turn();
    expect(started()).toEqual([1, 1, 0]);
    works[1]!.finish();
    await turn();
    expect(started()).toEqual([1, 1, 1]);
    works[2]!.finish();
    await expect(Promise.all(all)).resolves.toEqual(["done", "done", "done"]);
  });

  it("goes on with the next when one fails", async () => {
    const imageWork = createImageWorkLine();
    const failure = new Error("Synthetic image failure");
    const rejected = imageWork(() => Promise.reject(failure));
    const thrown = imageWork(() => {
      throw failure;
    });
    const next = imageWork(async () => "done");
    await expect(rejected).rejects.toBe(failure);
    await expect(thrown).rejects.toBe(failure);
    await expect(next).resolves.toBe("done");
  });
});
