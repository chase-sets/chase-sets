import { isAbsolute } from "node:path";

/** The user and the database of the disposable cluster. */
export const clusterName = "platform_api_native_parity";

export type ParityConfig = Readonly<{
  url: URL;
  marker: string;
  binary: string;
  major: number;
  /** Both hosts wait for handled events alone, and every projection can be judged by them. */
  handledEvents: boolean;
}>;

/** Undefined when nothing asked for the parity specs. A request that is only half made stops them. */
export function parityConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParityConfig | undefined {
  const url = env.PLATFORM_API_NATIVE_PARITY_URL;
  const marker = env.PLATFORM_API_NATIVE_PARITY_MARKER;
  const binary = env.PLATFORM_API_NATIVE_PARITY_BINARY;
  // Staging runs PostgreSQL 18 and production 16; the harness asserts the one it is given.
  const major = env.PLATFORM_API_NATIVE_PARITY_PG_MAJOR ?? "18";
  const handledEvents = env.PLATFORM_API_NATIVE_PARITY_HANDLED_EVENTS ?? "false";
  if ([url, marker, binary].every((value) => value === undefined)) return undefined;
  const disposable = new RegExp(
    `^postgresql://${clusterName}:[0-9a-f]{64}@127\\.0\\.0\\.1:[1-9]\\d{0,4}/${clusterName}$`,
    "u",
  );
  const parsed = url && disposable.test(url) ? URL.parse(url) : null;
  if (
    !parsed ||
    parsed.port === "5432" ||
    !marker ||
    !/^[0-9a-f]{64}$/u.test(marker) ||
    !binary ||
    !isAbsolute(binary) ||
    /^[/\\]{2}/u.test(binary) ||
    !["16", "18"].includes(major) ||
    !["true", "false"].includes(handledEvents)
  )
    throw new Error("invalid platform API native parity configuration");
  return { url: parsed, marker, binary, major: Number(major), handledEvents: handledEvents === "true" };
}
