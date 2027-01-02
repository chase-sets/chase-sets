import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { getContextDatabaseEnvName, type PlatformApiBaseConfig, type PlatformApiContextName } from "./config";
import { apiContextRegistry } from "./context-registry";
import { exportSchema } from "./schema-export";

/** The deployment script finds the lines by this, as deployables/platform-api/native/src/schema_look.rs writes them. */
const MARK = "[native-schema-look]";
const APPLY_MARK = "[native-schema-apply]";
/** A little longer than the program gives itself. */
const LONGEST_MS = 25_000;
const LONGEST_APPLY_MS = 310_000;

export interface NativeSchemaLook {
  readonly program: string;
  readonly file: string;
  readonly longestMs?: number;
}

/** Where the image has the native API host and the schema that was exported with it. */
export const inTheImage: NativeSchemaLook = {
  program: "/usr/local/bin/chase-sets-platform-api",
  file: "/usr/local/share/chase-sets/schema.json",
};

/**
 * Lets the native schema bootstrap say what it finds in every database, before this one works and after. It writes
 * nothing there. Whatever becomes of it, the bootstrap goes on, and the log names the problem.
 */
export async function lookAtSchemaNatively(
  moment: "before" | "after",
  databases: Pick<PlatformApiBaseConfig, "contextDatabaseUrls" | "controlDatabaseUrl">,
  { program, file, longestMs = LONGEST_MS }: NativeSchemaLook = inTheImage,
): Promise<void> {
  try {
    await assertOfThisRelease(file);
    await run(program, ["schema-look", moment, file], environment(databases), longestMs);
  } catch (error) {
    console.error(`${MARK} ${moment} problem: ${messageOf(error)}.`);
  }
}

/**
 * Lets the native schema bootstrap bring every database to this release's schema. Whatever becomes of it, this
 * bootstrap goes on and does what is missing, after waiting for a statement that the program left behind.
 */
export async function applySchemaNatively(
  databases: Pick<PlatformApiBaseConfig, "contextDatabaseUrls" | "controlDatabaseUrl">,
  { program, file, longestMs = LONGEST_APPLY_MS }: NativeSchemaLook = inTheImage,
): Promise<void> {
  try {
    await assertOfThisRelease(file);
    await run(program, ["schema-apply", file], environment(databases), longestMs);
  } catch (error) {
    console.error(`${APPLY_MARK} problem: ${messageOf(error)}.`);
  }
}

async function assertOfThisRelease(file: string): Promise<void> {
  if ((await readFile(file, "utf8")) !== exportSchema({ contexts: apiContextRegistry }))
    throw new Error("the schema file is not of this release");
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : "unknown");

/** So that the deployment script can tell a look that is switched off from one that failed. */
export function skipNativeSchemaLook(): void {
  console.log(`${MARK} off.`);
}

/** The program reads the plain names, which this bootstrap may have replaced with direct addresses. */
export function environment({
  contextDatabaseUrls,
  controlDatabaseUrl,
}: Pick<PlatformApiBaseConfig, "contextDatabaseUrls" | "controlDatabaseUrl">): NodeJS.ProcessEnv {
  const urls = Object.entries(contextDatabaseUrls).map(([name, url]) => [
    getContextDatabaseEnvName(name as PlatformApiContextName),
    url,
  ]);
  return {
    ...process.env,
    ...Object.fromEntries(urls),
    ...(controlDatabaseUrl ? { PLATFORM_CONTROL_DATABASE_URL: controlDatabaseUrl } : {}),
  };
}

/** Its own lines tell why it ends with 1. */
export function run(program: string, args: readonly string[], env: NodeJS.ProcessEnv, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      env,
      stdio: ["ignore", "inherit", "inherit"],
      timeout,
      killSignal: "SIGKILL",
    });
    child.once("error", ({ code }: NodeJS.ErrnoException) =>
      reject(new Error(`the native program did not start (${code})`)),
    );
    child.once("close", (code, signal) =>
      code === 0 || code === 1
        ? resolve()
        : reject(new Error(`the native program ended with ${signal ?? `code ${code}`}`)),
    );
  });
}
