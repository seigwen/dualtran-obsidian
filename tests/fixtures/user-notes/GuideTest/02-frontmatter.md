---
title: Frontmatter and Backlink Sample
tags:
  - dualtran-test
  - guide
created: 2026-12-25
---

# Frontmatter and Backlink Sample

This note starts with a YAML frontmatter block so the "Translate note to a copy…" command can be checked for where it places the source backlink. The backlink line should appear after the closing `---` of the frontmatter, not before it, so Obsidian still reads the title, tags, and created date as properties on the new copy.

## Why the position matters

If the backlink were placed above the opening `---`, the properties panel would show raw text instead of structured values. Keeping the block intact also matters for the glossary consistency check, which explicitly skips frontmatter and should never report a term that appears inside it.

The second paragraph repeats the words vault, Obsidian, plugin, batch, and glossary in ordinary sentences. When the glossary maps vault to a target word, these sentences are the places where the check should look, while the frontmatter above stays out of scope.

## Copy and backlink checklist

- [ ] Run Translate note to a copy… on this note and open the generated bilingual file.
- [ ] Confirm that the backlink line sits directly below the closing frontmatter fence.

The final paragraph adds a tag reference, #dualtran-test, and a wikilink to [[01-table-callout]] so the backlink line has a real note name to point at.
