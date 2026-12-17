# Media embeds: images, video, audio, PDF

## The one thing to know: just write a link

```markdown
[Photo of the office](assets/office.jpg)
[[assets/demo.mp4]]
```

If a standard Markdown link or a WikiLink points at a file Vellum recognizes as media, it is
**automatically rendered inline** — as an `<img>`, `<video controls>`, `<audio controls>`, or a
labeled PDF link — when the document is read. You do not need to write raw HTML for this to work;
a plain link is the recommended way to embed media in Vellum.

Image embeds also support the classic Markdown image syntax:

```markdown
![Alt text](assets/office.jpg)
```

## Recognized extensions

| Type | Extensions |
|---|---|
| Image | `.png` `.jpg` `.jpeg` `.gif` `.svg` `.webp` `.bmp` `.ico` `.avif` |
| Video | `.mp4` `.webm` `.ogv` `.mov` `.mkv` |
| Audio | `.mp3` `.wav` `.ogg` `.m4a` `.flac` `.aac` `.opus` |
| PDF | `.pdf` |

Anything else is treated as a normal document link, not media.

## When to use raw HTML instead

Write raw `<video>`/`<audio>`/`<img>` tags directly only when you need something the automatic
embed doesn't offer — an explicit `width`, `autoplay`, `poster` image, or similar attributes. Raw
HTML tags are passed through `sanitizeHtml()` before being shown, so standard media attributes are
preserved but scripts and event handlers are stripped.

## Pitfalls

- The automatic embed decision is based purely on the file *extension* of the link target — a
  `.jpg` file that isn't actually a valid image still gets wrapped in an `<img>` tag; a real image
  file with an unlisted extension (e.g. `.heic`) does not.
- A broken link to a media file (the file doesn't exist) still renders the media tag with a
  `src` that 404s — it does not fall back to the broken-link styling that ordinary document links
  get. Run `scripts/format-checker` (`media-missing` rule) to catch this ahead of time.

## Implementation

`frontend/src/composables/useMedia.ts` (extension lists, `isMediaFile()`, `getFileTypeFromPath()`) ·
`frontend/src/composables/useMarkdown.ts` (`partsToReadHtml()` — the auto-embed branch) ·
`frontend/src/components/editor/MediaViewer.vue`.
