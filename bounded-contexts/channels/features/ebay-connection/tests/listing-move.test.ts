import { describe, expect, it } from "vitest";
import {
  moveResult,
  nextMoveRequest,
  notMoved,
  recordMoveAnswer,
  settleMove,
  startMove,
  unseenMoves,
  withoutRequest,
  type ListingMove,
  type MoveAnswer,
} from "../domain/listing-move";

const minutes = (count: number) => count * 60_000;
const ids = Array.from({ length: 26 }, (_, n) => String(n + 1));
const titled = (listings: readonly string[]) => listings.map((id) => ({ title: "Card " + id }));
const started = startMove(ids.map((id) => ({ id, title: "Card " + id })));
const nothing: MoveAnswer = { moved: [], refused: [], unclear: [], limited: false };
const send = (move: ListingMove): ListingMove => ({ ...move, sent: nextMoveRequest(move, minutes(10)) });

describe("a move of listings into eBay's Inventory API", () => {
  it("asks for 26 listings five at a time, each of them once", () => {
    let move = started;
    const requests: string[][] = [];
    for (let next = nextMoveRequest(move, minutes(10)); next.length; next = nextMoveRequest(move, minutes(10))) {
      requests.push(next);
      move = recordMoveAnswer({ ...move, sent: next }, { ...nothing, moved: next });
    }
    expect(requests.map((listings) => listings.length)).toEqual([5, 5, 5, 5, 5, 1]);
    expect(requests.flat()).toEqual(ids);
    expect(moveResult(move)).toEqual({ moved: 26, refused: [], left: [], unclear: [] });
  });

  it("goes on after a request nobody heard the answer to, without asking for its listings again", () => {
    const interrupted = withoutRequest(send(started));
    expect(interrupted).toMatchObject({ sent: [], unclear: ids.slice(0, 5), unclearRequests: 1 });
    expect(nextMoveRequest(interrupted, minutes(10))).toEqual(ids.slice(5, 10));
    expect(withoutRequest(interrupted)).toBe(interrupted);
    // The second one ends it.
    const again = withoutRequest(send(interrupted));
    expect(nextMoveRequest(again, minutes(10))).toEqual([]);
    expect(moveResult(again)).toEqual({
      moved: 0,
      refused: [],
      left: titled(ids.slice(10)),
      unclear: titled(ids.slice(0, 10)),
    });
  });

  it("stops at eBay's request limit, and in time to read eBay again", () => {
    const limited = recordMoveAnswer(send(started), { ...nothing, limited: true });
    expect(nextMoveRequest(limited, minutes(10))).toEqual([]);
    expect(moveResult(limited)).toEqual({ moved: 0, refused: [], left: titled(ids), unclear: [] });
    expect(nextMoveRequest(started, minutes(3) - 1)).toEqual([]);
    expect(nextMoveRequest(started, minutes(3))).toHaveLength(5);
  });

  it("settles what was unclear by where eBay has each listing", () => {
    const move = recordMoveAnswer(send(started), {
      ...nothing,
      moved: ["1"],
      refused: [{ listingId: "2", errorId: 25002 }],
      unclear: ["3", "4", "5"],
    });
    const [inside, outside] = [new Set(["1", "3"]), new Set(["3", "4", "6"])];
    expect(unseenMoves(move, inside, outside)).toEqual(["5"]);
    expect(unseenMoves(move, new Set(["3", "5"]), outside)).toEqual(["1"]);
    const settled = settleMove(move, inside, outside);
    expect(settled).toMatchObject({ moved: ["1", "3"], unmoved: ["4"], unclear: ["5"] });
    expect(moveResult(settled)).toEqual({
      moved: 2,
      refused: [{ title: "Card 2", errorId: 25002 }],
      left: titled(["4", ...ids.slice(5)]),
      unclear: titled(["5"]),
    });
    // eBay may still finish what it was asked and did not answer for.
    expect(notMoved(settled)).toEqual(["2", ...ids.slice(5)]);
  });

  it("counts a request still open when the move ends as unclear", () => {
    expect(moveResult(send(started))).toMatchObject({
      moved: 0,
      left: titled(ids.slice(5)),
      unclear: titled(ids.slice(0, 5)),
    });
  });
});
