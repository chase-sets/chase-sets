import { readFileSync } from "node:fs";

const cases = new URL("../../deployables/platform-worker/native/tests/worker_cases.json", import.meta.url);

/**
 * What the worker without Node (`discovery-projections --worker`) needs besides the worker's own settings. It runs every
 * projection group and job itself, so it lists them all, from the settings its own tests start it with.
 */
export function withoutNodeEnv() {
  const { env } = JSON.parse(readFileSync(cases, "utf8")).everything;
  return {
    WORKER_DISCOVERY_PICKER_HOST: "native",
    WORKER_NATIVE_SCHEDULER: "native",
    WORKER_NATIVE_IDLE_CHECK: "native",
    WORKER_NATIVE_WAKE: "native",
    WORKER_NATIVE_PROJECTION_GROUPS: env.WORKER_NATIVE_PROJECTION_GROUPS,
    WORKER_NATIVE_JOBS: env.WORKER_NATIVE_JOBS,
  };
}
