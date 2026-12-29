/**
 * models-dev-fixture.mjs — deterministic models.dev catalogue for the E2E.
 *
 * The mitm proxy answers `https://models.dev/api.json` with this payload so the
 * catalogue path is testable offline. It carries 12 providers (> 10, the core
 * store's cache-validity gate) plus one marker provider (`e2e-fresh`) that only
 * exists in the *fetched* catalogue — a stale device cache seeded with
 * `E2E_STALE_PROVIDER` instead lets a test observe the background refresh.
 */

export const E2E_FRESH_PROVIDER = {
  id: "e2e-fresh",
  name: "Zephyr Fresh E2E",
  api: "https://api.e2e-fresh.example/v1",
  models: {
    "e2e-fresh-chat": { id: "e2e-fresh-chat", name: "E2E Fresh Chat" },
  },
};

export const E2E_STALE_PROVIDER = {
  id: "e2e-stale",
  name: "Zephyr Stale E2E",
  api: "https://api.e2e-stale.example/v1",
  models: {
    "e2e-stale-chat": { id: "e2e-stale-chat", name: "E2E Stale Chat" },
  },
};

const BASE_PROVIDERS = [
  ["aurora-labs", "Aurora Labs"],
  ["bluebird-ai", "Bluebird AI"],
  ["cedar-compute", "Cedar Compute"],
  ["driftwood-models", "Driftwood Models"],
  ["ember-ai", "Ember Intelligence"],
  ["fjord-ai", "Fjord AI"],
  ["granite-inference", "Granite Inference"],
  ["harbor-labs", "Harbor Labs"],
  ["indigo-ai", "Indigo AI"],
  ["juniper-models", "Juniper Models"],
  ["kestrel-ai", "Kestrel AI"],
  ["lumen-ai", "Lumen AI"],
];

function provider([id, name]) {
  return {
    id,
    name,
    api: `https://api.${id}.example/v1`,
    models: { [`${id}-chat`]: { id: `${id}-chat`, name: `${name} Chat` } },
  };
}

/** The payload the proxy serves for models.dev/api.json (fresh catalogue). */
export function buildModelsDevFixture({ provider: extra = null } = {}) {
  const out = {};
  for (const entry of BASE_PROVIDERS) {
    const def = provider(entry);
    out[def.id] = def;
  }
  out[E2E_FRESH_PROVIDER.id] = E2E_FRESH_PROVIDER;
  if (extra) out[extra.id] = extra;
  return out;
}
