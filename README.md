<div align="center">

<pre>
██████╗░░█████╗░███╗░░░███╗░░██████╗░░█████╗░██████╗░██████╗░██╗░░░██╗
██╔══██╗██╔══██╗████╗░████║░░██╔══██╗██╔══██╗██╔══██╗██╔══██╗╚██╗░██╔╝
██║░░██║██║░░██║██╔████╔██║░░██║░░██║███████║██║░░██║██║░░██║░╚████╔╝░
██║░░██║██║░░██║██║╚██╔╝██║░░██║░░██║██╔══██║██║░░██║██║░░██║░░╚██╔╝░░
██████╔╝╚█████╔╝██║░╚═╝░██║░░██████╔╝██║░░██║██████╔╝██████╔╝░░░██║░░░
╚═════╝░░╚════╝░╚═╝░░░░░╚═╝░░╚═════╝░╚═╝░░╚═╝╚═════╝░╚═════╝░░░░╚═╝░░░
</pre>

**E X T R A C T &nbsp; A N Y T H I N G**

</div>

<p align="center">
  <img src="extension/icons/logo.svg" alt="DOM Daddy Socketed Crown logo" width="160">
</p>

A client-side Chrome extension for copying or downloading AI chats, LinkedIn experience, and web articles as Markdown, plain text, JSON, or CSV.

- **ChatGPT, Claude, Gemini, Google AI Mode, AI Studio, Perplexity** chats → Markdown / Text / JSON / CSV
- **LinkedIn** experience pages (`/in/{you}/details/experience/`) → Markdown / Text / JSON / CSV (one row per role)
- **Other pages** → **RawMode**, which extracts readable page content on demand

Supported in-chat components include ChatGPT chart data, Mermaid diagrams, and writing blocks, plus Gemini weather tables. Claude artifacts and Gemini previews include references when their contents are unavailable.

