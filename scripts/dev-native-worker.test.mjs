import path from "node:path";
import { describe, expect, it } from "vitest";
import { putNativeApiInFront, readPlatformApiSettings } from "./dev-native-api.mjs";
import {
  isNativeWorkerAlone,
  pictureFiles,
  putNativeWorkerInPlace,
  readPlatformWorkerSettings,
  requirePictureFiles,
} from "./dev-native-worker.mjs";
import {
  browserE2ePlatformWorkerEnv,
  buildPlatformChildEnvironment,
  createPlatformApiDevProcessDefinition,
} from "./dev-system-config.mjs";
import { resolveWorktreeSandbox } from "./lib/sandbox.mjs";

const sandbox = resolveWorktreeSandbox({ rootDir: process.cwd(), env: {} });
const ca = path.resolve("artifacts", "dev-postgres", "test", "ca.crt");
const binary = path.resolve("discovery-projections");
const api = createPlatformApiDevProcessDefinition(sandbox, { DATABASE_URL: "" });
const worker = {
  name: "platform-worker",
  workspace: "@chase-sets/app-platform-worker",
  env: {
    PORT: String(sandbox.ports.platformWorker),
    NOTIFICATION_EMAIL_PROVIDER: "noop",
    ...browserE2ePlatformWorkerEnv,
  },
  port: sandbox.ports.platformWorker,
};
const place = (definitions, settings = readPlatformWorkerSettings()) =>
  putNativeWorkerInPlace(definitions, { binary, ca, sandbox, settings });

describe("the worker without Node in the development stack", () => {
  it("is there only when it is asked for", () => {
    expect(isNativeWorkerAlone({})).toBe(false);
    expect(isNativeWorkerAlone({ CHASE_SETS_DEV_NATIVE_WORKER: " " })).toBe(false);
    expect(isNativeWorkerAlone({ CHASE_SETS_DEV_NATIVE_WORKER: "alone" })).toBe(true);
    expect(() => isNativeWorkerAlone({ CHASE_SETS_DEV_NATIVE_WORKER: "native" })).toThrow('is "alone" or unset');
  });

  it("says before anything starts which of the image's files are missing", () => {
    expect(() => requirePictureFiles(() => true)).not.toThrow();
    expect(() => requirePictureFiles((file) => file !== pictureFiles[1])).toThrow(`Missing here: ${pictureFiles[1]}.`);
  });

  it("takes the worker's place with every group and job, and leaves the others as they are", () => {
    const [standIns, given, native] = place([api, worker]);
    expect(standIns.name).toBe("provider-stand-ins");
    expect(Object.values(sandbox.ports)).not.toContain(standIns.port);
    expect(given).toBe(api);
    expect(native).toMatchObject({ name: worker.name, command: binary, args: ["--worker"], port: worker.port });
    expect(native).not.toHaveProperty("workspace");
    const told = buildPlatformChildEnvironment({}, native.env);
    // What the stack and the browser suites set for the worker holds, and so does the rest of its settings file.
    expect(told).toMatchObject({ ...worker.env, DEPLOYMENT_ENVIRONMENT: "local", WORKER_NATIVE_WAKE: "native" });
    expect(told.WORKER_NATIVE_PROJECTION_GROUPS.split(",").length).toBeGreaterThan(200);
    expect(told.WORKER_NATIVE_JOBS.split(",")).toContain("job:catalog.source-observation-bulk-jobs.lane-1");
    for (const context of Object.keys(sandbox.contextDatabaseUrls)) {
      const name = `DATABASE_URL_${context.toUpperCase().replaceAll("-", "_")}`;
      for (const url of [told[name], told[`BOOTSTRAP_${name}`]])
        expect(new URL(url).searchParams.get("sslrootcert"), name).toBe(ca);
    }
  });

  it("asks the stand-ins for Stripe, EasyPost and the card pictures' bucket, and never Scrydex, whatever keys are set", () => {
    const settings = {
      ...readPlatformWorkerSettings(),
      STRIPE_SECRET_KEY: "own",
      EASYPOST_API_KEY: "own",
      SCRYDEX_API_KEY: "own",
    };
    const [standIns, native] = place([worker], settings);
    const address = `http://127.0.0.1:${standIns.port}`;
    expect(native.env).toMatchObject({
      STRIPE_API_BASE_URL: address,
      EASYPOST_API_BASE_URL: `${address}/easypost/v2`,
      CATALOG_ASSET_S3_ENDPOINT: address,
    });
    expect(Object.values(native.env)).not.toContain("own");
  });

  it("shares the stand-ins of the API's native host, and then nothing of the product runs on Node", () => {
    const host = { binary: path.resolve("chase-sets-platform-api"), contexts: [], isWhole: true, isAlone: true };
    const front = putNativeApiInFront([api, worker], { host, ca, sandbox, settings: readPlatformApiSettings() });
    const all = place(front);
    expect(all.map(({ name }) => name)).toEqual(["provider-stand-ins", "platform-api-native", "platform-worker"]);
    expect(all.slice(1).map(({ command }) => command)).toEqual([host.binary, binary]);
  });
});
