import { execFile as execFileCallback } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import { join } from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

export type Certificates = Readonly<{
  caA: string;
  caB: string;
  serverA: Readonly<{ cert: string; key: string }>;
  serverB: Readonly<{ cert: string; key: string }>;
  serverWrongName: Readonly<{ cert: string; key: string }>;
}>;

export type TlsProxy = Readonly<{ port: number; connections: () => number; close: () => Promise<void> }>;
/** `cut` ends every connection there is. PostgreSQL finishes what it was told by then, and others can be made. */
export type CuttableTlsProxy = TlsProxy & Readonly<{ cut: () => void }>;

export async function createCertificates(directory: string): Promise<Certificates> {
  const path = (name: string) => join(directory, name);
  const authority = async (name: string) => {
    await runOpenSsl([
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path(`${name}.key`),
      "-out",
      path(`${name}.pem`),
      "-subj",
      `/CN=${name}`,
      "-days",
      "1",
    ]);
    return path(`${name}.pem`);
  };
  const server = async (name: string, authorityName: string, dnsName: string) => {
    await writeFile(path(`${name}.ext`), `subjectAltName=DNS:${dnsName}\n`);
    await runOpenSsl([
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      path(`${name}.key`),
      "-out",
      path(`${name}.csr`),
      "-subj",
      `/CN=${dnsName}`,
    ]);
    await runOpenSsl([
      "x509",
      "-req",
      "-in",
      path(`${name}.csr`),
      "-CA",
      path(`${authorityName}.pem`),
      "-CAkey",
      path(`${authorityName}.key`),
      "-CAcreateserial",
      "-out",
      path(`${name}.pem`),
      "-days",
      "1",
      "-extfile",
      path(`${name}.ext`),
    ]);
    return { cert: path(`${name}.pem`), key: path(`${name}.key`) };
  };
  const caA = await authority("synthetic-managed-ca-a");
  const caB = await authority("synthetic-managed-ca-b");
  return {
    caA,
    caB,
    serverA: await server("server-a", "synthetic-managed-ca-a", "localhost"),
    serverB: await server("server-b", "synthetic-managed-ca-b", "localhost"),
    serverWrongName: await server("server-wrong-name", "synthetic-managed-ca-a", "wrong-name.invalid"),
  };
}

async function runOpenSsl(args: string[]) {
  const executable =
    process.env.OPENSSL_PATH ??
    (process.platform === "win32" ? "C:\\Program Files\\Git\\usr\\bin\\openssl.exe" : "openssl");
  await execFile(executable, args, { windowsHide: true, maxBuffer: 1024 * 1024 });
}

// A disposable TLS terminator in front of the loopback test Postgres: it answers
// the SSLRequest, presents the synthetic server certificate and pipes bytes.
export async function startTlsProxy(
  certificate: Readonly<{ cert: string; key: string }>,
  backend: Readonly<{ host: string; port: number }>,
): Promise<CuttableTlsProxy> {
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(backend.host)) {
    throw new Error("The TLS fixture requires a loopback PostgreSQL backend.");
  }
  const target = { host: backend.host === "[::1]" ? "::1" : backend.host, port: backend.port };
  const secureContext = tls.createSecureContext({
    cert: await readFile(certificate.cert),
    key: await readFile(certificate.key),
  });
  const sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.once("data", (request) => {
      if (!Buffer.isBuffer(request) || request.length !== 8 || request.readInt32BE(4) !== 80877103) {
        socket.destroy();
        return;
      }
      socket.write("S");
      // Without no-delay, Nagle's algorithm on both proxy legs holds each
      // small protocol message for a delayed ACK (about 40 ms on Linux),
      // turning a group pass of a few hundred statements into many seconds.
      socket.setNoDelay(true);
      const secureSocket = new tls.TLSSocket(socket, { isServer: true, secureContext });
      secureSocket.on("error", () => secureSocket.destroy());
      const backendSocket = net.createConnection({ ...target, noDelay: true });
      sockets.add(backendSocket);
      backendSocket.on("close", () => sockets.delete(backendSocket));
      backendSocket.on("error", () => secureSocket.destroy());
      secureSocket.on("close", () => backendSocket.destroy());
      secureSocket.pipe(backendSocket);
      backendSocket.pipe(secureSocket);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("TLS proxy did not bind a TCP port.");
  const cut = () => sockets.forEach((socket) => socket.destroy());
  return {
    port: address.port,
    connections: () => connections,
    cut,
    close: async () => {
      cut();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startSentinel(): Promise<TlsProxy> {
  let connections = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Sentinel did not bind a TCP port.");
  return {
    port: address.port,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
