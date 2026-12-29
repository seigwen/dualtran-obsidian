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

/** Builds the translate_a/t batch response shape (sl=auto) the real core parses. */
function batchReply(pieces: string[], detected: string): string {
  const text = pieces.join("\n\n\n");
  return JSON.stringify([[text, detected]]);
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

/** The logical request text (`q`) of a translate_a/t POST (or legacy GET). */
function sentQuery(url: string, init?: { body?: string }): string {
  if (init?.body) {
    return new URLSearchParams(init.body).getAll("q").join("\n\n\n");
  }
  return new URL(url).searchParams.get("q") || "";
}

describe("real @dualtran/core — Google mixed-language verbatim batch (DUAA-86)", () => {
  it("keeps the target-language unit in the batch and still translates the rest", async () => {
    const urls: string[] = [];
    const queries: string[] = [];
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      urls.push(url);
      const q = sentQuery(url, init);
      queries.push(q);
      const tl = new URL(url).searchParams.get("tl") || "";
      const pieces = q.split("\n\n\n");
      const detected = /[\u4e00-\u9fff]/.test(q) ? "zh-CN" : "en";
      // Real endpoint behavior: detected == target echoes the whole batch.
      if (pieces.length > 1 && detected === tl) {
        return fetchResponse(batchReply(pieces, detected));
      }
      // Single-unit auto-detection: target-language text stays verbatim.
      const single = pieces.map((piece) => (detected === tl ? piece : `译:${piece}`));
      return fetchResponse(batchReply(single, detected));
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({ ...SETTINGS, targetLanguage: "zh-CN" }) as any,
    });

    const blocks = [
      "DualTran Test",
      "The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了懒狗。",
    ];
    const results = await bridge.translateTexts(blocks);

    expect(results.map((result) => result.text)).toEqual([
      "译:DualTran Test",
      "译:The quick brown fox jumps over the lazy dog.",
      "敏捷的棕色狐狸跳过了懒狗。",
    ]);
    expect(results[0].passthrough).toBeUndefined();
    expect(results[1].passthrough).toBeUndefined();
    expect(results[2].passthrough).toBe(true);
    // One batch with all three units, then one per-unit retry each.
    expect(urls).toHaveLength(4);
    expect(urls[0]).toContain("/translate_a/t");
    expect(queries[0]).toContain("敏捷");
    expect(queries[0]).toContain("DualTran Test");
  });

  it("requests Simplified -> Traditional conversion for common characters (zh-TW)", async () => {
    const queries: string[] = [];
    const toTraditional = (text: string): string =>
      text
        .replace(/电/g, "電")
        .replace(/话/g, "話")
        .replace(/坏/g, "壞")
        .replace(/脑/g, "腦")
        .replace(/体/g, "體")
        .replace(/医/g, "醫")
        .replace(/飞/g, "飛")
        .replace(/机/g, "機")
        .replace(/时/g, "時")
        .replace(/间/g, "間")
        .replace(/头/g, "頭")
        .replace(/发/g, "髮")
        .replace(/面/g, "麵")
        .replace(/条/g, "條");
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      const q = sentQuery(url, init);
      queries.push(q);
      const pieces = q.split("\n\n\n");
      const out = pieces.map(toTraditional);
      return fetchResponse(batchReply(out, "zh-CN"));
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({ ...SETTINGS, targetLanguage: "zh-TW" }) as any,
    });

    const blocks = ["电话", "我的电话坏了。", "电脑", "身体", "医院", "飞机", "时间", "头发", "面条"];
    const results = await bridge.translateTexts(blocks);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("电话");
    expect(queries[0]).toContain("我的电话坏了。");
    expect(results.map((result) => result.text)).toEqual([
      "電話",
      "我的電話壞了。",
      "電腦",
      "身體",
      "醫院",
      "飛機",
      "時間",
      "頭髮",
      "麵條",
    ]);
    expect(results.every((result) => result.ok && !result.passthrough)).toBe(true);
  });

  it("requests Traditional -> Simplified conversion for common characters (zh-CN)", async () => {
    const queries: string[] = [];
    const toSimplified = (text: string): string =>
      text
        .replace(/電/g, "电")
        .replace(/話/g, "话")
        .replace(/壞/g, "坏")
        .replace(/腦/g, "脑")
        .replace(/體/g, "体")
        .replace(/醫/g, "医")
        .replace(/飛/g, "飞")
        .replace(/機/g, "机")
        .replace(/時/g, "时")
        .replace(/間/g, "间")
        .replace(/頭/g, "头")
        .replace(/髮/g, "发")
        .replace(/麵/g, "面")
        .replace(/條/g, "条");
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      const q = sentQuery(url, init);
      queries.push(q);
      const pieces = q.split("\n\n\n");
      const out = pieces.map(toSimplified);
      return fetchResponse(batchReply(out, "zh-TW"));
    };
    const bridge = createBridge({
      core: coreNamespace,
      fetchImpl,
      getSettings: () => ({ ...SETTINGS, targetLanguage: "zh-CN" }) as any,
    });

    const blocks = ["電話", "我的電話壞了。", "電腦", "身體", "醫院", "飛機", "時間", "頭髮", "麵條"];
    const results = await bridge.translateTexts(blocks);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("電話");
    expect(queries[0]).toContain("我的電話壞了。");
    expect(results.map((result) => result.text)).toEqual([
      "电话",
      "我的电话坏了。",
      "电脑",
      "身体",
      "医院",
      "飞机",
      "时间",
      "头发",
      "面条",
    ]);
    expect(results.every((result) => result.ok && !result.passthrough)).toBe(true);
  });

  it("recovers from a verbatim batch reply through the real core parser", async () => {
    const queries: string[] = [];
    const fetchImpl = async (url: string, init?: { body?: string }) => {
      const q = sentQuery(url, init);
      queries.push(q);
      const pieces = q.split("\n\n\n");
      // One auto-detection for the joined q: this batch is detected as the
      // target (en) and echoed back verbatim.
      const body = pieces.length > 1 ? batchReply(pieces, "en") : batchReply(pieces.map((piece) => `译:${piece}`), "fr");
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
    expect(queries.map((q) => q.split("\n\n\n").length)).toEqual([2, 1, 1]);
  });
});
