#!/usr/bin/env node
/**
 * DualTran feedback-channel validator (FEEDBACK SPEC 1.0.0).
 *
 * Usage:
 *   node validate-feedback.mjs <payload.json>
 *   cat payload.json | node validate-feedback.mjs
 *   node validate-feedback.mjs --self-test
 *
 * Every user-facing DualTran host emits the same JSON payload from its REAL
 * feedback module and this validator applies rules F1–F4. Keep the SHA256
 * identical in every repository (DualTran-manage/scripts/sync-feedback-kit.mjs
 * enforces it), exactly like the settings-conformance kit.
 *
 * The rule set is intentionally tiny and absolute:
 *   F1  an entry exists and is reachable in ≤2 user actions
 *   F2  the GitHub issue URL and the mailto fallback are well formed and carry
 *       pre-filled diagnostics; no secrets ever appear in either
 *   F3  every visible string comes from the locale catalogue (38 locales)
 *   F4  nothing is sent silently — the payload is a user-clickable link only
 */

export const FEEDBACK_SPEC_VERSION = "1.0.0";

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const HOST_RE = /^(DualTran-extension|dualtran-[a-z0-9-]+)$/;
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const ENTRY_KINDS = new Set(["settings", "command", "popup", "panel", "error-icon"]);
const FORBIDDEN = [
  /sk-[A-Za-z0-9_-]{8,}/,
  /api[_-]?key/i,
  /bearer\s+[a-z0-9]/i,
  /https?:\/\//i,
  /localhost|127\.0\.0\.1/i,
];

export class FeedbackError extends Error {
  constructor(message) {
    super(`[feedback] ${message}`);
    this.name = "FeedbackError";
  }
}

