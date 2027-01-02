import net from "node:net";

/** What one session sent before it waited for an answer: the start of each statement, in order. */
export type RoundTrip = readonly string[];

/**
 * A loopback relay to PostgreSQL that notes which statements of a role's sessions go out together. What a client
 * sends without having had an answer since its last message is one round trip.
 */
export async function startRoundTripLog(port: number) {
  const trips = new Map<string, string[][]>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer({ noDelay: true }, (client) => {
    const backend = net.createConnection({ host: "127.0.0.1", port, noDelay: true });
    for (const [socket, other] of [
      [client, backend],
      [backend, client],
    ] as const) {
      sockets.add(socket);
      socket.on("close", () => (sockets.delete(socket), other.destroy()));
      socket.on("error", () => other.destroy());
    }
    let pending = Buffer.alloc(0);
    let role: string | undefined;
    let answered = true;
    client.on("data", (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      // The first message has no type: its length, the protocol and then names and values.
      if (role === undefined) {
        if (pending.length < 4 || pending.length < pending.readInt32BE(0)) return;
        const names = pending.subarray(8, pending.readInt32BE(0)).toString("utf8").split("\0");
        role = names[names.indexOf("user") + 1]!;
        pending = pending.subarray(pending.readInt32BE(0));
        if (!trips.has(role)) trips.set(role, []);
      }
      const own = trips.get(role)!;
      while (pending.length >= 5 && pending.length > pending.readInt32BE(1)) {
        const end = 1 + pending.readInt32BE(1);
        const type = String.fromCharCode(pending[0]!);
        const body = pending.subarray(5, end).toString("utf8").split("\0");
        pending = pending.subarray(end);
        // A statement comes as a text (Q), or as a name and a text (P). Binding a prepared one names it.
        const text =
          type === "Q" ? body[0] : type === "P" ? body[1] : type === "B" && body[1] ? "(prepared)" : undefined;
        if (text === undefined) continue;
        if (answered) own.push([]);
        answered = false;
        own.at(-1)!.push((type === "P" && body[0] ? "prepare: " : "") + text.replace(/\s+/gu, " ").trim());
      }
    });
    backend.on("data", () => (answered = true));
    client.pipe(backend);
    backend.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    /** The round trips of the role's sessions since this was last asked. */
    take(role: string): RoundTrip[] {
      const taken = trips.get(role) ?? [];
      trips.set(role, []);
      return taken;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
