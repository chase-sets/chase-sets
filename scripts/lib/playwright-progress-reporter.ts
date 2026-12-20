import { appendFileSync } from "node:fs";
import { relative } from "node:path";
import type { FullConfig, Reporter, TestCase, TestResult } from "@playwright/test/reporter";

/**
 * Appends one JSON line as each test attempt begins and ends, to PLAYWRIGHT_PROGRESS_FILE, so a run that is
 * stopped before Playwright writes its report still shows which tests finished and which was running.
 * Lines carry the spec file, line, attempt, status and duration only: never titles, error text, output or
 * attachments. Writes are synchronous so a killed run keeps every line written before the kill.
 */
export default class ProgressReporter implements Reporter {
  private readonly file = process.env.PLAYWRIGHT_PROGRESS_FILE;
  private rootDir = process.cwd();

  onBegin(config: FullConfig) {
    this.rootDir = config.rootDir;
  }

  onTestBegin(test: TestCase, result: TestResult) {
    this.write({ event: "begin", ...this.identity(test), retry: result.retry });
  }

  onTestEnd(test: TestCase, result: TestResult) {
    this.write({
      event: "end",
      ...this.identity(test),
      retry: result.retry,
      status: result.status,
      durationMs: result.duration,
    });
  }

  printsToStdio() {
    return false;
  }

  private identity(test: TestCase) {
    return {
      // Playwright's opaque test id tells apart tests generated at one source line; it is never printed.
      id: test.id,
      file: relative(this.rootDir, test.location.file).replaceAll("\\", "/"),
      line: test.location.line,
    };
  }

  private write(entry: Record<string, unknown>) {
    if (!this.file) return;
    try {
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`);
    } catch {
      // Progress is diagnostic only; a write failure never changes the run's outcome.
    }
  }
}
