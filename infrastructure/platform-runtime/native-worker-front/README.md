# Worker front

What the platform worker shows of itself when it runs without Node: its probes, its status, its heartbeat, and the order in which it stops. It is a library. `chase-sets-discovery-projections --worker` uses it (`deployables/platform-worker/native/src/projections/program.rs`), which no environment runs yet. It changes nothing for the TypeScript worker, whose routes are in `deployables/platform-worker/src/main.ts`.

The host gives it two things: a `Worker`, which says what the host knows of its own work without waiting for anything, and a `Board`, which reads and writes the databases (`postgres.rs`).

## Routes

1. `GET /health/live` answers as long as the process serves, also while it stops.
2. `GET /health/ready` is 503 while the worker stops, before its schedule has started, and until it has reached each of its databases once. Then it asks the control database. A database that is lost later does not make it unready.
3. `GET /internal/workers/status` tells what the host says of itself, and what the databases hold of all workers: heartbeats, runners, leases, wakes, and the parts of long jobs.
4. `GET /internal/workers/hot-lag-evidence` attributes lag from the same data and the projection status that the workers published.

Anything else is 404. A read that fails is 500 without a reason, because a reason can name a database.

At most 64 connections are served at once. A client has 10 s to send its headers. Each read of a database has 5 s, with its wait for the connection.

## Stopping

`Server::run` goes on answering while the host ends its work, so that the kubelet does not kill what is under way. Then it takes no more connections, closes idle ones, and gives open requests the time the host allows. The heartbeat ends with the signal to stop: one that is under way is finished, and none follows.

## Heartbeat

The first one is written before any work begins (`heartbeat::beat`), then one at each third of a lease, and no more often than every 5 s (`heartbeat::keep`). A failed one is told to the host, and the next is due as usual. Its metadata names the event types that this worker can read. A new type of event is written only once every live worker names it.

## Connections

Two to the control database and one to each context with long jobs, each opened when it is first needed. They are apart from those that renew leases, so a long read never delays a renewal. Readiness and the heartbeat have one of the two to themselves: the kubelet waits one second for an answer by default, and a status can take longer to read. The control role needs `SELECT` on the tables of the status and `SELECT`, `INSERT` and `UPDATE` on `platform_worker_heartbeats`. A context's role needs `SELECT` on its tables of parts.

## Differences To The TypeScript Worker

1. `durableWorkflows` has the six kinds of long job that work in parts. It does not have `catalog.display-identity-recompute` yet, whose health the TypeScript worker keeps partly in memory.
2. `oldestHotQueuedAgeMs` in the evidence is the age of the oldest wake that waits in the hot lane.
3. The native worker takes no wakes and has no groups of runners. So its heartbeat names none (`runnerGroups`, `runnerCount`, `runnerCapacity`), and the page of wakes does not count it among the workers that take them. Its status has `runtime: "native"` and no `loop`, `loops`, `capacity`, `databasePoolPressure`, `projectionWakeControls` or `projectionWakeRelay`. What it says of the native host's groups has the same names there as here, `confirmed` included, by which a release waits for a group.

## Evidence

The unit tests hold the routes, the end, and the heartbeat against a worker made up for them, and compare the statements with the text of the TypeScript ones.

The opt-in `infrastructure/platform-runtime/worker-front-native-parity.db.test.ts` serves the front from the example `front_parity` over a database that it fills, and compares its answers and its heartbeat row with what the TypeScript code reads and writes there. Set:

1. `WORKER_FRONT_URL`: a fresh, disposable PostgreSQL 16 or 18 cluster on 127.0.0.1 and not on port 5432, whose superuser and database are both named `worker_front_parity`, with a password of 64 hexadecimal digits.
2. `WORKER_FRONT_MARKER`: 64 hexadecimal digits, which the database's comment repeats as `worker-front-parity:<marker>`.
3. `WORKER_FRONT_BINARY`: the absolute path of the example's binary.
4. `WORKER_FRONT_PG_MAJOR`: `18` (default) or `16`.