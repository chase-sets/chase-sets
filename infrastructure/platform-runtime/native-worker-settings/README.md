# Settings of the native worker

`Settings::read` reads the platform worker's environment variables by the rules of
`deployables/platform-worker/src/config.ts`: the same names, defaults and refusals. A worker without Node uses it, so
the one worker Deployment can start either program with the same variables.

It has no dependency, opens no connection and logs nothing. A refusal names the variable and never repeats its value.
What holds a secret has no `Debug`.

## Kept in step

`tests/cases.json` holds 172 environments with what the TypeScript worker makes of each: its settings, or the words of its
refusal. Among them are the rendered variables of production, staging and preview as they were when the file was written,
with made-up secrets and one group and one job in place of the long lists. A deployed value may change without the file.

- `scripts/native-worker-settings.test.mjs` runs the TypeScript reader and fails when the file is out of date.
- The crate's tests hold `Settings::read` to the file, value by value and word by word.
- Both record which variables are asked for. A variable that only one side reads fails one of the two, unless
  `nodeOnly` in `scripts/__tests__/native-worker-settings.mjs` names it with the reason. So does a variable that
  a deployed worker is given now and nobody knows, and a deployment that the TypeScript worker refuses.

After a change to `config.ts`, or when a deployed worker is given a new variable:

```sh
node --import tsx ./scripts/__tests__/native-worker-settings.mjs --write
cargo test --locked --manifest-path infrastructure/platform-runtime/native-worker-settings/Cargo.toml
```

## What the host is given

`deployables/platform-worker/native/src/projections/worker.rs` makes the variables of the native host from these settings,
as `native-host-parts.ts` and `discovery-category-host.ts` do for the TypeScript worker. `worker_cases.json` in the
crate's `tests` holds what that worker gives its host, or keeps from it and why, with everything switched on and in 47
changed environments. `scripts/__tests__/native-worker-host.mjs` writes it, and its test fails when it is out of date.

Where the TypeScript worker keeps a part and runs it itself, this one has nobody to leave it to: it does not start, and
names each part with the reason. A list with a group or job that it does not know is refused in the same way.

## Differences

- TypeScript says which entry of `WORKER_WAKE_DISABLED_PROJECTIONS` or
  `CUSTOMER_FEEDBACK_ATTENTION_TEAM_RECIPIENT_USER_IDS` it refuses. This one does not, and it names the list instead of a
  group or job that it does not know: a key may have been put into the wrong variable.
- `PORT` has to be the number of a port. TypeScript takes any text and fails when it listens.
- Lists without an order of their own are sorted by bytes, not by the rules of a language.
- `WORKER_NATIVE_TURNS` counts by itself. In TypeScript it has no effect unless the host has the schedule, which a
  worker without Node always has.
- What needs a registry or a parser of its own is handed on as it was given: whether a group or job exists, the keyring
  of sales channels, and what allows evidence files to be deleted. Who uses it refuses it, and the worker's host refuses
  a keyring that it cannot read even when none of its jobs needs one.
- Only the Node process needs the sizes of its pools (`DATABASE_POOL_*`), the number of its loops, what its lanes claim
  at once (but for the two limits of the promotion lanes, which are read), the time limit of a query's embedding, and how
  it starts the native host. They are not read, so a wrong value there stops only the Node worker.
- `WORKER_NATIVE_WAKE` is not read. Without Node every group is on the host's schedule, so its relay has only the
  schedule to tell.
- `WORKER_NATIVE_TELEMETRY` only says whether the host that Node starts sends its own log lines. A worker without Node is
  that host, so whoever builds it has to decide whether the setting still has a meaning.
