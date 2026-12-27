# Table, Callout, and Structure Sample

This note gives the reading view a compact playground: the paragraph you are reading introduces a table whose cells mix **bold** text, `inline code`, and a [link](https://obsidian.md), followed by two callouts, a short code block, inline and block math, and a footnote for the copy buttons to exercise. It also mentions the vault, Obsidian, the plugin, a batch, and the glossary so the consistency check has prose to inspect while it skips the table, the code block, and the math.

| Feature | What it checks | Where it is used |
| --- | --- | --- |
| **Header cells** | Every header cell (`th`) receives its own translation line | Reading view, T7 and R5 |
| **Body cells** | Each data cell keeps its row and column after translation | `readingMode.ts` and the [user guide](https://community.obsidian.md/plugins/dualtran-translate) |
| **Copy button** | `Copy table translation` copies the whole Markdown table | T8, without a new request |
| **Structure guard** | Tables, code blocks, and math are skipped by glossary scans | `review.ts` and T11 |

> [!note] Keep the title
> Callout bodies are translated in place, while the callout title stays in the source language. The sentence you are reading is long enough to show how a full paragraph behaves inside a callout.
> - The first list item is a full sentence so the translator has real text to work with.
> - The second list item mentions the vault, the Obsidian plugin, and the batch queue.

> [!warning] Watch the code block
> Never translate the fenced block below; the pipeline treats it as protected structure and must leave every character unchanged.
>
> - The block uses a `python` fence so the language tag is easy to verify.
> - The display formula that follows the block is protected in the same way.

```python
def translate_batch(notes, glossary):
    """Return a translated copy for each note in the batch."""
    for note in notes:
        for term, target in glossary.items():
            note = note.replace(term, target)
    return notes
```

The inline formula $E = mc^2$ lives inside a sentence, while the display formula below must survive as a single block:

$$
\sum_{i=1}^{n} x_i = \frac{n(n+1)}{2}
$$

## Notes and links

A blockquote without a callout is still ordinary prose for translation:

> Reading mode keeps the original text visible and renders each translation directly underneath the paragraph it belongs to.

- [ ] Run the reading view translation on this note and check every table cell
- [ ] Toggle the copy translation button in settings and confirm that it hides
- [x] Generate a bilingual copy with the translate note command

See [[DualTran-Test]] for a short note, and tag this one with #dualtran-test so it is easy to find. The footnote marker below[^1] should stay attached to its paragraph.

[^1]: This footnote text is also a candidate for translation; keep the marker and the definition together.
