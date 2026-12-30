import { describe, expect, it, vi } from "vitest";
import { createBridge, createRequestUrlFetch, createResponseFetch, normalizeBlocks } from "../../src/bridge";
import { LOWEST_REASONING } from "../../src/settings";

const googleSettings = {
  engine: "google",
  sourceLanguage: "auto",
  targetLanguage: "en",
  aiProvider: "openai",
  aiApiKey: "",
  aiModel: "",
  aiBaseUrl: "",
} as const;

function makeCore(overrides: Record<string, unknown> = {}) {
  return {
    translateGoogle: vi.fn(async ({ sourceArray }: any) => sourceArray.map((t: string) => `T:${t}`)),
    streamChat: vi.fn(async () => ({ totalChunks: 0, streamError: null })),
    buildTranslationMessages: vi.fn(() => ({ system: "SYS", assistant: "ACK" })),
    codeToLanguageNameInEnglish: vi.fn((c: string) => (c === "en" ? "English" : c)),
    formatAiError: vi.fn((e: any) => ({ message: String((e && e.message) || e) })),
    ...overrides,
  };
}

/** The AI protocol answer: translation inside one <译泽 id>…</译泽> block. */
const tagged = (text: string, id = "dt-0") => `<译泽 id="${id}">${text}</译泽>`;

describe("normalizeBlocks", () => {
  it("trims, drops empty entries and keeps order", () => {
    expect(normalizeBlocks(["  a  ", "", "   ", "b"])).toEqual(["a", "b"]);
  });
});

describe("createRequestUrlFetch", () => {
  it("maps the fetch init onto requestUrl and wraps the response", async () => {
    const requestUrl = vi.fn(async () => ({ status: 200, text: "hello" }));
    const fetchImpl = createRequestUrlFetch(requestUrl as any);
    const res = await fetchImpl("https://example.com/x", {
      method: "POST",
      headers: { a: "1" },
      body: "B",
    });
    expect(requestUrl).toHaveBeenCalledWith({
      url: "https://example.com/x",
      method: "POST",
      headers: { a: "1" },
      body: "B",
      throw: false,
    });
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello");
  });

  it("flattens a WHATWG Headers init before requestUrl (the Google batch POST keeps Content-Type)", async () => {
    const requestUrl = vi.fn(async () => ({ status: 200, text: "[]" }));
    const fetchImpl = createRequestUrlFetch(requestUrl as any);
    const headers = new Headers();
    headers.set("Content-Type", "application/x-www-form-urlencoded");
    await fetchImpl("https://translate.googleapis.com/translate_a/t?client=dict-chrome-ex", {
      method: "POST",
      headers,
      body: "q=Hello+world",
    });
    const arg = requestUrl.mock.calls[0][0] as {
      headers?: Record<string, string>;
      contentType?: string;
      body?: string;
    };
    expect(arg.headers).toEqual({ "content-type": "application/x-www-form-urlencoded" });
    expect(arg.contentType).toBe("application/x-www-form-urlencoded");
    expect(arg.body).toBe("q=Hello+world");
  });

  it("flags non-2xx responses as not ok without throwing at the adapter layer", async () => {
    const fetchImpl = createRequestUrlFetch((async () => ({ status: 429, text: "slow down" })) as any);
    const res = await fetchImpl("https://example.com/x", {});
    expect(res.ok).toBe(false);
    expect(res.status).toBe(429);
    expect(await res.text()).toBe("slow down");
  });

  it("propagates requestUrl rejections (offline surface)", async () => {
    const fetchImpl = createRequestUrlFetch((async () => {
      throw new Error("offline");
    }) as any);
    await expect(fetchImpl("https://example.com/x", {})).rejects.toThrow("offline");
  });
});

describe("createBridge — google engine", () => {
  it("delegates a normalized batch to core.translateGoogle with the injected fetch", async () => {
    const core = makeCore();
    const fetchImpl = vi.fn();
    const bridge = createBridge({ core, fetchImpl, getSettings: () => googleSettings as any });
    const out = await bridge.translateBlocks(["Hello", "  World  ", ""]);
    expect(out).toEqual(["T:Hello", "T:World"]);
    expect(core.translateGoogle).toHaveBeenCalledTimes(1);
    const arg = core.translateGoogle.mock.calls[0][0] as any;
    expect(arg.sourceArray).toEqual(["Hello", "World"]);
    expect(arg.sourceLanguage).toBe("auto");
    expect(arg.targetLanguage).toBe("en");
    expect(arg.fetchImpl).toBe(fetchImpl);
    expect(arg.cache).toBeNull();
  });

  it("short-circuits empty input without calling the engine", async () => {
    const core = makeCore();
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => googleSettings as any });
    expect(await bridge.translateBlocks(["", "  "])).toEqual([]);
    expect(core.translateGoogle).not.toHaveBeenCalled();
  });

  it("propagates engine failures (no silent empty translation)", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async () => {
        throw new Error("Google translation failed: HTTP 429");
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => googleSettings as any });
    await expect(bridge.translateBlocks(["Hello"])).rejects.toThrow("Google translation failed: HTTP 429");
  });
});

