/**
 * noteGenerator.mjs — seeded, pure, test-only Markdown structure generator
 * (171 W7 / DUAA-107).
 *
 * Shared by vitest (through the typed `noteGenerator.ts` re-export) and by
 * `e2e/matrix.mjs` (plain node ESM imports this file directly). No product
 * imports, no I/O, deterministic for a given seed.
 *
 * The notes exercise the Markdown structures that produced the DUAA-101/102
 * escape defect: empty `>` lines inside callouts, whitespace-only quote lines,
 * empty quote blocks, empty table cells and empty footnote definitions all
 * turn into blank/whitespace-only plan units. Those units must never enter an
 * engine request (see tests/unit/blankUnits.test.ts and the matrix cells).
 */

export const STRUCTURE_BLOCK_KINDS = [
  "frontmatter",
  "heading",
  "paragraph",
  "callout-blank",
  "blank-quote",
  "whitespace-quote",
  "empty-quote",
  "whitespace-line",
  "empty-paragraph",
  "task-list",
  "footnote",
  "math",
  "nested-blockquote",
  "table",
  "code-fence",
  "mixed-language",
  "protection-markers",
];

/** Small deterministic PRNG (mulberry32); never uses Math.random. */
export function createRng(seed) {
  let state = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}

function shuffle(rng, list) {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    [copy[index], copy[swap]] = [copy[swap], copy[index]];
  }
  return copy;
}

const NOUNS = ["river", "lantern", "garden", "harbor", "orchard", "library", "bridge", "meadow"];
const VERBS = ["gathers", "keeps", "follows", "remembers", "watches", "carries", "crosses"];
const ADJECTIVES = ["quiet", "amber", "distant", "patient", "bright", "narrow", "steady"];

function en(rng, id, tag) {
  return `Structure ${id} ${tag}: the ${pick(rng, ADJECTIVES)} ${pick(rng, NOUNS)} ${pick(rng, VERBS)} another ${pick(rng, NOUNS)} before evening.`;
}

function zh(id, tag) {
  return `结构笔记 ${id} ${tag}：这是结构回归用的中文句子。`;
}

const BLOCKS = {
  frontmatter(rng, id) {
    return [
      "---",
      `title: Structure note ${id}`,
      `description: Generated structure fixture ${id}`,
      "tags:",
      "  - structure",
      "  - generated",
      "---",
    ].join("\n");
  },
  heading(_rng, id) {
    return `# Structure note ${id}`;
  },
  paragraph(rng, id) {
    return en(rng, id, "paragraph");
  },
  "callout-blank"(rng, id) {
    return [
      `> [!note] Summary ${id}`,
      `> ${en(rng, id, "callout-first")}`,
      ">",
      `> ${en(rng, id, "callout-second")}`,
      ">",
      `> - ${en(rng, id, "callout-bullet-a")}`,
      `> - ${en(rng, id, "callout-bullet-b")}`,
    ].join("\n");
  },
  "blank-quote"(rng, id) {
    return [`> ${en(rng, id, "quote-first")}`, ">", `> ${en(rng, id, "quote-second")}`].join("\n");
  },
  "whitespace-quote"(rng, id) {
    return [`> ${en(rng, id, "ws-quote-first")}`, ">   ", `> ${en(rng, id, "ws-quote-second")}`].join("\n");
  },
  "empty-quote"(_rng, _id) {
    return ">";
  },
  "whitespace-line"(rng, id) {
    return [en(rng, id, "ws-line-first"), "   ", en(rng, id, "ws-line-second")].join("\n");
  },
  "empty-paragraph"(rng, id) {
    return [en(rng, id, "empty-para-first"), "", "", en(rng, id, "empty-para-second")].join("\n");
  },
  "task-list"(rng, id) {
    return [
      `- [ ] ${en(rng, id, "task-open")}`,
      `- [x] ${en(rng, id, "task-done")}`,
      `- [ ] ${zh(id, "task-zh")}`,
    ].join("\n");
  },
  footnote(rng, id) {
    return [
      `${en(rng, id, "footnote-ref")}[^${id}]`,
      "",
      `[^${id}]: ${en(rng, id, "footnote-text")}`,
      `[^empty-${id}]:`,
    ].join("\n");
  },
  math(_rng, id) {
    return [
      `The inline formula $E = mc^2$ lives inside structure sentence ${id} and still needs translation.`,
      "",
      "$$",
      "\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}",
      "$$",
    ].join("\n");
  },
  "nested-blockquote"(rng, id) {
    return [`> ${en(rng, id, "outer-quote")}`, `> > ${en(rng, id, "nested-quote")}`].join("\n");
  },
  table(rng, id) {
    return [
      "| Feature | Value | Notes |",
      "| --- | --- | --- |",
      `| Link ${id} | [[Note ${id}|alias]] | uses \`inline code\` |`,
      `| Empty cell ${id} |  | pipe \\| char |`,
      `| Code ${id} | \`a|b\` | ${zh(id, "table-zh")} |`,
    ].join("\n");
  },
  "code-fence"(_rng, id) {
    return ["```python", `def structure_${id}(value):`, "    return value", "```"].join("\n");
  },
  "mixed-language"(rng, id) {
    return `${en(rng, id, "mixed-en")} ${zh(id, "mixed-zh")}`;
  },
  "protection-markers"(_rng, id) {
    return `The marker paragraph ${id} keeps ⟦DT:1⟧ and ⟦GT:2⟧ in place.`;
  },
};

