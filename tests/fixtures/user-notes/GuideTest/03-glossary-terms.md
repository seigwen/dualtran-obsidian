# Glossary Term Sample

This note is written for the glossary test. Every paragraph uses the words vault, Obsidian, plugin, batch, and glossary in normal sentences, so a glossary that maps `vault` to a fixed target word has plenty of places to apply and plenty of places to check.

## How the terms appear

The vault is the folder that Obsidian opens as a workspace. Inside the vault, the plugin reads each note, shows a reading view, and keeps the original paragraph above its translation. When a batch contains several notes, the plugin processes them one at a time and skips any note that already has a translation.

A glossary is a small list of source terms and their required translations. In this vault, the glossary can protect a word such as Obsidian so it stays spelled the same way in every paragraph. If the glossary entry for vault is wrong, the consistency check reports the paragraph instead of silently editing it.

## What the check should skip

Tables, code blocks, and frontmatter are outside the scope of the glossary check. The table below holds the same words on purpose; a correct check should ignore every cell in it.

| Term | Note |
| --- | --- |
| vault | This table cell must be skipped by the glossary check |
| Obsidian | Another cell that keeps the plugin name unchanged |
| plugin | A third cell with a batch and glossary reference |

> [!tip] Terms and the check
> The glossary check reads prose paragraphs and skips tables, code blocks, and frontmatter. Use this note to confirm that only the prose sentences are reported.
> - A correct report lists paragraphs, never table cells.
> - A clean run ends with the message that all terms are consistent.

The paragraph after the table returns to ordinary prose: open the vault, let the Obsidian plugin load, translate a batch of notes, and review the glossary report. Each of these words should be translated or preserved according to the list the reviewer configured.

A final paragraph mentions the batch queue, the glossary export file, and the plugin settings page, so there are enough examples to compare the Google engine with the AI engine.
