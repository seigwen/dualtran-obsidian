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

// Small fixture-scoped variant table for the mock engine only (never product
// code). It lets a zh-TW/zh-CN request exercise real variant conversion without
// shipping a character table in the plugin (DUAA-87 removed that).
const SIMPLIFIED_TO_TRADITIONAL = {
  电: "電",
  话: "話",
  坏: "壞",
  脑: "腦",
  体: "體",
  医: "醫",
  飞: "飛",
  机: "機",
  时: "時",
  间: "間",
  头: "頭",
  条: "條",
  这: "這",
  个: "個",
  问: "問",
  题: "題",
  们: "們",
  会: "會",
  讨: "討",
  论: "論",
};
const TRADITIONAL_TO_SIMPLIFIED = Object.fromEntries(
  Object.entries(SIMPLIFIED_TO_TRADITIONAL).map(([simplified, traditional]) => [traditional, simplified])
);

/**
 * Which side of the language pair does this mocked Google consider the target
 * language? Only used when behavior.verbatim is on (matrix / semantic e2e).
 */
function isTargetLanguagePiece(piece, tl) {
  const lower = String(tl || "").toLowerCase();
  if (!lower) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(piece);
  const hasLatin = /[A-Za-z]/.test(piece);
  if (lower.startsWith("zh")) {
    if (!hasCjk || hasLatin) return false;
    const hasSimplified = [...piece].some((char) => SIMPLIFIED_TO_TRADITIONAL[char]);
    const hasTraditional = [...piece].some((char) => TRADITIONAL_TO_SIMPLIFIED[char]);
    if (lower === "zh-tw") return hasTraditional || !hasSimplified;
    return !hasTraditional;
  }
  if (lower.startsWith("en")) return hasLatin && !hasCjk;
  return false;
}

/** Mock translation of a non-target piece (keeps ⟦DT/GT⟧ tokens in place). */
function translatePiece(piece, tl) {
  const tokens = (piece.match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
  const lower = String(tl || "").toLowerCase();
  if (lower.startsWith("zh")) {
    const table = lower === "zh-tw" ? SIMPLIFIED_TO_TRADITIONAL : TRADITIONAL_TO_SIMPLIFIED;
    const converted = [...piece].map((char) => table[char] ?? char).join("");
    if (converted !== piece) return tokens ? `${converted} ${tokens}` : converted;
    return tokens ? `译文 ${tokens}` : "译文";
  }
  return tokens ? `Translated ${tokens}` : "Translated";
}

/**
 * Build a gtx-shaped answer for every logical piece in the request.
 *
 * Default behavior (verbatim=false) keeps the original constant `译文` mock.
 * With verbatim=true it models the real DUAA-86 endpoint shape:
 *   • a multi-piece batch that contains a target-language unit echoes the
 *     WHOLE batch verbatim (HTTP 200);
 *   • a single-piece request echoes a target-language unit and translates
 *     any other unit;
 *   • zh-TW / zh-CN requests convert the fixture variant characters.
 */
function buildBody(query, status, options = {}) {
  if (status !== 200) {
    return JSON.stringify({ error: { message: `mock HTTP ${status}` } });
  }
  const pieces = query.split("\n\n\n");
  if (!options.verbatim) {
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
  const tl = options.tl || "";
  const hasTargetPiece = pieces.some((piece) => isTargetLanguagePiece(piece, tl));
  const detected = hasTargetPiece
    ? tl
    : pieces.some((piece) => /[\u4e00-\u9fff]/.test(piece))
      ? "zh-CN"
      : "en";
  // Real Google detects ONE language for the joined q: any target-language
  // piece makes the whole multi-piece batch come back verbatim. Blank pieces
  // stay blank (same fidelity as the default path above).
  const translated =
    pieces.length > 1 && hasTargetPiece
      ? pieces
      : pieces.map((piece) =>
          piece.trim().length === 0
            ? piece
            : isTargetLanguagePiece(piece, tl)
              ? piece
              : translatePiece(piece, tl)
        );
  const fullTranslatedText = translated.join("\n\n\n");
  return JSON.stringify([[[fullTranslatedText, query, null, null, 10]], null, detected]);
}

export async function startMitmProxy() {
  const { key, cert } = ensureCert();
  const secureContext = tls.createSecureContext({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  const seen = [];
  const log = [];
  let behavior = {
    delayMs: 0,
    rejectAbove: 0,
    rejectAll: false,
    verbatim: false,
    rejectRequests: [],
  };

  const answer = (socket, raw) => {
    const first = raw.split("\r\n")[0] || "";
    const url = first.split(" ")[1] || "/";
    const parsed = new URL(url, `https://${HOST}`);
    const query = parsed.searchParams.get("q") || "";
    const tl = parsed.searchParams.get("tl") || "";
    const queryPieces = query.split("\n\n\n");
    const pieces = queryPieces.length;
    const blanks = queryPieces.filter((piece) => piece.trim().length === 0).length;
    const isTranslate = url.startsWith("/translate_a/single");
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
      const body = buildBody(query, status, { tl, verbatim: behavior.verbatim });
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