/** The four block kinds that always produce an empty/whitespace-only plan unit. */
export const BLANK_UNIT_BLOCK_KINDS = ["callout-blank", "blank-quote", "whitespace-quote", "empty-quote"];

/** Assemble one deterministic structure note for a seed/index pair. */
export function generateStructureNote(seed = 107, index = 0) {
  const rng = createRng((Number(seed) * 1000003 + Number(index) * 7919 + 17) >>> 0);
  const id = `${seed}-${index}`;
  const kinds = [];
  const blocks = [];
  const add = (kind) => {
    kinds.push(kind);
    blocks.push(BLOCKS[kind](rng, id));
  };

  if (rng() < 0.5) add("frontmatter");
  add("heading");
  add("paragraph");
  // Every generated note must exercise the blank-unit path (171 W7 requires at
  // least 20 of the 200 notes; making it unconditional keeps the corpus stable).
  add(pick(rng, BLANK_UNIT_BLOCK_KINDS));
  if (rng() < 0.5) {
    const second = pick(rng, BLANK_UNIT_BLOCK_KINDS.filter((kind) => !kinds.includes(kind)));
    add(second);
  }
  const optional = shuffle(
    rng,
    STRUCTURE_BLOCK_KINDS.filter(
      (kind) =>
        kind !== "frontmatter" &&
        kind !== "heading" &&
        kind !== "paragraph" &&
        !BLANK_UNIT_BLOCK_KINDS.includes(kind)
    )
  );
  const extraCount = 3 + Math.floor(rng() * 4); // 3..6 optional blocks
  for (const kind of optional.slice(0, extraCount)) add(kind);
  add("paragraph");

  return { id, seed: Number(seed), index: Number(index), source: blocks.join("\n\n") + "\n", kinds };
}

/** Fixed-seed structural regression corpus (200 notes by default). */
export function generateStructureCorpus(seed = 107, count = 200) {
  return Array.from({ length: count }, (_value, index) => generateStructureNote(seed, index));
}

/** Named fixture: callout with empty `>` and whitespace-only `>   ` lines. */
export function calloutBlankNote(options = {}) {
  const title = options.title || "Callout blank-line structure";
  return [
    `# ${title} (read me)`,
    "",
    "> [!note] Summary",
    "> First callout paragraph stays inside the callout.",
    ">",
    "> Second callout paragraph follows the empty quote line.",
    ">   ",
    "> - First callout bullet item.",
    "> - Second callout bullet item.",
    "",
    "Normal paragraph outside the callout.",
    "",
  ].join("\n");
}

/** Named fixture: blockquote with an empty `>` line and a nested quote line. */
export function blankQuoteNote() {
  return [
    "# Blank quote structure",
    "",
    "> First blockquote paragraph before the empty quote line.",
    ">",
    "> Second blockquote paragraph after the empty quote line.",
    "> > Nested blockquote line stays quoted.",
    "",
    "Closing paragraph outside the blockquote.",
    "",
  ].join("\n");
}

/** Named fixture: inline math paragraph followed by a display math block. */
export function inlineMathNote() {
  return [
    "# Inline and display math structure",
    "",
    "The inline formula $E = mc^2$ lives inside a sentence that still needs translation.",
    "",
    "$$",
    "\\sum_{i=1}^{n} x_i = \\frac{n(n+1)}{2}",
    "$$",
    "",
    "Normal closing paragraph after the display formula.",
    "",
  ].join("\n");
}
