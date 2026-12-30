# AI translation assumptions (plan 177 — request packing)

Register of third-party behaviours DualTran for Obsidian relies on for the AI
engine. The Google transport register is
[`docs/external-assumptions.md`](external-assumptions.md).

| ID | Assumption | Probe or fixture | Last verified | Owner path |
|---|---|---|---|---|
| A-01 | A packed request — several `<译泽 id="…">…</译泽>` blocks in one user turn, after the core system prompt and the assistant acknowledgement — is answered with one **closed** `<译泽 id="…">` block per input block, same ids, placeholders `⟦DT:n⟧` / `⟦GT:n⟧` intact. Models occasionally omit the closing tag of the last block; the single missing-id retry must recover it. | `e2e/matrix.mjs` cell 9 (`ai-reading-zhcn-mixed`, one packed request, 3 units) and cell 17 (`ai-reading-pack-split`, 45-unit note → 2 requests, 34 + 11); real-model probe `/root/DualTran-manage/evidence/177-ai-batch/real-model-probe.json` (2026-12-30, VPS → local `ollama` cloud): `glm-5.3-flash:cloud` 10 samples × 8 units → 9/10 complete, 1/10 missing `dt-7` (unclosed last block), retry of `dt-7` alone returned a closed block. `deepseek-v4-flash:cloud` answered HTTP 410 (retired 2026-09-25) — infra artefact, excluded. | 2026-12-30 | `src/aiProtocol.ts` (`parseAiBlockList` / `resolveAiBlocks` / `AI_MULTI_UNIT_INSTRUCTION`); `src/bridge.ts` (`translateTextsAi` missing-id retry) |
| A-02 | models.dev publishes `limit.context` and `limit.output` on every model entry (10,899/10,899 on 2026-12-30). The AI packing budget reads them from the in-memory catalogue; a missing entry (custom provider/model, catalogue not loaded, e2e fixture) falls back to 4096 output tokens = 6144 chars. | `/api.json` census 2026-12-30 (0 entries without `limit` or `limit.output`); fallback and scaling unit-tested in `tests/unit/aiBatch.test.ts`; matrix cells 9/17 exercise the fallback (fixture providers carry no `limit`) | 2026-12-30 | `src/aiBatch.ts` (`aiPackCharBudget`); `src/catalog.ts` (`ModelsDevModel.limit`); `src/main.ts` (`aiModelLimits`) |

## Notes

- The packed request is the same `<译泽>` XML the core system prompt describes;
  the only addition for packs is `AI_MULTI_UNIT_INSTRUCTION` ("translate every
  block, return exactly one block per input block, keep each id and the
  original order"). Single-block requests keep the byte-identical pre-177
  message shape (no extra instruction, same prompt call, same error wording).
- Obsidian's `requestUrl` buffers a response body, so per-block emits fire in
  one burst after a request completes: the reading view and the progress notice
  observe **per-request (per-pack)** granularity. A multi-pack note still
  progresses pack by pack (e2e `incremental-reading.json`: firstMap 35 →
  finalMap 40; `reading-cancel.json`: cancel after pack 1 leaves the map at 35).
- A reply with zero blocks (refusal, auth/network failure) fails the whole pack
  without retry — the 176 invariant (never store a refusal as a translation)
  still holds; a partly resolved pack retries only its missing ids, once.
- Any PR that changes the AI message shape, the budget constants or the
  missing-id retry must update this register (probe or fixture) in the same PR.
