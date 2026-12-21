#!/usr/bin/env node
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lookup } from "node:dns/promises";
import tls from "node:tls";
import https from "node:https";
import process from "node:process";

export const DOMAIN_HEALTH_VERSION = "domain-health/v1";

function timeoutSignal(milliseconds) {
  return AbortSignal.timeout(milliseconds);
}

export function currentHosts(registry) {
  return registry.hosts.filter((host) => host.status === "current" && host.templated !== true);
}

export function isBlockingHost(hostRecord) {
  return hostRecord.class === "application" || hostRecord.class === "service";
}

export function isBlockingFailure(result) {
  if (isBlockingHost(result)) return true;
  return !(result.class === "diagnostic" && result.errorCode === "DEPTH_ZERO_SELF_SIGNED_CERT");
}

export async function probeTls(host, { timeoutMs = 10000, tlsConnect = tls.connect } = {}) {
  return await new Promise((resolveProbe, reject) => {
    const socket = tlsConnect({ host, servername: host, port: 443 });
    const finish = (error, result) => {
      socket.destroy();
      if (error) reject(error);
      else resolveProbe(result);
    };
    const timer = setTimeout(() => finish(new Error("tls-timeout")), timeoutMs);
    socket.once("secureConnect", () => {
      clearTimeout(timer);
      const certificate = socket.getPeerCertificate();
      const expiresAt = certificate.valid_to ? new Date(certificate.valid_to).toISOString() : null;
      finish(null, { subject: certificate.subject?.CN ?? null, issuer: certificate.issuer?.CN ?? null, expiresAt });
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      finish(error);
    });
  });
}

export async function probeHost(
  hostRecord,
  { lookupImpl = lookup, fetchImpl = null, probeTlsImpl = probeTls, timeoutMs = 10000 } = {},
) {
  const startedAt = Date.now();
  const result = {
    host: hostRecord.host,
    environment: hostRecord.environment,
    class: hostRecord.class,
    status: "failed",
  };
  try {
    const addresses = await lookupImpl(hostRecord.host, { all: true });
    result.addresses = [...new Set(addresses.map((entry) => entry.address))];
    result.tls = await probeTlsImpl(hostRecord.host, { timeoutMs });
    const response = fetchImpl
      ? await fetchImpl(`https://${hostRecord.host}/`, {
          method: "GET",
          redirect: "manual",
          signal: timeoutSignal(timeoutMs),
          headers: { accept: "text/html,application/json;q=0.9,*/*;q=0.1" },
        })
      : await probeHttp(hostRecord.host, { timeoutMs });
    result.httpStatus = response.status;
    result.httpReachable = response.status >= 100 && response.status < 500;
    result.status = result.httpReachable ? "healthy" : "failed";
  } catch (error) {
    result.error = error instanceof Error ? error.name : "probe-error";
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
      result.errorCode = error.code;
    }
  }
  result.durationMs = Date.now() - startedAt;
  return result;
}

function probeHttp(host, { timeoutMs }) {
  return new Promise((resolveProbe, reject) => {
    const request = https.request(
      { host, servername: host, port: 443, path: "/", method: "GET", timeout: timeoutMs },
      (response) => {
        response.resume();
        resolveProbe({ status: response.statusCode ?? 0 });
      },
    );
    request.once("timeout", () => request.destroy(new Error("http-timeout")));
    request.once("error", reject);
    request.end();
  });
}

export function outputPathFromArgs(args = process.argv) {
  const index = args.indexOf("--out");
  const value = index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
  return value && !value.startsWith("--") ? value : undefined;
}

export async function collectDomainHealth({
  registry,
  probe = probeHost,
  checkedAt = new Date().toISOString(),
  concurrency = 4,
} = {}) {
  const hosts = currentHosts(registry);
  const results = [];
  for (let index = 0; index < hosts.length; index += concurrency) {
    const batch = await Promise.all(hosts.slice(index, index + concurrency).map((host) => probe(host)));
    results.push(...batch);
  }
  const failed = results.filter((result) => result.status !== "healthy");
  const blockingFailed = results.filter((result) => result.status !== "healthy" && isBlockingFailure(result));
  return {
    schemaVersion: DOMAIN_HEALTH_VERSION,
    checkedAt,
    hostCount: results.length,
    healthyCount: results.length - failed.length,
    failedCount: failed.length,
    blockingFailedCount: blockingFailed.length,
    results,
  };
}

async function main() {
  const outPath = outputPathFromArgs();
  if (!outPath) throw new Error("--out is required");
  const registry = JSON.parse(await readFile(new URL("./environment-hosts.json", import.meta.url), "utf8"));
  const record = await collectDomainHealth({ registry });
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(record, null, 2)}\n`);
  process.stdout.write(
    `domain-health: ${record.healthyCount}/${record.hostCount} healthy; ${record.failedCount} failed, ${record.blockingFailedCount} blocking\n`,
  );
  if (record.blockingFailedCount > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
