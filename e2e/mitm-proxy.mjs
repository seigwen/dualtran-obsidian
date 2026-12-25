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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(HERE, "..", ".cache");
const HOST = "translate.googleapis.com";

function ensureCert() {
  fs.mkdirSync(CACHE, { recursive: true });
  const key = path.join(CACHE, "mitm-key.pem");
  const cert = path.join(CACHE, "mitm-cert.pem");
  if (fs.existsSync(key) && fs.existsSync(cert)) return { key, cert };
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
  return { key, cert };
}

/** Build a gtx-shaped answer for every logical piece in the request. */
function buildBody(query, status) {
  if (status !== 200) {
    return JSON.stringify({ error: { message: `mock HTTP ${status}` } });
  }
  const pieces = query.split("\n\n\n");
  const translated = pieces.map((piece) => {
    // Real Google keeps an empty piece empty. Because units are joined with
    // three newlines, a blank unit turns the gap into six newlines — the reply
    // shape the core misreads as a concatenated request and truncates at
    // (DUAA-102). Never invent text for a blank piece: that would hide the bug.
    if (piece.trim().length === 0) return piece;
    // Echo the protection tokens so the plugin's placeholder validator can
    // restore links/code exactly as it would with a well-behaved engine.
    const tokens = (piece.match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
    return tokens ? `译文 ${tokens}` : "译文";
  });
  // core splits one response's translated text on three newlines (the join in
  // cbTransformRequest); five newlines are only for concatenated requests.
  const fullTranslatedText = translated.join("\n\n\n");
  return JSON.stringify([[[fullTranslatedText, query, null, null, 10]], null, "en"]);
}

export async function startMitmProxy() {
  const { key, cert } = ensureCert();
  const secureContext = tls.createSecureContext({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  const seen = [];
  const log = [];
  let behavior = { delayMs: 0, rejectAbove: 0, rejectAll: false };

  const answer = (socket, raw) => {
    const first = raw.split("\r\n")[0] || "";
    const url = first.split(" ")[1] || "/";
    const query = new URL(url, `https://${HOST}`).searchParams.get("q") || "";
    const queryPieces = query.split("\n\n\n");
    const pieces = queryPieces.length;
    const blanks = queryPieces.filter((piece) => piece.trim().length === 0).length;
    const status =
      behavior.rejectAll || (behavior.rejectAbove > 0 && pieces > behavior.rejectAbove) ? 429 : 200;
    if (url.startsWith("/translate_a/single")) {
      log.push({ at: Date.now(), items: pieces, blanks, status });
    }
    const send = () => {
      const body = buildBody(query, status);
      const statusLine = status === 200 ? "200 OK" : `${status} Too Many Requests`;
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
    seen.push(req.url);
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    const secure = new tls.TLSSocket(clientSocket, { isServer: true, secureContext });
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf("\r\n\r\n");
      if (end === -1) return;
      secure.removeListener("data", onData);
      answer(secure, buffer.toString("utf8"));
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
