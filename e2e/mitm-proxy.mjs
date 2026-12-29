/**
 * mitm-proxy.mjs — a tiny HTTPS interceptor for the Obsidian E2E.
 *
 * Obsidian's `requestUrl` goes through Electron's net stack in the main process,
 * which Playwright's page-level routing cannot see. Launching the app with
 * `--proxy-server` + `--ignore-certificate-errors` puts every request on this
 * proxy instead, so the Google engine can be answered deterministically while
 * the plugin still uses the real requestUrl path.
 */
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildGoogleReply } from "./mitm-proxy-lib.mjs";
import { buildModelsDevFixture } from "./models-dev-fixture.mjs";

const HERE = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // Bundled to CommonJS for the home node: the cert is injected via
    // globalThis.__UJ_MITM_CERT__, so the on-disk cache dir is unused there.
    return process.cwd();
  }
})();
const CACHE = path.join(HERE, "..", ".cache");
const HOST = "translate.googleapis.com";

function ensureCert() {
  // The bundled home-node runner embeds a pre-generated certificate pair (the
  // Windows node has no openssl CLI to mint one on the fly).
  const injected = globalThis.__UJ_MITM_CERT__;
  if (injected && injected.key && injected.cert) return { key: injected.key, cert: injected.cert };
  fs.mkdirSync(CACHE, { recursive: true });
  const key = path.join(CACHE, "mitm-key.pem");
  const cert = path.join(CACHE, "mitm-cert.pem");
  if (!fs.existsSync(key) || !fs.existsSync(cert)) {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "2",
        "-subj",
        `/CN=${HOST}`,
        "-addext",
        `subjectAltName=DNS:${HOST}`,
      ],
      { stdio: "ignore" }
    );
  }
  return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") };
}


export async function startMitmProxy() {
  const { key, cert } = ensureCert();
  const secureContext = tls.createSecureContext({ key, cert });
  const seen = [];
  const log = [];
  /** models.dev catalogue requests (the plugin refreshes it in the background). */
  const modelsDevRequests = [];
  let behavior = {
    delayMs: 0,
    rejectAbove: 0,
    rejectAll: false,
    verbatim: false,
    rejectRequests: [],
    /** Simulate an unreachable network: answer CONNECT with 502. */
    rejectConnect: false,
    /** HTTP status for models.dev/api.json (200 = fixture catalogue). */
    modelsDevStatus: 200,
  };

  const answerModelsDev = (socket, request) => {
    modelsDevRequests.push({ at: Date.now(), url: request.url });
    const status = behavior.modelsDevStatus || 200;
    const body =
      status === 200
        ? JSON.stringify(buildModelsDevFixture())
        : JSON.stringify({ error: "models.dev unavailable", status });
    const statusLine = status === 200 ? "200 OK" : `${status} Error`;
    socket.end(
      `HTTP/1.1 ${statusLine}\r\n` +
        "content-type: application/json\r\n" +
        `content-length: ${Buffer.byteLength(body)}\r\n` +
        "connection: close\r\n\r\n" +
        body
    );
  };

  const answer = (socket, request, host) => {
    if (String(host || "").split(":")[0] === "models.dev") {
      answerModelsDev(socket, request);
      return;
    }
    const { url, body: requestBody } = request;
    const parsed = new URL(url, `https://${HOST}`);
    // The batch transport carries q in the POST form body; keep the legacy
    // query-string shape readable too (older fixtures / rollback transport).
    const form = new URLSearchParams(requestBody || "");
    const bodyQ = form.getAll("q");
    const query = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") || "";
    const tl = parsed.searchParams.get("tl") || "";
    const sl = parsed.searchParams.get("sl") || "auto";
    const queryPieces = query.split("\n\n\n");
    const pieces = queryPieces.length;
    const blanks = queryPieces.filter((piece) => piece.trim().length === 0).length;
    const isTranslate =
      url.startsWith("/translate_a/t") || url.startsWith("/translate_a/single");
    const nextIndex = log.length + 1;
    const rejectedByIndex =
      Array.isArray(behavior.rejectRequests) && behavior.rejectRequests.includes(nextIndex);
    const status = rejectedByIndex
      ? 429
      : behavior.rejectAll || (behavior.rejectAbove > 0 && pieces > behavior.rejectAbove)
        ? 429
        : 200;
    if (isTranslate) {
      log.push({ at: Date.now(), items: pieces, blanks, status, tl });
    }
    const send = () => {
      const body = buildGoogleReply(queryPieces, tl, { status, verbatim: behavior.verbatim, sl });
      const statusLine =
        status === 200
          ? "200 OK"
          : status === 429
            ? "429 Too Many Requests"
            : `${status} Error`;
      const response =
        `HTTP/1.1 ${statusLine}\r\n` +
        "content-type: application/json\r\n" +
        `content-length: ${Buffer.byteLength(body)}\r\n` +
        "connection: close\r\n\r\n" +
        body;
      socket.end(response);
    };
    if (behavior.delayMs > 0) setTimeout(send, behavior.delayMs);
    else send();
  };

  const server = http.createServer((req, res) => {
    // Plain HTTP never happens for Google; keep the proxy honest.
    res.writeHead(501).end("CONNECT only");
  });

  server.on("connect", (req, clientSocket, head) => {
    const host = String(req.url || "");
    seen.push(host);
    if (behavior.rejectConnect) {
      // Network-down oracle: refuse the tunnel so requestUrl rejects instead
      // of receiving a Google-shaped HTTP response.
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new tls.TLSSocket(clientSocket, { isServer: true, secureContext });
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      const head = buffer.slice(0, end).toString("utf8");
      const lines = head.split("\r\n");
      const [method, url] = (lines[0] || "").split(" ");
      const headers = {};
      for (const line of lines.slice(1)) {
        const colon = line.indexOf(":");
        if (colon > 0) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
        }
      }
      const contentLength = Number(headers["content-length"] || 0);
      const total = end + 4 + (Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0);
      if (buffer.length < total) return;
      const body =
        contentLength > 0 ? buffer.slice(end + 4, total).toString("utf8") : "";
      secure.removeListener("data", onData);
      answer(secure, { method, url, body }, host);
    };
    secure.on("data", onData);
    secure.on("error", () => clientSocket.destroy());
    if (head && head.length) secure.write(head);
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    log,
    modelsDevRequests,
    setBehavior: (next) => {
      behavior = { ...behavior, ...next };
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  };
}

export const GOOGLE_HOST = HOST;
export { net };