Pure client-side. No server, no build step at runtime, no analytics. One vendored dependency: [Defuddle](https://github.com/kepano/defuddle) (MIT, ~290 KB ESM bundle) powers RawMode's article parsing.

## Project structure

```
extension/
├── manifest.json
├── src/
│   ├── background/                   # Thin service worker (lifecycle hooks only)
│   ├── content/                      # One extractor per supported host
│   │   ├── chatgpt.js
│   │   ├── claude.js
│   │   ├── gemini.js
│   │   ├── aimode.js                 # Google AI Mode (google.com/search?udm=50)
│   │   ├── aistudio.js
│   │   ├── perplexity.js
│   │   ├── rawmode.js                # Generic extractor for unsupported sites (on-demand)
│   │   └── linkedin.js               # /in/{slug}/details/experience/
│   ├── lib/
│   │   ├── schema.js                 # Conversation / Profile / Article types (kind discriminator)
│   │   ├── markdown.js               # HTML → Markdown converter (no deps)
│   │   ├── components.js             # Normalize and render in-chat components
│   │   └── defuddle.js               # Vendored Defuddle bundle, powers RawMode
│   ├── exporters/
│   │   └── exporters.js              # export{Markdown,Text,JSON,CSV} for conversations
│   │                                 # export{ProfileMarkdown,ProfileText,ProfileJSON,ProfileCSV} for profiles
│   │                                 # export{ArticleMarkdown,ArticleText,ArticleJSON,ArticleCSV} for RawMode
│   └── popup/
│       └── popup.html / .css / .js   # User-facing UI; branches on result kind
└── icons/
```

## RawMode

On any site not in the registry the popup shows `Unknown site. Using RawMode...` and a single `Analyze Page` button. Clicking it injects a generic content script that runs a **tiered extraction pipeline**:

1. **Defuddle** — full-fidelity article parsing on a re-parsed DOM clone (Defuddle is destructive). Returns title, byline, siteName, language, publishedTime, excerpt, word count, plus cleaned HTML. Then `lib/markdown.js` converts the HTML to Markdown.
2. **Semantic walker** — first `<main>` / `<article>` / `[role="main"]` element, with nav/aside/header/footer/script stripped, run through `htmlToMarkdown`. Used when Defuddle returns no useful content.
3. **Plain text** — `document.body.textContent` as a last-ditch fallback. Always succeeds on a non-empty page.

The export's `extractorTier` field identifies the tier that succeeded. The four format buttons replace Analyze Page after extraction. Reopening the popup for the same tab and URL shows the cached result while RawMode re-analyzes the page. The cache lasts for the browser session.

## Install (unpacked)

1. Open `chrome://extensions`.
2. Toggle **Developer mode** on (top-right).
3. Click **Load unpacked** and select the `extension/` directory in this repo.
4. Pin the extension to the toolbar.
5. Open a supported page and click the DOM Daddy icon. Choose **Copy** or **Download**, then select a format. Copy is the default, and the popup remembers your choice. For a chat, the first format click extracts the conversation. Use **Refresh thread** beside the status to pick up changes while the popup stays open.

For LinkedIn specifically: open your (or another user's) profile, click **Show all experience**, and run DOM Daddy on the resulting `…/details/experience/` page. The popup will offer a "Take me there" shortcut if you click it on the wrong sub-page.

Works on any Chromium browser (Chrome, Edge, Brave, Arc, etc.).

## Architecture

### Data flow

```
Open popup          -> detect active page
Chat format click   -> extract on first use, then reuse the result
Profile page        -> extract after detection
RawMode             -> extract on Analyze Page, or re-analyze a cached page
Refresh             -> re-read the active page
Format export       -> run the exporter and copy or download the result
```

The shared schema (`extension/src/lib/schema.js`) is the contract between extractors and exporters. Three shapes today: `Conversation` (`kind: 'conversation'`), `Profile` (`kind: 'profile'`) and `Article` (`kind: 'article'`, RawMode).

The popup sends `{ type: 'EXTRACT' }` to the active tab and selects an exporter from the returned data kind and requested format. Markdown and plain text render chart data as readable tables. Conversation JSON includes structured components, and conversation CSV stores them in a trailing `components` column with one row per message.

### Why dynamic `import()` in content scripts?

MV3 doesn't allow content scripts to be declared as ES modules. To still share `markdown.js` and `schema.js` across extractors, each content script does `await import(chrome.runtime.getURL('src/lib/...js'))`. The shared files are listed under `web_accessible_resources` so they're loadable from the page context.

## Known limitations

- **Selectors drift.** When a site reorganizes, only that site's content script needs to change. Stable anchors:
  - ChatGPT: legacy threads use `[data-message-author-role]` / `[data-message-id]` inside `section[data-turn]`, virtualized with per-turn placeholder slots (no `[data-turn]` until scrolled into view), so the extractor scrolls each slot into view and harvests as turns mount. The signed-in shell (2026-10) dropped those attributes: exchanges are `[data-turn-key]`, messages are `[data-chatgpt-search-unit-key]` ending in `:user` or `:assistant`, user text is `[data-user-message-bubble]`, and assistant text is a DIL MarkdownRoot (`[data-markdown-text-style="assistant-message"]`). In-prose file chips / download buttons are kept as text.
  - Claude: `[data-testid="transcript-row"]` → `[role="article"][aria-posinset]`; user text in `[data-testid="user-message"]`, assistant in `[data-is-streaming]`. The transcript is a windowed virtual list, so the extractor scrolls top→bottom and harvests rows by position until it has `aria-setsize` messages.
  - Gemini: `user-query`, `model-response` (Angular component tags). Gemini lazy-loads older turns when scrolled to the top, so the extractor scrolls up repeatedly until the turn count stops growing.
  - Google AI Mode: `[data-scope-id="turn"]` per turn; the query is the turn's `<h2>` ("You said: …"), the answer is `[data-subtree="aimc"] [data-container-id="main-col"]`. Headings are `div[role=heading][aria-level]` and are rewritten to `<hN>`; the disclaimer/share footer block is dropped. Only `google.com/search` URLs with `udm=50` or an `mtid` count as AI Mode — every other Google page falls through to RawMode.
  - AI Studio: `ms-chat-turn` → `.user-prompt-container` / `.model-prompt-container` → `.turn-content`; reasoning in `<ms-thought-chunk>`. Uses CDK virtual scrolling, so the extractor scrolls the chat top→bottom and harvests each turn as it mounts.
  - Perplexity: `[class~="group/user-bubble"]` for user queries, `[data-workflow-final-text] .prose` for answers. The thread list is found as the smallest container holding every query and answer (not by fixed parent hops, which broke when Perplexity added wrapper divs). It is virtualized (off-screen turns are empty placeholders), so the extractor scrolls each slot into view and harvests as it mounts; citation pills are rewritten to links and the hidden sticky-header copy of each table is dropped.
  - LinkedIn: `[componentkey^="entity-collection-item-"]` per company entry; we parse `innerText` line-by-line and ignore hashed CSS classes entirely.
- **Some transcripts require scrolling.** ChatGPT first tries to read the active branch through its signed-in conversation API. DOM extraction may scroll and wait for older turns, then restore your scroll position. Keep the tab in the foreground for long extractions. The browser console reports known gaps with a `[DOM Daddy]` warning.
- **Collapsed UIs lose data.** "Show thinking" details and LinkedIn's `…see more` may collapse content. Expand before extracting. Claude's collapsed thinking is not in the DOM at all; only the "Thought for Ns" label is.
- **LinkedIn React hydration race.** The `entity-collection-item-*` entries on the experience page render after the load event fires. The popup polls for up to ~6 seconds while LinkedIn hydrates, so a fast re-open immediately after navigation will wait briefly rather than fail.
- **LinkedIn `+N skills`.** The "+N skills" overflow on roles can't be pulled without clicking the chip — we capture the visible skills and store the hidden count as `hiddenSkillCount`.
- **Cross-origin previews.** Gemini mini-app chart data and embedded Canvas or Claude artifact source may require access to a separate preview frame. The export records a reference when that content is unavailable.
- **Timestamps vary by source.** ChatGPT's signed-in API can supply per-message timestamps. Filenames use the export date.

### Filenames and download-manager extensions

- Conversations use `{source}-YYYYMMDD-{sessionId}.{ext}`.
- Profiles use `{source}-{slug}-YYYYMMDD.{ext}`.
- RawMode uses `rawmode-{hostname-slug}-YYYYMMDD.{ext}`.

If the Save As dialog shows a *different* filename than what we suggested, another installed extension is hooking `chrome.downloads.onDeterminingFilename` and overwriting our suggestion (Chrome only honors the most recently installed listener — there's no override). The popup's green "Saved …" status surfaces the *real* on-disk filename, so you can compare.

Known offender: **Suno Tracks Exporter**. Disable it (or any other download-manager extension) while exporting if you need the suggested filename to land.

## Extending

Run the regression suite with `node --test`. See [`AGENTS.md`](AGENTS.md) for DOM anchors and guidance on validating against saved pages or live tabs.

### Add a new conversation host

1. Add the host to `manifest.json` (`host_permissions`, `content_scripts`, `web_accessible_resources`).
2. Add a `SITES` entry in `extension/src/popup/popup.js` with `kind: 'conversation'`.
3. Copy an existing chat extractor and rewrite its selector block.

### Add a new structured-data host (profile-style)

1. Same manifest updates, plus a `pageReady`/`pageHint` if the data lives on a sub-page.
2. New extractor returning `makeProfile(...)` (or a new schema shape if the data isn't profile-like).
3. New exporters in `exporters.js` if a new kind needs different output formats.

### Add a new format

Add an `exportXxx(data, opts)` function in `exporters.js` returning `{ filename, blob }`, then wire a button in `popup.html` and a case in `runExport()` in `popup.js`.

## License

Code is licensed under the **Apache License 2.0** (see [`LICENSE`](LICENSE)) — you can use, modify, and redistribute it commercially, subject to the usual Apache obligations.

The name **DOM Daddy**, the mascot, and all files under `extension/icons/` plus `favicon.ico` are © Trollefsen Labs and are **not** covered by the code license. Forks must rename and re-skin before publishing to the Chrome Web Store or any other distribution channel. Full carve-out in [`NOTICE`](NOTICE).

## Why this exists

A from-scratch export extension that keeps extraction and formatting in the browser. Load the extension directly from the repository and inspect the source alongside the vendored Defuddle parser.
