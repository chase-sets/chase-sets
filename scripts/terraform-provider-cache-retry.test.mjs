import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(fileURLToPath(import.meta.url), "..", "..");
const registry = resolve(root, "scripts/fixtures/terraform-provider-cache/registry.py");

function runPython(source) {
  const result = spawnSync("python", ["-c", source, registry], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
}

describe("Terraform provider registry throttling", () => {
  it("honors a bounded Retry-After and retries only 429 responses", () => {
    runPython(`
import importlib.util
import sys
from urllib.error import HTTPError

path = sys.argv[1]
spec = importlib.util.spec_from_file_location("registry", path)
registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(registry)

class Response:
    def __enter__(self): return self
    def __exit__(self, *args): pass
    def read(self): return b"ok"

calls = []
delays = []
def urlopen(url, timeout=0):
    calls.append((url, timeout))
    if len(calls) == 1:
        raise HTTPError(url, 429, "throttled", {"Retry-After": "2"}, None)
    return Response()

registry.urllib.request.urlopen = urlopen
registry.time.sleep = delays.append
assert registry.fetch("https://registry.example/provider") == b"ok"
assert len(calls) == 2 and calls[0][1] == 60
assert delays == [2]
`);
  });

  it("fails closed after bounded 429 retries and preserves non-429 failures", () => {
    runPython(`
import importlib.util
import sys
from urllib.error import HTTPError

path = sys.argv[1]
spec = importlib.util.spec_from_file_location("registry", path)
registry = importlib.util.module_from_spec(spec)
spec.loader.exec_module(registry)

calls = []
delays = []
def always_throttle(url, timeout=0):
    calls.append(url)
    raise HTTPError(url, 429, "throttled", {}, None)

registry.urllib.request.urlopen = always_throttle
registry.time.sleep = delays.append
try:
    registry.fetch("https://registry.example/provider")
except HTTPError as error:
    assert error.code == 429
else:
    raise AssertionError("429 exhaustion must fail")
assert len(calls) == registry.FETCH_RETRIES + 1
assert delays == [1, 2, 4]

def denied(url, timeout=0):
    raise HTTPError(url, 503, "unavailable", {}, None)

registry.urllib.request.urlopen = denied
registry.time.sleep = lambda _: (_ for _ in ()).throw(AssertionError("non-429 retry"))
try:
    registry.fetch("https://registry.example/provider")
except HTTPError as error:
    assert error.code == 503
else:
    raise AssertionError("non-429 failure must fail")
`);
  });
});
