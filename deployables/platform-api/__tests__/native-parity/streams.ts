import { request as httpRequest } from "node:http";
import type { Bench } from "./bench";
import { readable, send, type Answer, type Ask } from "./compare";
import { sides, type Side } from "./databases";
import { publicHost } from "./hosts";

/** A stream that is read while it goes on. */
export type Watched = Readonly<{
  status: number;
  headers: Answer["headers"];
  /** What it has told so far. */
  text: () => string;
  /** Once it is over: whether it ended as a whole answer does, or was cut off. */
  over: Promise<"ended" | "cut">;
  /** Goes away, as a page does that is closed. */
  leave: () => void;
}>;

/** Opens a stream, once its head is there. */
export function watch(port: number, ask: Ask): Promise<Watched> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      { host: "127.0.0.1", port, agent: false, path: ask.path, headers: { host: publicHost, ...ask.headers } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        const over = new Promise<"ended" | "cut">((end) => {
          response.on("end", () => end("ended"));
          response.on("error", () => end("cut"));
          response.on("close", () => end("cut"));
        });
        resolve({
          status: response.statusCode ?? 0,
          headers: Object.fromEntries(Object.entries(response.headers).map(([name, value]) => [name, String(value)])),
          text: () => Buffer.concat(chunks).toString("utf8"),
          over,
          leave: () => request.destroy(),
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** Waits until it holds, and says whether it ever did. */
export async function until(holds: () => boolean | Promise<boolean>, within = 10_000) {
  const deadline = Date.now() + within;
  while (!(await holds())) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return true;
}

/** Its events, with the keys of what each holds in one order. */
export const events = ({ text }: Pick<Answer, "text">) =>
  text
    .split("\n")
    .map((line) => (line.startsWith("data: ") ? `data: ${readable(line.slice(6))}` : line))
    .join("\n");

/** How many places are taken in the platform's own database, which both sides share. */
export const taken = async ({ databases }: Bench, key?: string) => {
  const counted = await databases.control().query<{ count: number }>(
    `SELECT count(*)::int AS count FROM platform_realtime_stream_leases
        WHERE expires_at > now() AND ($1::text IS NULL OR connection_key = $1)`,
    [key ?? null],
  );
  return counted.rows[0]!.count;
};

/** Opens the same stream on both sides. */
export async function watchBoth(bench: Bench, ask: Ask): Promise<Readonly<Record<Side, Watched>>> {
  const ports = bench.ports();
  const [typescript, native] = await Promise.all(sides.map((side) => watch(ports[side].front, ask)));
  return { typescript: typescript!, native: native! };
}

/** One request to one native host. */
export const askOf = (host: Readonly<{ port: number }>, ask: Ask) => send(host.port, ask);