function collect(payload, errors) {
  const fail = (message) => errors.push(message);

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    fail("payload must be a JSON object");
    return;
  }
  if (payload.spec !== FEEDBACK_SPEC_VERSION) {
    fail(`spec is ${JSON.stringify(payload.spec)}, expected ${FEEDBACK_SPEC_VERSION}`);
  }
  const host = payload.host;
  if (typeof host !== "string" || !HOST_RE.test(host)) fail(`host is not a DualTran repo id: ${JSON.stringify(host)}`);
  const displayName = payload.displayName;
  if (typeof displayName !== "string" || !displayName.trim()) fail("displayName is empty");
  const version = payload.version;
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+/.test(version)) fail(`version is not semver-ish: ${JSON.stringify(version)}`);
  const repo = payload.repo;
  if (typeof repo !== "string" || !REPO_RE.test(repo)) fail(`repo is not owner/name: ${JSON.stringify(repo)}`);
  const email = payload.email;
  if (typeof email !== "string" || !EMAIL_RE.test(email)) fail(`email is invalid: ${JSON.stringify(email)}`);

  // ── F1: entry ────────────────────────────────────────────────
  const entries = payload.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    fail("entries must be a non-empty array (F1)");
  } else {
    for (const [index, entry] of entries.entries()) {
      if (!entry || typeof entry !== "object") {
        fail(`entries[${index}] is not an object`);
        continue;
      }
      if (!ENTRY_KINDS.has(entry.kind)) fail(`entries[${index}].kind is not a supported surface: ${JSON.stringify(entry.kind)}`);
      if (!Number.isInteger(entry.actions) || entry.actions < 1 || entry.actions > 2) {
        fail(`entries[${index}].actions must be 1 or 2 (F1, got ${JSON.stringify(entry.actions)})`);
      }
      if (typeof entry.label !== "string" || !entry.label.trim()) fail(`entries[${index}].label is empty`);
      if (typeof entry.labelKey !== "string" || !entry.labelKey.trim()) fail(`entries[${index}].labelKey is empty`);
    }
  }

  // ── F2: destinations ─────────────────────────────────────────
  const dest = payload.destinations;
  if (!dest || typeof dest !== "object") {
    fail("destinations is missing (F2)");
  } else {
    const issue = dest.issue;
    if (typeof issue !== "string") {
      fail("destinations.issue is missing");
    } else {
      const prefix = `https://github.com/${repo}/issues/new?`;
      if (!issue.startsWith(prefix)) fail(`destinations.issue must point at ${prefix.slice(0, -1)}`);
      if (issue.length > 1800) fail(`destinations.issue is ${issue.length} chars (max 1800)`);
      let parsed;
      try {
        parsed = new URL(issue);
      } catch {
        fail("destinations.issue is not a valid URL");
      }
      if (parsed) {
        if (parsed.hostname !== "github.com") fail("destinations.issue host is not github.com");
        if (parsed.pathname !== `/${repo}/issues/new`) fail(`destinations.issue path is ${parsed.pathname}`);
        const formShape = payload.issueShape === "form";
        const title = parsed.searchParams.get("title") || "";
        const body = parsed.searchParams.get("body") || "";
        if (formShape) {
          // GitHub issue forms take their prefill field-by-field: template + ids.
          if (!(parsed.searchParams.get("template") || "").trim()) {
            fail("form-shaped issue URL has no template= parameter");
          }
          if (version && ![...parsed.searchParams.values()].includes(version)) {
            fail("form-shaped issue URL does not carry the DualTran version in a field");
          }
          if (![...parsed.searchParams.keys()].some((key) => /os|platform|browser/i.test(key))) {
            fail("form-shaped issue URL has no platform/browser field");
          }
        } else {
          if (!title.trim()) fail("destinations.issue has no title prefill");
          if (!body.trim()) fail("destinations.issue has no body prefill");
          if (displayName && !body.includes(displayName)) fail("issue body does not name the host");
          if (version && !body.includes(version)) fail("issue body does not carry the DualTran version");
          if (!/platform/i.test(body)) fail("issue body has no platform line");
        }
        for (const pattern of FORBIDDEN) {
          if (pattern.test(title) || pattern.test(body)) fail(`issue prefill matches a forbidden pattern ${pattern}`);
          if (formShape) {
            for (const value of parsed.searchParams.values()) {
              if (pattern.test(value)) fail(`issue form field matches a forbidden pattern ${pattern}`);
            }
          }
        }
      }
    }

    const mailto = dest.mailto;
    if (typeof mailto !== "string") {
      fail("destinations.mailto is missing (no-GitHub fallback)");
    } else {
      const mailPrefix = `mailto:${email}?`;
      if (!mailto.startsWith(mailPrefix)) fail(`destinations.mailto must start with ${mailPrefix}`);
      let parsed;
      try {
        parsed = new URL(mailto);
      } catch {
        fail("destinations.mailto is not a valid URL");
      }
      if (parsed) {
        const subject = parsed.searchParams.get("subject") || "";
        const body = parsed.searchParams.get("body") || "";
        if (!subject.trim()) fail("mailto has no subject prefill");
        if (!body.trim()) fail("mailto has no body prefill");
        if (version && !subject.includes(version)) fail("mailto subject does not carry the DualTran version");
        for (const pattern of FORBIDDEN) {
          if (pattern.test(subject) || pattern.test(body)) fail(`mailto prefill matches a forbidden pattern ${pattern}`);
        }
      }
    }
  }

  // ── F3: i18n ─────────────────────────────────────────────────
  const i18n = payload.i18n;
  if (!i18n || typeof i18n !== "object") {
    fail("i18n is missing (F3)");
  } else {
    const limits = Array.isArray(payload.platformLimits) ? payload.platformLimits : [];
    const localeLimit = limits.find((limit) => limit && limit.rule === "F3" && Number.isInteger(limit.localeCount));
    const floor = localeLimit ? localeLimit.localeCount : 38;
    if (!Number.isInteger(i18n.localeCount) || i18n.localeCount < floor) {
      fail(`i18n.localeCount is ${JSON.stringify(i18n.localeCount)}, floor is ${floor} (F3)`);
    }
    const keys = i18n.keys;
    if (!Array.isArray(keys) || keys.length === 0) {
      fail("i18n.keys is empty (F3)");
    } else {
      const labelKey = typeof i18n.labelKey === "string" && i18n.labelKey ? i18n.labelKey : "btnFeedback";
      const introKey = typeof i18n.introKey === "string" && i18n.introKey ? i18n.introKey : "feedbackIntro";
      for (const key of [labelKey, introKey]) {
        if (!keys.includes(key)) fail(`i18n.keys is missing ${key} (F3)`);
      }
      for (const [index, entry] of (Array.isArray(entries) ? entries : []).entries()) {
        if (entry && typeof entry.labelKey === "string" && entry.labelKey && !keys.includes(entry.labelKey)) {
          fail(`entries[${index}].labelKey ${entry.labelKey} is not in i18n.keys (F3)`);
        }
      }
    }
    if (!Array.isArray(i18n.missing) || i18n.missing.length !== 0) {
      fail(`i18n.missing must be an empty array, got ${JSON.stringify(i18n.missing)} (F3)`);
    }
  }

  // ── F4: user-initiated only ──────────────────────────────────
  if (payload.silent !== false) {
    fail("payload.silent must be false: the channel only opens after an explicit click (F4)");
  }
  if (payload.destinations && typeof payload.destinations === "object") {
    const extra = Object.keys(payload.destinations).filter((key) => key !== "issue" && key !== "mailto");
    if (extra.length) fail(`destinations has unsupported channels: ${extra.join(", ")} (F4)`);
  }
}

