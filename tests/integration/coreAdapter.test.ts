import { describe, expect, it } from "vitest";
import { coreNamespace } from "../../src/coreAdapter";
import { createBridge } from "../../src/bridge";

describe("coreAdapter — the real @dualtran/core through the bridge", () => {
  it("translates a batch with an injected fetch (no network)", async () => {
    const calls: Array<{ url: string; method?: string; body?: string }> = [];
    const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
      calls.push({ url, method: init?.method, body: init?.body });
      // translate_a/t response shape with sl=auto: [["translated", "detectedLang"], ...]
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        text: async () => JSON.stringify([["Bonjour le monde", "en"]]),
        json: async () => JSON.parse(JSON.stringify([["Bonjour le monde", "en"]])),
      };
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({
        engine: "google",
        sourceLanguage: "auto",
        targetLanguage: "fr",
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
      }),
    });
    const out = await bridge.translateBlocks(["Hello world"]);
    expect(out).toEqual(["Bonjour le monde"]);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("translate.googleapis.com/translate_a/t");
    expect(calls[0].method).toBe("POST");
    expect(calls[0].body).toContain("q=Hello+world");
  });
});
