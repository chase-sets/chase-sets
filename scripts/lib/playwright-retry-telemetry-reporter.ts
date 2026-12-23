import type { Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const retryAnnotationType = "passed-on-retry";
const MAX_TESTS = 10_000;

function safeText(value: unknown, max = 300) {
  return String(value ?? "")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);
}

export default class RetryTelemetryReporter implements Reporter {
  private readonly passedOnRetry: string[] = [];
  private readonly tests = new Map<
    string,
    {
      file: string;
      titlePath: string[];
      results: Array<{ status: string; retry: number; annotationTypes: string[] }>;
    }
  >();
  private truncated = false;

  onTestEnd(test: TestCase, result: TestResult) {
    const titlePath = test.titlePath().map((title) => safeText(title));
    const file = safeText(test.location.file, 500);
    const key = `${file}\0${titlePath.join("\0")}`;
    if (!this.tests.has(key) && this.tests.size >= MAX_TESTS) {
      this.truncated = true;
      return;
    }
    const record = this.tests.get(key) ?? { file, titlePath, results: [] };
    record.results.push({
      status: safeText(result.status, 40),
      retry: result.retry,
      annotationTypes: result.annotations.map((annotation) => safeText(annotation.type, 100)),
    });
    this.tests.set(key, record);
    if (result.status !== "passed" || result.retry === 0) {
      return;
    }

    const testName = test
      .titlePath()
      .map((title) => safeText(title))
      .join(" ");
    result.annotations.push({
      type: retryAnnotationType,
      description: `Passed on retry ${result.retry}; investigate the first-attempt failure.`,
    });
    this.passedOnRetry.push(testName);
  }

  async onEnd() {
    const output = resolve(dirname(fileURLToPath(import.meta.url)), "../../artifacts/playwright-flake/report.json");
    await mkdir(dirname(output), { recursive: true });
    await writeFile(
      output,
      `${JSON.stringify({ schemaVersion: "playwright-flake/v1", truncated: this.truncated, tests: [...this.tests.values()] }, null, 2)}\n`,
    );
    if (this.passedOnRetry.length === 0) {
      return;
    }

    const summary = `Playwright tests passed only on retry:\n${this.passedOnRetry
      .map((testName) => `- ${testName}`)
      .join("\n")}`;
    console.warn(summary);

    if (process.env.PLAYWRIGHT_FAIL_ON_RETRY === "true") {
      throw new Error(`${summary}\nPLAYWRIGHT_FAIL_ON_RETRY=true; treating retry recovery as a failure.`);
    }
  }
}