export function validateFeedback(payload) {
  const errors = [];
  collect(payload, errors);
  if (errors.length) throw new FeedbackError(errors.join("\n - "));
  return {
    host: payload.host,
    entries: payload.entries.length,
    locales: payload.i18n.localeCount,
    issueLength: payload.destinations.issue.length,
  };
}

/** A payload that must pass — the base every negative control mutates. */
export function validFixture() {
  const repo = "seigwen/dualtran-obsidian";
  const body = [
    "### What happened",
    "<!-- Describe the problem here -->",
    "",
    "### Diagnostics",
    "- Host: Obsidian 1.5.3",
    "- DualTran: 0.4.3",
    "- Platform: Linux x86_64",
  ].join("\n");
  const issue = `https://github.com/${repo}/issues/new?title=${encodeURIComponent("[Obsidian] Bug report")}&body=${encodeURIComponent(body)}`;
  const mailto = `mailto:seigwen@gmail.com?subject=${encodeURIComponent("[DualTran for Obsidian 0.4.3] Feedback")}&body=${encodeURIComponent(body)}`;
  return {
    spec: FEEDBACK_SPEC_VERSION,
    host: "dualtran-obsidian",
    displayName: "Obsidian",
    repo,
    email: "seigwen@gmail.com",
    version: "0.4.3",
    entries: [{ kind: "settings", label: "Report a problem", labelKey: "btnFeedback", actions: 2 }],
    destinations: { issue, mailto },
    i18n: { localeCount: 38, keys: ["btnFeedback", "feedbackIntro"], missing: [] },
    platformLimits: [],
    silent: false,
  };
}

/**
 * Negative controls: a validator that cannot fail is worse than no validator.
 * Every mutation below must be rejected.
 */
export function feedbackSelfTest() {
  const cases = [
    ["missing entry", (p) => { p.entries = []; }],
    ["entry too far away", (p) => { p.entries[0].actions = 3; }],
    ["wrong repository", (p) => {
      p.destinations.issue = p.destinations.issue.replace("dualtran-obsidian", "dualtran-vscode");
    }],
    ["wrong support address", (p) => {
      p.destinations.mailto = p.destinations.mailto.replace("seigwen@gmail.com", "someone@example.com");
    }],
    ["secret in diagnostics", (p) => {
      const body = "### Diagnostics\n- Host: Obsidian 1.5.3\n- DualTran: 0.4.3\n- Platform: Linux\n- Key: sk-live-1234567890";
      p.destinations.issue = `https://github.com/${p.repo}/issues/new?title=${encodeURIComponent("[Obsidian] Bug report")}&body=${encodeURIComponent(body)}`;
    }],
    ["missing locale keys", (p) => { p.i18n.missing = ["btnFeedback"]; }],
  ];
  const missed = [];
  for (const [name, mutate] of cases) {
    const payload = structuredClone(validFixture());
    mutate(payload);
    try {
      validateFeedback(payload);
      missed.push(name);
    } catch {
      // expected
    }
  }
  if (missed.length) {
    throw new FeedbackError(`self-test missed negative controls: ${missed.join(", ")}`);
  }
  return cases.length;
}

// ── CLI ──────────────────────────────────────────────────────
const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const args = process.argv.slice(2);
  try {
    if (args.includes("--self-test")) {
      const count = feedbackSelfTest();
      console.log(`feedback self-test: ${count} negative controls caught`);
    } else {
      const file = args.find((arg) => !arg.startsWith("--"));
      let raw = "";
      if (file) {
        raw = (await import("node:fs")).readFileSync(file, "utf8");
      } else {
        raw = await new Promise((resolve) => {
          let buffer = "";
          process.stdin.setEncoding("utf8");
          process.stdin.on("data", (chunk) => (buffer += chunk));
          process.stdin.on("end", () => resolve(buffer));
        });
      }
      const summary = validateFeedback(JSON.parse(raw));
      console.log(`feedback ok: ${summary.host} · ${summary.entries} entry · ${summary.locales} locales · issue URL ${summary.issueLength} chars`);
    }
  } catch (error) {
    console.error(error.message || error);
    process.exit(1);
  }
}
