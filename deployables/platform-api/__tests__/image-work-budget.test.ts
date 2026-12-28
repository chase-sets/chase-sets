import { describe, expect, it, vi } from "vitest";
import { createImageWorkBudget } from "../src/image-work-budget";

function held() {
  let finish = () => {};
  const work = vi.fn(() => new Promise<string>((resolve) => (finish = () => resolve("done"))));
  return { work, finish: () => finish() };
}

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe("image work budget", () => {
  it("runs two evidence redraws at once, and a listing photo only alone", async () => {
    const { listingPhoto, evidenceRedraw } = createImageWorkBudget();
    const [first, second, photo, third] = [held(), held(), held(), held()];

    const all = [
      evidenceRedraw(first.work),
      evidenceRedraw(second.work),
      listingPhoto(photo.work),
      evidenceRedraw(third.work),
    ];
    await turn();
    expect([first, second, photo, third].map(({ work }) => work.mock.calls.length)).toEqual([1, 1, 0, 0]);

    first.finish();
    await turn();
    // The photo is next in line, so the later redraw does not pass it into the free half.
    expect([photo, third].map(({ work }) => work.mock.calls.length)).toEqual([0, 0]);

    second.finish();
    await turn();
    expect([photo, third].map(({ work }) => work.mock.calls.length)).toEqual([1, 0]);

    photo.finish();
    await turn();
    expect(third.work).toHaveBeenCalledOnce();
    third.finish();
    await expect(Promise.all(all)).resolves.toEqual(["done", "done", "done", "done"]);
  });

  it("gives the room back when the work fails", async () => {
    const { listingPhoto, evidenceRedraw } = createImageWorkBudget();
    const failure = new Error("Synthetic image failure");
    await expect(listingPhoto(() => Promise.reject(failure))).rejects.toBe(failure);
    await expect(
      evidenceRedraw(() => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(listingPhoto(async () => "done")).resolves.toBe("done");
  });
});
