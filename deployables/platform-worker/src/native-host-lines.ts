type Logger = Readonly<Record<"info" | "warn" | "error", (message: string, fields?: Record<string, unknown>) => void>>;

const LONGEST = 16_384;
const A_MINUTE = 60;
const MESSAGES: Readonly<Record<string, string>> = {
  "native-host.noted": "The native host passed on a line of a runner.",
  "native-host.failed": "The native host could not go on.",
  "native-host.panicked": "The native host panicked.",
};

function readLine(line: string) {
  try {
    const { level, type, text, missed } = JSON.parse(line) as Record<string, unknown>;
    if (level !== "info" && level !== "warn" && level !== "error") return undefined;
    if (typeof type !== "string" || !Object.hasOwn(MESSAGES, type) || typeof text !== "string") return undefined;
    return { level, type, text, missed: Number.isSafeInteger(missed) ? Number(missed) : 0 } as const;
  } catch {
    return undefined;
  }
}

/**
 * Writes what the native host says on its standard error (`native/src/projections/console.rs`) to the worker's log, so
 * many lines a minute. What the host's own code did not write for the log is only counted: it may quote anything.
 */
export function nativeHostLines(logger: Logger, now: () => number = Date.now) {
  let rest = "";
  let skips = false;
  let since = -Infinity;
  let logged = 0;
  let leftOut = 0;
  const tellLeftOut = () => {
    if (leftOut === 0) return;
    logger.warn("Lines of the native host were left out of the log.", { type: "native-host.left_out", lines: leftOut });
    leftOut = 0;
  };
  const take = (line: string) => {
    const said = readLine(line);
    leftOut += said?.missed ?? 0;
    if (now() - since >= 60_000) {
      since = now();
      logged = 0;
      tellLeftOut();
    }
    // Why the host ended is never left out.
    if (logged >= A_MINUTE && (!said || said.type === "native-host.noted")) {
      leftOut += 1;
      return;
    }
    logged += 1;
    if (said) logger[said.level](MESSAGES[said.type]!, { type: said.type, runtime: "native", said: said.text });
    else logger.warn("The native host wrote a line that is not for the log.", { type: "native-host.unread" });
  };
  return {
    read(chunk: string) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        take(skips || line.length > LONGEST ? "" : line);
        skips = false;
      }
      if (rest.length > LONGEST) skips = true;
      if (skips) rest = "";
    },
    end() {
      if (rest || skips) take(skips ? "" : rest);
      rest = "";
      skips = false;
      tellLeftOut();
    },
  };
}
