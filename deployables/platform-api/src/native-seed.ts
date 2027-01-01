import type { PlatformApiBaseConfig } from "./config";
import { environment, inTheImage, messageOf, run } from "./native-schema-look";

/** The deployment script finds the lines by this, as deployables/platform-api/native/src/seed.rs writes them. */
const MARK = "[native-seed]";
const LONGEST_MS = 60_000;

/** So that the deployment script can tell a seed that is switched off from a log that was cut. */
export function skipNativeSeed(): void {
  console.log(`${MARK} off.`);
}

/**
 * Lets the native host make sure of the first data after this bootstrap has, under the same lock. It finds nothing
 * missing unless the two disagree, and says so. Whatever becomes of it, this bootstrap goes on.
 */
export async function seedNatively(
  databases: Pick<PlatformApiBaseConfig, "contextDatabaseUrls" | "controlDatabaseUrl">,
  { program, longestMs = LONGEST_MS }: Readonly<{ program: string; longestMs?: number }> = inTheImage,
): Promise<void> {
  try {
    await run(program, ["seed"], environment(databases), longestMs);
  } catch (error) {
    console.error(`${MARK} problem: ${messageOf(error)}.`);
  }
}
