import { describe, expect, it } from "vitest";
import { coreNamespace } from "../../src/coreAdapter";
import { createBridge } from "../../src/bridge";

const SETTINGS = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "zh-CN",
  aiProvider: "",
  aiApiKey: "",
  aiModel: "",
  aiReasoningDepth: "__lowest__",
  aiBaseUrl: "",
  aiEndpointStale: false,
  uiLang: "",
  noteOutputMode: "bilingual",
  translateFileName: true,
  addBacklink: true,
  firstRunDone: false,
  firstRunSkips: 0,
};

/** Builds the gtx response shape the real core parses. */
function gtx(pieces: string[], detected: string): string {
  const text = pieces.join("\n\n\n");
  return JSON.stringify([[[text, "", null, null, 10]], null, detected, null, null, null, 1]);
}

function fetchResponse(body: string) {
  return {
    ok: true,
    status: 200,
    statusText: "OK",
    text: async () => body,
    json: async () => JSON.parse(body) as unknown,
  };
}

function queryOf(url: string): string {
  return new URL(url).searchParams.get("q") || "";
}

describe("real @dualtran/core — Google mixed-language verbatim batch (DUAA-86)", () => {
  it("drops the target-language unit before the request so the rest is translated", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      const pieces = queryOf(url).split("\n\n\n");
      const detected = /[\u4e00-\u9fff]/.test(queryOf(url)) ? "zh-CN" : "en";
      // Real endpoint behavior: detected == target echoes the whole batch.
      const body =
        detected === "zh-CN" && pieces.length > 1
          ? gtx(pieces, detected)
          : gtx(pieces.map((piece) => `译:${piece}`), detected);
      return fetchResponse(body);
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({ ...SETTINGS, targetLanguage: "zh-CN" }) as any,
    });

    const results = await bridge.translateTexts([
      "DualTran Test",
      "The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了懒狗。",
    ]);

    expect(results.map((result) => result.text)).toEqual([
      "译:DualTran Test",
      "译:The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了懒狗。",
    ]);
    expect(results[2].passthrough).toBe(true);
    expect(urls).toHaveLength(1);
    expect(queryOf(urls[0])).not.toContain("敏捷");
  });

  it("recovers from a verbatim batch reply through the real core parser", async () => {
    const urls: string[] = [];
    const fetchImpl = async (url: string) => {
      urls.push(url);
      const q = queryOf(url);
      const pieces = q.split("\n\n\n");
      // One auto-detection for the joined q: this batch is detected as the
      // target (en) and echoed back verbatim.
      const body = pieces.length > 1 ? gtx(pieces, "en") : gtx(pieces.map((piece) => `译:${piece}`), "fr");
      return fetchResponse(body);
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({ ...SETTINGS, targetLanguage: "en" }) as any,
    });

    const results = await bridge.translateTexts(["Bonjour le monde.", "Hola amigo."]);

    expect(results.map((result) => result.text)).toEqual(["译:Bonjour le monde.", "译:Hola amigo."]);
    expect(results.every((result) => result.ok && !result.passthrough)).toBe(true);
    expect(urls.map((url) => queryOf(url).split("\n\n\n").length)).toEqual([2, 1, 1]);
  });
});
