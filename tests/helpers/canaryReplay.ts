/**
 * Offline replay helper for scripts/google-canary.mjs tests.
 *
 * Mirrors the replay fetch in tests/integration/googleContract.test.ts: a
 * request matches a recorded fixture by exact sl/tl/q; an unrecorded request
 * throws `contract gap: <signature>` instead of falling back to a mock.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_DIR = path.resolve(HERE, "../fixtures/google-contract");

export interface CanaryContractFixture {
  formatVersion: number;
  id: string;
  category: string;
  description: string;
  request: {
    method: string;
    url: string;
    params: { client: string; sl: string; tl: string; dt?: string };
    units: string[];
    q: string;
    body?: string;
  };
  response: {
    status: number;
    statusText: string;
    headers: Record<string, string>;
    body: string;
  };
  captured: { at: string; node: string; egress?: string; note: string };
}

export interface CanaryFetchResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export function loadContractFixtures(): CanaryContractFixture[] {
  return fs
    .readdirSync(CONTRACT_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, name), "utf8")) as CanaryContractFixture)
    .filter((fixture) => fixture.formatVersion === 2);
}

export function createReplayFetch(
  fixtures: CanaryContractFixture[],
  mutate?: (fixture: CanaryContractFixture) => string | undefined
): {
  fetchImpl: (url: string, init?: { body?: string }) => Promise<CanaryFetchResponse>;
  hits: string[];
} {
  const hits: string[] = [];
  const fetchImpl = async (
    url: string,
    init?: { body?: string }
  ): Promise<CanaryFetchResponse> => {
    const parsed = new URL(url);
    const sl = parsed.searchParams.get("sl") ?? "";
    const tl = parsed.searchParams.get("tl") ?? "";
    const form = new URLSearchParams(init?.body || "");
    const bodyQ = form.getAll("q");
    const q = bodyQ.length > 0 ? bodyQ.join("\n\n\n") : parsed.searchParams.get("q") ?? "";
    const fixture = fixtures.find(
      (item) => item.request.params.sl === sl && item.request.params.tl === tl && item.request.q === q
    );
    if (!fixture) {
      throw new Error(`contract gap: sl=${sl}&tl=${tl}&units=${q.split("\n\n\n").length}&q=${q.slice(0, 60)}`);
    }
    hits.push(fixture.id);
    const body = (mutate ? mutate(fixture) : undefined) ?? fixture.response.body;
    return {
      ok: fixture.response.status >= 200 && fixture.response.status < 300,
      status: fixture.response.status,
      statusText: fixture.response.statusText,
      text: async () => body,
      json: async () => JSON.parse(body) as unknown,
    };
  };
  return { fetchImpl, hits };
}
