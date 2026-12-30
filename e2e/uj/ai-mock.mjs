/**
 * e2e/uj/ai-mock.mjs — local OpenAI-compatible streaming mock for the UJ lane.
 *
 * T13's "Test connection" and the AI path need a reachable, deterministic
 * endpoint. The plugin's requestUrl goes straight to 127.0.0.1 (no proxy), so
 * this plain HTTP server is shared by the Linux smoke runner and the bundled
 * home-node runner.
 */
import http from "node:http";

export async function startAiMock() {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = raw;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        /* keep raw */
      }
      requests.push({ url: req.url, body });
      if (!req.url.startsWith("/v1/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const lastUser = Array.isArray(body?.messages)
        ? String(body.messages[body.messages.length - 1]?.content || "")
        : "";
      // Answer in the AI protocol shape: every requested unit arrives wrapped in
      // <译泽 id="…"> (packed into one request since plan 177) and the
      // translation must come back inside the same block.
      const units = [];
      const unitRe = /<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g;
      let unitMatch;
      while ((unitMatch = unitRe.exec(lastUser)) !== null) {
        const tokens = (unitMatch[2].match(/⟦(?:DT|GT):\d+⟧/g) || []).join(" ");
        const translated = tokens ? `译文 ${tokens}` : "译文";
        units.push(`<译泽 id="${unitMatch[1]}">${translated}</译泽>`);
      }
      const content = units.length > 0 ? units.join("\n") : "译文";
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      res.write(
        `data: ${JSON.stringify({ id: "uj", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({ id: "uj", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
