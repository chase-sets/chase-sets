import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  buildConnectorArtifact,
  queueOneOfEverything,
  registeredExecutors,
  settledKinds,
  startConnectorLoop,
  type ConnectorLoop,
} from "./connector-loop-support";

const executors = registeredExecutors();
const everyKind = executors.flatMap(({ kinds }) => kinds).sort();
let artifact: string;
let loop: ConnectorLoop | undefined;

beforeAll(async () => {
  artifact = await buildConnectorArtifact();
}, 60_000);
afterEach(async () => {
  await loop?.stop();
  loop = undefined;
});

describe("one built connector artifact", () => {
  it("claims, executes, posts and acknowledges every registered kind of work", async () => {
    loop = await startConnectorLoop(artifact);
    await loop.pair();
    queueOneOfEverything(loop);
    await loop.drain();
    console.log(JSON.stringify({ settled: loop.platform.state.settled.map(({ kinds, outcomes }) => ({ kinds, outcomes })), log: loop.tcgplayer.state.log, errors: loop.errors.map(String), status: await loop.status(), left: loop.platform.queue.map(({ work }) => work.kinds) }, null, 1));
    expect(settledKinds(loop)).toEqual(everyKind);
  }, 60_000);
});