describe("createBridge — google batch fallback", () => {
  const blocks = Array.from({ length: 20 }, (_, index) => `Block ${index}.`);
  const fastRetry = (sleeps: number[]) => ({
    baseDelayMs: 100,
    maxDelayMs: 400,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
  });

  it("retries a 429 chunk as 10+10 after backoff and returns every translation", async () => {
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        if (sourceArray.length > 10) throw new Error("Google translation failed: HTTP 429 Too Many Requests");
        return sourceArray.map((text: string) => `T:${text}`);
      }),
    });
    const fetchImpl = vi.fn();
    const bridge = createBridge({
      core,
      fetchImpl,
      getSettings: () => googleSettings as any,
      googleRetry: fastRetry(sleeps),
    });
    const results = await bridge.translateTexts(blocks);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.map((result) => result.text)).toEqual(blocks.map((text) => `T:${text}`));
    expect(calls.map((call) => call.length)).toEqual([20, 10, 10]);
    expect(calls[1]).toEqual(blocks.slice(0, 10));
    expect(calls[2]).toEqual(blocks.slice(10, 20));
    expect(sleeps).toEqual([100, 100]);
    expect((core.translateGoogle.mock.calls[1][0] as any).fetchImpl).toBe(fetchImpl);
    expect(bridge.lastGoogleStats).toEqual({
      requests: 3,
      retryableFailures: 1,
      retries: 2,
      backoffMs: [100, 100],
      failedUnits: 0,
      aborted: false,
    });
  });

  it("keeps the source text and fails the chunk when the 429 persists", async () => {
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        throw new Error("Google translation failed: HTTP 429");
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => googleSettings as any,
      googleRetry: fastRetry(sleeps),
    });
    const results = await bridge.translateTexts(["one", "two"]);
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(results.map((result) => result.text)).toEqual(["one", "two"]);
    expect(results.every((result) => /HTTP 429/.test(result.error || ""))).toBe(true);
    expect(calls.map((call) => call.length)).toEqual([2, 1, 1]);
    expect(bridge.lastGoogleStats?.retryableFailures).toBe(3);
    expect(bridge.lastGoogleStats?.failedUnits).toBe(2);
    await expect(bridge.translateBlocks(["one", "two"])).rejects.toThrow(/HTTP 429/);
  });

  it("keeps later chunks working when an earlier chunk fails", async () => {
    const many = Array.from({ length: 45 }, (_, index) => `Block ${index}.`);
    const calls: string[][] = [];
    const sleeps: number[] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        if (calls.length <= 3) throw new Error("Google translation failed: HTTP 429");
        return sourceArray.map((text: string) => `T:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => googleSettings as any,
      googleRetry: fastRetry(sleeps),
    });
    const results = await bridge.translateTexts(many);
    expect(calls.map((call) => call.length)).toEqual([20, 10, 10, 20, 5]);
    expect(results.slice(0, 20).every((result) => !result.ok)).toBe(true);
    expect(results.slice(20).every((result) => result.ok)).toBe(true);
    expect(results[20].text).toBe("T:Block 20.");
    expect(results[44].text).toBe("T:Block 44.");
    expect(bridge.lastGoogleStats?.failedUnits).toBe(20);
    expect(bridge.lastGoogleStats?.requests).toBe(5);
  });

  it("restores glossary tokens from the correct slice after a retry", async () => {
    const glossary = [{ source: "neural network", target: "神经网络" }];
    const list = ["A neural network.", ...Array.from({ length: 19 }, (_, index) => `Other ${index}.`)];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        if (sourceArray.length > 10) throw new Error("Google translation failed: HTTP 503 Service Unavailable");
        return sourceArray.map((text: string) => `T:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, glossary }) as any,
      googleRetry: { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {} },
    });
    const results = await bridge.translateTexts(list);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results[0].text).toBe("T:A 神经网络.");
  });

  it("leaves a short note as one request with no backoff", async () => {
    const sleeps: number[] = [];
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        return sourceArray.map((text: string) => `T:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => googleSettings as any,
      googleRetry: fastRetry(sleeps),
    });
    const results = await bridge.translateTexts(["a", "b", "c"]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(calls.map((call) => call.length)).toEqual([3]);
    expect(sleeps).toEqual([]);
    expect(bridge.lastGoogleStats?.requests).toBe(1);
  });

  it("forwards the abort signal and sends no request when already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const core = makeCore();
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => googleSettings as any });
    const results = await bridge.translateTexts(["a", "b"], { signal: controller.signal });
    expect(core.translateGoogle).not.toHaveBeenCalled();
    expect(results.every((result) => !result.ok && result.error === "Cancelled")).toBe(true);
    expect(bridge.lastGoogleStats?.aborted).toBe(true);
  });
});

describe("createBridge — ai engine", () => {
  const aiSettings = {
    ...googleSettings,
    engine: "ai",
    aiProvider: "openai",
    aiApiKey: "k",
    aiModel: "gpt-test",
    aiBaseUrl: "https://proxy.example/v1",
  };

  it("streams one chat request per block and assembles the chunks", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        // The protocol answer is one <译泽> block, chunked mid-tag.
        onChunk('<译泽 id="dt-0">Hola ');
        onChunk("mundo</译泽>");
        return { totalChunks: 2, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    expect(await bridge.translateBlocks(["Hello world"])).toEqual(["Hola mundo"]);
    const arg = core.streamChat.mock.calls[0][0] as any;
    expect(arg.provider).toBe("openai");
    expect(arg.apiKey).toBe("k");
    expect(arg.model).toBe("gpt-test");
    expect(arg.extra).toEqual({ baseURL: "https://proxy.example/v1" });
    // The extension protocol: the acknowledgement is an ASSISTANT turn and the
    // unit arrives wrapped in the <译泽> XML the system prompt asks the model to
    // answer — a bare user string made models answer "please provide the XML".
    expect(arg.messages.map((m: any) => m.role)).toEqual(["system", "assistant", "user"]);
    expect(arg.messages[0].content).toBe("SYS");
    expect(arg.messages[1].content).toBe("ACK");
    expect(arg.messages[2].content).toBe('<译泽 id="dt-0">Hello world</译泽>');
    expect(core.buildTranslationMessages).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Hello world", targetLanguageName: "English" })
    );
  });

  it("throws the formatted provider error when the stream reports one", async () => {
    const core = makeCore({
      streamChat: vi.fn(async () => ({ totalChunks: 0, streamError: { statusCode: 401 } })),
      formatAiError: vi.fn(() => ({ message: "Invalid or missing API key" })),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await expect(bridge.translateBlocks(["x"])).rejects.toThrow("Invalid or missing API key");
  });

  it("throws when the stream produced no chunks", async () => {
    const core = makeCore({ streamChat: vi.fn(async () => ({ totalChunks: 0, streamError: null })) });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await expect(bridge.translateBlocks(["x"])).rejects.toThrow(/No response from AI provider/);
  });

  it("omits extra when no base URL is configured", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => ({ ...aiSettings, aiBaseUrl: "" }) as any });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).extra).toEqual({});
  });
});

describe("createBridge — unconfigured AI provider (SPEC 2.1)", () => {
  const unconfigured = {
    ...googleSettings,
    engine: "ai",
    aiProvider: "",
    aiModel: "",
    aiBaseUrl: "",
  };

  it("throws the localized providerRequiredError and sends no request", async () => {
    const core = makeCore();
    const fetchImpl = vi.fn();
    const aiFetch = vi.fn();
    const bridge = createBridge({
      core,
      fetchImpl,
      getSettings: () => unconfigured as any,
      aiFetch,
      providerRequiredError: () => "Choose an AI provider in settings before translating.",
    });
    await expect(bridge.translateBlocks(["Hello"])).rejects.toThrow(
      "Choose an AI provider in settings before translating."
    );
    expect(core.streamChat).not.toHaveBeenCalled();
    expect(core.translateGoogle).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(aiFetch).not.toHaveBeenCalled();
  });

  it("falls back to the English source string when the host injects no message", async () => {
    const core = makeCore();
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => unconfigured as any });
    await expect(bridge.translateBlocks(["x"])).rejects.toThrow(
      "Choose an AI provider in settings before translating."
    );
    expect(core.streamChat).not.toHaveBeenCalled();
  });

  it("never invents an OpenAI provider for an empty id", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => unconfigured as any });
    await expect(bridge.translateBlocks(["x"])).rejects.toThrow();
    expect(core.streamChat).not.toHaveBeenCalledWith(expect.objectContaining({ provider: "openai" }));
  });

  it("leaves the Google engine untouched", async () => {
    const core = makeCore();
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...unconfigured, engine: "google" }) as any,
    });
    expect(await bridge.translateBlocks(["hi"])).toEqual(["T:hi"]);
  });
});

describe("createRequestUrlFetch — json()", () => {
  it("parses the text body into an object", async () => {
    const fetchImpl = createRequestUrlFetch((async () => ({ status: 200, text: '{"a":1}' })) as any);
    const res = await fetchImpl("https://example.com/x", {});
    expect(await res.json()).toEqual({ a: 1 });
  });

  it("rejects when the body is not JSON", async () => {
    const fetchImpl = createRequestUrlFetch((async () => ({ status: 200, text: "<html>" })) as any);
    const res = await fetchImpl("https://example.com/x", {});
    await expect(res.json()).rejects.toThrow();
  });
});

describe("createBridge — models.dev store", () => {
  const aiSettings = {
    ...googleSettings,
    engine: "ai",
    aiProvider: "openai",
    aiModel: "gpt-test",
    aiBaseUrl: "",
  };

  it("forwards the store to core.streamChat so catalogue-only providers resolve their endpoint", async () => {
    const store = { getProvidersData: vi.fn(async () => ({})) };
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      getStore: () => store,
    });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).store).toBe(store);
  });

  it("passes null when no store is configured (unchanged legacy behaviour)", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).store).toBeNull();
  });

  it("forwards the host transport to core.streamChat (renderer fetch is CORS-bound)", async () => {
    const aiFetch = vi.fn();
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      aiFetch,
    });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).fetch).toBe(aiFetch);
  });
});

describe("createResponseFetch — requestUrl behind a real Response", () => {
  it("returns a Response the AI SDK can read (status, text, content-type)", async () => {
    const requestUrl = vi.fn(async () => ({
      status: 200,
      headers: { "content-type": "text/event-stream" },
      text: "data: hi\n\n",
    }));
    const aiFetch = createResponseFetch(requestUrl as any);
    const res = await aiFetch("https://api.example.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer k" },
      body: "{}",
    });
    expect(requestUrl).toHaveBeenCalledWith({
      url: "https://api.example.com/v1/chat/completions",
      method: "POST",
      headers: { Authorization: "Bearer k" },
      body: "{}",
      throw: false,
    });
    expect(res).toBeInstanceOf(Response);
    expect(res.status).toBe(200);
    expect(res.ok).toBe(true);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(await res.text()).toBe("data: hi\n\n");
  });

  it("keeps error statuses readable so the SDK can surface the API message", async () => {
    const aiFetch = createResponseFetch((async () => ({
      status: 401,
      headers: { "content-type": "application/json" },
      text: '{"error":{"message":"Incorrect API key provided"}}',
    })) as any);
    const res = await aiFetch("https://api.example.com/v1/chat/completions", {});
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("Incorrect API key");
  });

  it("does not put a body on 204 responses", async () => {
    const aiFetch = createResponseFetch((async () => ({ status: 204, headers: {}, text: "" })) as any);
    const res = await aiFetch("https://api.example.com/x", {});
    expect(res.status).toBe(204);
  });

  it("propagates transport rejections", async () => {
    const aiFetch = createResponseFetch((async () => {
      throw new Error("net::ERR_NAME_NOT_RESOLVED");
    }) as any);
    await expect(aiFetch("https://api.example.com/x", {})).rejects.toThrow("net::ERR_NAME_NOT_RESOLVED");
  });
});

describe("createBridge — reasoning effort", () => {
  const aiSettings = {
    ...googleSettings,
    engine: "ai",
    aiProvider: "openai",
    aiModel: "gpt-5",
    aiBaseUrl: "",
  };

  it("forwards the resolved reasoning depth to core.streamChat", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      resolveReasoningDepth: () => "minimal",
    });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).reasoningDepth).toBe("minimal");
  });

  it("never leaks the lowest sentinel to the core when no resolver is injected", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...aiSettings, aiReasoningDepth: LOWEST_REASONING }) as any,
    });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).reasoningDepth).toBe("");
  });

  it("passes an explicit level through unchanged without a resolver", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("OK"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...aiSettings, aiReasoningDepth: "high" }) as any,
    });
    await bridge.translateBlocks(["x"]);
    expect((core.streamChat.mock.calls[0][0] as any).reasoningDepth).toBe("high");
  });
});

describe("createBridge — translateTexts (whole notes)", () => {
  it("marks a missing Google batch entry as failed but keeps the others", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => [sourceArray[0]].map((t: string) => `T:${t}`)),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => googleSettings as any });
    const results = await bridge.translateTexts(["a", "b"]);
    expect(results[0]).toEqual({ ok: true, text: "T:a" });
    expect(results[1].ok).toBe(false);
    expect(results[1].error).toMatch(/fewer translations/);
  });

  it("keeps a successful paragraph when a later AI request fails", async () => {
    let call = 0;
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        call += 1;
        if (call === 2) return { totalChunks: 0, streamError: { statusCode: 500 } };
        onChunk(tagged("ok"));
        return { totalChunks: 1, streamError: null };
      }),
      formatAiError: vi.fn(() => ({ message: "provider failed" })),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
    };
    // A one-char budget forces one request per block, so the "later request"
    // failure lands on block two (packing is covered in the packing suite).
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      getModelLimits: () => ({ output: 1 }),
    });
    const results = await bridge.translateTexts(["one", "two", "three"]);
    expect(results.map((result) => result.ok)).toEqual([true, false, true]);
    expect(results[1].error).toBe("provider failed");
  });

  it("gives every AI unit its own <译泽 id> and strips a chatty preamble", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        const id = String(messages[2].content).match(/^<译泽 id="([^"]+)">/)?.[1] ?? "";
        // DeepSeek/GLM behaviour seen in the 2026-12-29 incident: an acknowledgement
        // sentence before the XML answer.
        onChunk(`我明白了。请把文本给我。\n\n${tagged(`译:${id}`, id)}`);
        return { totalChunks: 1, streamError: null };
      }),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
    };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["first", "second"]);
    expect(results.map((result) => result.text)).toEqual(["译:dt-0", "译:dt-1"]);
  });

  it("fails a unit whose reply asks for the XML instead of translating", async () => {
    // The incident: the model answered "请提供需要翻译的 XML 内容。" because it was
    // sent bare text (no <译泽> block, ack as a user turn). That sentence was
    // saved as the translation — and as the note's file name.
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk("请提供需要翻译的 XML 内容。");
        return { totalChunks: 1, streamError: null };
      }),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
    };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["Paragraph one."]);
    expect(results[0].ok).toBe(false);
    expect(results[0].text).toBe("Paragraph one.");
    expect(results[0].error).toMatch(/<译泽>/);
    expect(results[0].error).toContain("请提供需要翻译的 XML 内容。");
  });

  it("asks the model to preserve placeholder tokens", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("译文"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
    };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await bridge.translateTexts(["Hello ⟦DT:0⟧"], { preservePlaceholders: true });
    const messages = (core.streamChat.mock.calls[0][0] as any).messages;
    expect(messages[0].content).toContain("⟦DT:n⟧");
    expect(messages[0].content).not.toBe("SYS");
  });

  it("reports progress after each AI text", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk(tagged("ok"));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
    };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const progress: Array<[number, number]> = [];
    await bridge.translateTexts(["a", "b"], { onProgress: (done, total) => progress.push([done, total]) });
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});

describe("createBridge — glossary protection", () => {
  const glossary = [{ source: "neural network", target: "神经网络" }];

  it("protects a Google term and restores the exact target", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => sourceArray.map((text: string) => `T:${text}`)),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, glossary }) as any,
    });
    expect(await bridge.translateBlocks(["A neural network."])).toEqual(["T:A 神经网络."]);
    const sent = (core.translateGoogle.mock.calls[0][0] as any).sourceArray[0];
    expect(sent).toContain("⟦GT:0⟧");
    expect(sent).not.toContain("neural network");
  });

  it("injects the glossary into the AI system prompt and restores tokens", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        const unit = String(messages[2].content);
        expect(unit).toContain('<译泽 id="dt-0">');
        expect(unit).toContain("⟦GT:0⟧");
        const inner = unit.replace(/^<译泽[^>]*>/, "").replace(/<\/译泽>\s*$/, "");
        onChunk(tagged(`译:${inner}`));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const aiSettings = {
      ...googleSettings,
      engine: "ai",
      aiProvider: "openai",
      aiApiKey: "k",
      aiModel: "gpt-test",
      glossary,
    };
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    expect(await bridge.translateBlocks(["A neural network."])).toEqual(["译:A 神经网络."]);
    const system = (core.streamChat.mock.calls[0][0] as any).messages[0].content;
    expect(system).toContain("neural network => 神经网络");
  });
});

describe("createBridge — Google verbatim batch guard", () => {
  const zhSettings = { ...googleSettings, sourceLanguage: "auto", targetLanguage: "zh-CN" };

  it("keeps every unit in the batch and still translates the rest after a verbatim reply", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        // Multi-unit batches echo verbatim (one detection for the joined q);
        // single-unit auto-detection is correct: target-language text stays
        // verbatim, other languages translate.
        if (sourceArray.length > 1) return [...sourceArray];
        return sourceArray.map((text: string) =>
          /[\u4e00-\u9fff]/.test(text) ? text : `译:${text}`
        );
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const blocks = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "敏捷的棕色狐狸跳过了懒狗。"];
    const results = await bridge.translateTexts(blocks);
    expect(calls).toEqual([
      blocks,
      ["DualTran Test"],
      ["The quick brown fox jumps over the lazy dog."],
      ["敏捷的棕色狐狸跳过了懒狗。"],
    ]);
    expect(results.map((result) => result.ok)).toEqual([true, true, true]);
    expect(results[0].text).toBe("译:DualTran Test");
    expect(results[1].text).toBe("译:The quick brown fox jumps over the lazy dog.");
    expect(results[2]).toMatchObject({ text: "敏捷的棕色狐狸跳过了懒狗。", passthrough: true });
  });

  it("passes through a target-language-only batch without accepting the echo as a translation", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        return [...sourceArray];
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const blocks = ["这是中文段落。", "另一个中文段落。"];
    const results = await bridge.translateTexts(blocks);
    expect(calls[0]).toEqual(blocks);
    expect(results.every((result) => result.ok && result.passthrough)).toBe(true);
    expect(results.map((result) => result.text)).toEqual(blocks);
    expect(bridge.lastGoogleStats?.requests).toBeGreaterThan(0);
  });

  it("does not skip Japanese text (kanji alone is not Chinese)", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        return sourceArray.map((text: string) => `译:${text}`);
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const results = await bridge.translateTexts(["これは日本語の文章です。", "東京都の天気予報"]);
    expect(calls).toEqual([["これは日本語の文章です。", "東京都の天気予報"]]);
    expect(results.map((result) => result.text)).toEqual(["译:これは日本語の文章です。", "译:東京都の天気予報"]);
  });

  it("does not skip Simplified text when the target is Traditional Chinese", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        return sourceArray.map((text: string) => `译:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "zh-TW" }) as any,
    });
    await bridge.translateTexts(["这个问题我们会讨论。"]);
    expect(calls).toEqual([["这个问题我们会讨论。"]]);
  });

  it("does not accept a verbatim whole-batch reply and retries each unit on its own", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        // The real endpoint auto-detects one language for the joined q and
        // echoes the whole batch when that detection equals the target.
        if (sourceArray.length > 1) return [...sourceArray];
        return sourceArray.map((text: string) => `译:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "en" }) as any,
    });
    const results = await bridge.translateTexts(["Bonjour le monde.", "Hola amigo."]);
    expect(calls.map((call) => call.length)).toEqual([2, 1, 1]);
    expect(calls[1]).toEqual(["Bonjour le monde."]);
    expect(calls[2]).toEqual(["Hola amigo."]);
    expect(results.map((result) => result.text)).toEqual(["译:Bonjour le monde.", "译:Hola amigo."]);
    expect(results.every((result) => result.ok && !result.passthrough)).toBe(true);
  });

  it("marks a unit that is still verbatim after the per-unit retry as passthrough, not a translation", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        if (sourceArray.length > 1) return [...sourceArray];
        return sourceArray.map((text: string) => (text === "Hello world." ? text : `译:${text}`));
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "en" }) as any,
    });
    const results = await bridge.translateTexts(["Hello world.", "Bonjour le monde."]);
    expect(results[0]).toMatchObject({ ok: true, text: "Hello world.", passthrough: true });
    expect(results[1]).toMatchObject({ ok: true, text: "译:Bonjour le monde." });
    expect(results[1].passthrough).toBeUndefined();
  });

  it("flags a single-unit verbatim reply as passthrough so it is never stored as a translation", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => [...sourceArray]),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "en" }) as any,
    });
    const results = await bridge.translateTexts(["Hello world."]);
    expect(results[0]).toMatchObject({ ok: true, text: "Hello world.", passthrough: true });
  });

  it("reports per-unit fallback failures instead of accepting the verbatim reply", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        if (sourceArray.length > 1) return [...sourceArray];
        throw new Error("Google translation failed: HTTP 429");
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "en" }) as any,
      googleRetry: { baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {} },
    });
    const results = await bridge.translateTexts(["Bonjour le monde.", "Hola amigo."]);
    expect(results.every((result) => !result.ok)).toBe(true);
    expect(results.every((result) => /HTTP 429/.test(result.error || ""))).toBe(true);
  });

  it("translateBlocks (selection / whole note / batch callers) returns the real translations", async () => {
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        if (sourceArray.length > 1) return [...sourceArray];
        return sourceArray.map((text: string) => `译:${text}`);
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => ({ ...googleSettings, targetLanguage: "en" }) as any,
    });
    expect(await bridge.translateBlocks(["Bonjour le monde.", "Hola amigo."])).toEqual([
      "译:Bonjour le monde.",
      "译:Hola amigo.",
    ]);
  });

  it("keeps abort semantics for target-language units (never an ok passthrough after cancel)", async () => {
    const controller = new AbortController();
    controller.abort();
    const core = makeCore();
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const results = await bridge.translateTexts(["这是中文段落。"], { signal: controller.signal });
    expect(results.every((result) => !result.ok && result.error === "Cancelled")).toBe(true);
    expect(core.translateGoogle).not.toHaveBeenCalled();
    expect(bridge.lastGoogleStats?.aborted).toBe(true);
  });

  it.each([
    ["zh-TW", ["电话", "我的电话坏了。"]],
    ["zh-TW", ["电脑", "身体", "医院"]],
    ["zh-TW", ["飞机", "时间", "头发", "面条"]],
    ["zh-CN", ["電話", "我的電話壞了。"]],
    ["zh-CN", ["電腦", "身體", "醫院"]],
    ["zh-CN", ["飛機", "時間", "頭髮", "麵條"]],
  ])(
    "never skips a Simplified/Traditional conversion for %s: %j",
    async (targetLanguage, blocks) => {
      const calls: string[][] = [];
      const core = makeCore({
        translateGoogle: vi.fn(async ({ sourceArray }: any) => {
          calls.push([...sourceArray]);
          return sourceArray.map((text: string) => `译:${text}`);
        }),
      });
      const bridge = createBridge({
        core,
        fetchImpl: null,
        getSettings: () => ({ ...googleSettings, sourceLanguage: "auto", targetLanguage }) as any,
      });
      const results = await bridge.translateTexts(blocks);
      expect(calls).toEqual([blocks]);
      expect(results.map((result) => result.ok)).toEqual(blocks.map(() => true));
      expect(results.map((result) => result.text)).toEqual(blocks.map((text) => `译:${text}`));
      expect(results.some((result) => result.passthrough)).toBe(false);
    }
  );

  it("keeps a pure English batch as one request with real translations", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        return sourceArray.map((text: string) => `译:${text}`);
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const blocks = ["DualTran Test", "The quick brown fox jumps over the lazy dog."];
    const results = await bridge.translateTexts(blocks);
    expect(calls).toEqual([blocks]);
    expect(results.every((result) => result.ok && !result.passthrough)).toBe(true);
    expect(results.map((result) => result.text)).toEqual(blocks.map((text) => `译:${text}`));
  });

  it("keeps an English + short Chinese batch translating the English after a verbatim reply", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      translateGoogle: vi.fn(async ({ sourceArray }: any) => {
        calls.push([...sourceArray]);
        if (sourceArray.length > 1) return [...sourceArray];
        return sourceArray.map((text: string) => (text === "你好" ? text : `译:${text}`));
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => zhSettings as any });
    const blocks = ["DualTran Test", "The quick brown fox jumps over the lazy dog.", "你好"];
    const results = await bridge.translateTexts(blocks);
    expect(calls).toEqual([blocks, ["DualTran Test"], ["The quick brown fox jumps over the lazy dog."], ["你好"]]);
    expect(results[0]).toMatchObject({ ok: true, text: "译:DualTran Test" });
    expect(results[0].passthrough).toBeUndefined();
    expect(results[1]).toMatchObject({ ok: true, text: "译:The quick brown fox jumps over the lazy dog." });
    expect(results[1].passthrough).toBeUndefined();
    expect(results[2]).toMatchObject({ ok: true, text: "你好", passthrough: true });
  });
});

describe("createBridge — AI request packing (plan 177)", () => {
  const aiSettings = {
    ...googleSettings,
    engine: "ai",
    aiProvider: "openai",
    aiApiKey: "k",
    aiModel: "gpt-test",
  };

  const idsIn = (content: string): string[] =>
    [...String(content).matchAll(/<译泽\s+id="([^"]+)">/g)].map((match) => match[1]);

  /** Deterministic protocol answer: one <译泽 id> block per requested unit. */
  const answerAll = (content: string) =>
    [...String(content).matchAll(/<译泽\s+id="([^"]+)">([\s\S]*?)<\/译泽>/g)]
      .map((match) => `<译泽 id="${match[1]}">译:${match[1]}</译泽>`)
      .join("\n");

  it("sends several short blocks as ONE request with one <译泽> block each", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk(answerAll(messages[2].content));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["first", "second", "third"]);
    expect(core.streamChat).toHaveBeenCalledTimes(1);
    const messages = (core.streamChat.mock.calls[0][0] as any).messages;
    expect(messages.map((message: any) => message.role)).toEqual(["system", "assistant", "user"]);
    expect(messages[2].content).toBe(
      '<译泽 id="dt-0">first</译泽>\n<译泽 id="dt-1">second</译泽>\n<译泽 id="dt-2">third</译泽>'
    );
    expect(messages[0].content).toContain("several <译泽> blocks");
    expect(results.map((result) => result.text)).toEqual(["译:dt-0", "译:dt-1", "译:dt-2"]);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it("keeps the single-block request byte-identical (no multi-block instruction)", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk('<译泽 id="dt-0">Hola</译泽>');
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await bridge.translateTexts(["Hello"]);
    const messages = (core.streamChat.mock.calls[0][0] as any).messages;
    expect(messages[0].content).not.toContain("several <译泽> blocks");
    expect(messages[2].content).toBe('<译泽 id="dt-0">Hello</译泽>');
  });

  it("splits at the model output limit: 6 × 2000-char blocks with output 4096 → 2 requests of 3", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk(answerAll(messages[2].content));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      getModelLimits: () => ({ output: 4096 }),
    });
    const blocks = Array.from({ length: 6 }, () => "x".repeat(2000));
    const results = await bridge.translateTexts(blocks);
    expect(core.streamChat).toHaveBeenCalledTimes(2);
    expect(idsIn((core.streamChat.mock.calls[0][0] as any).messages[2].content)).toEqual([
      "dt-0",
      "dt-1",
      "dt-2",
    ]);
    expect(idsIn((core.streamChat.mock.calls[1][0] as any).messages[2].content)).toEqual([
      "dt-3",
      "dt-4",
      "dt-5",
    ]);
    expect(results.every((result) => result.ok)).toBe(true);
    expect(results.map((result) => result.text)).toEqual(blocks.map((_, index) => `译:dt-${index}`));
  });

  it("uses the model limit: the same 6 blocks fit one request on a 16k-output model", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk(answerAll(messages[2].content));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({
      core,
      fetchImpl: null,
      getSettings: () => aiSettings as any,
      getModelLimits: () => ({ output: 16384, context: 200000 }),
    });
    await bridge.translateTexts(Array.from({ length: 6 }, () => "x".repeat(2000)));
    expect(core.streamChat).toHaveBeenCalledTimes(1);
  });

  it("uses the fallback budget when no model limit is provided", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk(answerAll(messages[2].content));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    await bridge.translateTexts(Array.from({ length: 6 }, () => "x".repeat(2000)));
    expect(core.streamChat).toHaveBeenCalledTimes(2);
  });

  it("retries only the missing ids once when the reply truncates mid-way", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        const ids = idsIn(messages[2].content);
        calls.push(ids);
        if (calls.length === 1) {
          onChunk('<译泽 id="dt-0">A</译泽>\n<译泽 id="dt-1">B</译泽>\n<译泽 id="dt-2">C');
        } else {
          onChunk(ids.map((id) => `<译泽 id="${id}">R:${id}</译泽>`).join("\n"));
        }
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b", "c"]);
    expect(calls).toEqual([["dt-0", "dt-1", "dt-2"], ["dt-2"]]);
    expect(results.map((result) => result.text)).toEqual(["A", "B", "R:dt-2"]);
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it("fails only the still-missing unit after the single retry", async () => {
    const calls: string[][] = [];
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        const ids = idsIn(messages[2].content);
        calls.push(ids);
        if (calls.length === 1) {
          onChunk('<译泽 id="dt-0">A</译泽>\n<译泽 id="dt-1">B</译泽>');
        } else {
          // Two blocks, neither with the requested id: still missing after retry.
          onChunk('<译泽 id="zz-0">wrong</译泽>\n<译泽 id="zz-1">wrong</译泽>');
        }
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b", "c"]);
    expect(calls).toEqual([["dt-0", "dt-1", "dt-2"], ["dt-2"]]);
    expect(results[0]).toMatchObject({ ok: true, text: "A" });
    expect(results[1]).toMatchObject({ ok: true, text: "B" });
    expect(results[2].ok).toBe(false);
    expect(results[2].text).toBe("c");
    expect(results[2].error).toContain("dt-2");
    expect(results[2].error).toContain("<译泽>");
  });

  it("treats an empty block as missing: retries it once, then fails it", async () => {
    let calls = 0;
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        calls += 1;
        const ids = idsIn(messages[2].content);
        onChunk(
          ids.map((id) => `<译泽 id="${id}">${id === "dt-1" ? "   " : `译:${id}`}</译泽>`).join("\n")
        );
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b"]);
    expect(calls).toBe(2);
    expect(results[0]).toMatchObject({ ok: true, text: "译:dt-0" });
    expect(results[1].ok).toBe(false);
    expect(results[1].error).toContain("empty");
  });

  it("maps blocks by position when the model rewrote every id", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        onChunk('<译泽 id="0">甲</译泽>\n<译泽 id="1">乙</译泽>');
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b"]);
    expect(results.map((result) => result.text)).toEqual(["甲", "乙"]);
  });

  it("does not retry a refusal (0 blocks): the whole pack fails loudly", async () => {
    let calls = 0;
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk }: any) => {
        calls += 1;
        onChunk("请提供需要翻译的 XML 内容。");
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b"]);
    expect(calls).toBe(1);
    expect(results.every((result) => !result.ok)).toBe(true);
    expect(results[0].error).toContain("请提供需要翻译的 XML 内容。");
    expect(results[1].text).toBe("b");
  });

  it("does not retry a transport failure and fails every block of the pack with the provider message", async () => {
    const core = makeCore({
      streamChat: vi.fn(async () => ({ totalChunks: 0, streamError: { statusCode: 500 } })),
      formatAiError: vi.fn(() => ({ message: "provider failed" })),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b"]);
    expect(core.streamChat).toHaveBeenCalledTimes(1);
    expect(results.every((result) => !result.ok && result.error === "provider failed")).toBe(true);
  });

  it("aborts the in-flight request via signal and reports Cancelled for the rest", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const core = makeCore({
      streamChat: vi.fn(async ({ onChunk, signal }: any) => {
        seenSignal = signal;
        onChunk('<译泽 id="dt-0">A</译泽>');
        controller.abort();
        onChunk('<译泽 id="dt-1">B');
        throw new Error("aborted");
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const results = await bridge.translateTexts(["a", "b", "c"], { signal: controller.signal });
    expect(seenSignal).toBe(controller.signal);
    expect(results[0]).toMatchObject({ ok: true, text: "A" });
    expect(results[1]).toMatchObject({ ok: false, error: "Cancelled" });
    expect(results[2]).toMatchObject({ ok: false, error: "Cancelled" });
    expect(core.streamChat).toHaveBeenCalledTimes(1);
  });

  it("emits per-block progress from one packed reply in unit order", async () => {
    const core = makeCore({
      streamChat: vi.fn(async ({ messages, onChunk }: any) => {
        onChunk(answerAll(messages[2].content));
        return { totalChunks: 1, streamError: null };
      }),
    });
    const bridge = createBridge({ core, fetchImpl: null, getSettings: () => aiSettings as any });
    const progress: Array<[number, number]> = [];
    await bridge.translateTexts(["a", "b"], {
      onProgress: (done, total) => progress.push([done, total]),
    });
    expect(progress).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });
});
