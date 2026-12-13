import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_SOURCE_CHARS,
  MAX_TABLE_CELLS,
  makeComponent,
  normalizeCell,
  projectToTable,
  pickFence,
  demoteHeadings,
  collapseBlankLines,
  sanitizeInlineMarkdown,
  renderMessageBlocksToMarkdown,
  mergeAssistantParts,
  mergeRemountMessage,
} from '../extension/src/lib/components.js';
import { makeConversation, makeMessage, makeProfile, makeArticle } from '../extension/src/lib/schema.js';
import {
  exportMarkdown,
  exportText,
  exportJSON,
  exportCSV,
  exportPrintableHTML,
  exportProfileMarkdown,
  exportProfileCSV,
  exportArticleMarkdown,
  exportArticleCSV,
} from '../extension/src/exporters/exporters.js';

test('normalizeCell distinguishes missing, null, zero, and non-finite', () => {
  assert.deepEqual(normalizeCell(undefined), {});
  assert.deepEqual(normalizeCell({}), {});
  assert.deepEqual(normalizeCell(null), { value: null });
  assert.deepEqual(normalizeCell({ value: null }), { value: null });
  assert.deepEqual(normalizeCell({ value: 0 }), { value: 0 });
  assert.deepEqual(normalizeCell({ value: Number.NaN, display: 'N/A' }), { display: 'N/A' });
});

test('makeComponent enforces URL allowlist and size caps', () => {
  const unsafe = makeComponent({
    id: 'c1',
    kind: 'artifact',
    url: 'javascript:alert(1)',
    source: { host: 'claude.ai', type: 'artifact' },
    capture: { status: 'reference', method: 'dom' },
  });
  assert.equal(unsafe.url, undefined);

  const bigSource = makeComponent({
    id: 'c2',
    kind: 'code',
    source: { host: 'chatgpt.com', type: 'code_block' },
    capture: { status: 'complete', method: 'conversation-api' },
    data: { shape: 'source', text: 'a'.repeat(MAX_SOURCE_CHARS + 50), language: 'js' },
  });
  assert.equal(bigSource.data.text.length, MAX_SOURCE_CHARS);
  assert.equal(bigSource.capture.status, 'partial');
  assert.equal(bigSource.capture.reason, 'size-limit');

  const bigTable = makeComponent({
    id: 'c3',
    kind: 'table',
    source: { host: 'gemini.google.com', type: 'card' },
    capture: { status: 'complete', method: 'dom' },
    data: {
      shape: 'table',
      columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }],
      rows: Array.from({ length: 6000 }, (_, i) => [{ value: i }, { value: i * 2 }]),
    },
  });
  assert.equal(bigTable.data.rows.length * 2 <= MAX_TABLE_CELLS, true);
  assert.equal(bigTable.capture.status, 'partial');
  assert.equal(bigTable.capture.reason, 'size-limit');
});

test('projectToTable resolves axis units into headers and preserves zero vs missing', () => {
  const tbl = projectToTable({
    shape: 'chart',
    chartType: 'bar',
    x: { key: 'model', label: 'Model' },
    series: [
      { key: 'width', label: 'Width', axisId: 'px' },
      { key: 'delta', label: 'Delta', unit: '%' },
    ],
    axes: [{ id: 'px', dimension: 'y', unit: 'px' }],
    rows: [
      { x: { value: 'A' }, values: [{ value: 195 }, { value: 0 }] },
      { x: { value: 'B' }, values: [{}, { value: null }] },
    ],
  });
  assert.deepEqual(tbl.headers, ['Model', 'Width (px)', 'Delta (%)']);
  assert.deepEqual(tbl.rows, [
    ['A', '195', '0'],
    ['B', '', ''],
  ]);
});

test('CommonMark fence helpers handle nested backticks and blank lines', () => {
  const src = '````markdown\n# Inside fence\n\n\n\n````';
  assert.equal(pickFence('```js\ncode\n```'), '~~~');
  assert.equal(pickFence('```js\n~~~\n```'), '````');

  const md = '# Outer\n\n````\n```markdown\n# Stay H1\n```\n\n\n# Still inside\n````\n\n\n\n# After';
  const demoted = demoteHeadings(md, 2);
  assert.match(demoted, /^### Outer/m);
  assert.match(demoted, /^# Stay H1/m);
  assert.match(demoted, /^# Still inside/m);
  assert.match(demoted, /^### After/m);

  const collapsed = collapseBlankLines(demoted);
  assert.equal(collapsed.includes('\n\n\n# Still inside'), true);
  assert.equal(collapsed.includes('````\n\n\n\n### After'), false);
  assert.equal(collapsed.includes('````\n\n### After'), true);
  assert.equal(src.includes('````markdown'), true);
});

test('sanitizeInlineMarkdown neutralizes HTML and unsafe links outside code', () => {
  const raw = [
    '# Doc Title',
    '',
    '<script>alert(1)</script>',
    'Inline `<script>safe</script>` and math a < 5.',
    '\\`<img src=x onerror=alert(1)>\\`',
    '[`bad`](file:///etc/passwd) and [`ok`](https://example.com)',
    '[bad](javascript:alert(1)) and ![img](data:text/html,hi) and [ok](https://example.com)',
    '[ref-bad][r1]',
    '',
    '[r1]: javascript:alert(2)',
    'Trailing unmatched `',
    '',
    '```html',
    '<div>keep verbatim</div>',
    '```',
  ].join('\n');

  const out = sanitizeInlineMarkdown(raw);
  assert.equal(out.includes('<script>alert(1)'), false);
  assert.equal(out.includes('&lt;script>alert(1)'), true);
  assert.equal(out.includes('`<script>safe</script>`'), true);
  assert.equal(out.includes('&lt;img src=x onerror=alert(1)>'), true);
  assert.equal(out.includes('a < 5'), true);
  assert.equal(out.includes('javascript:'), false);
  assert.equal(out.includes('file:///etc/passwd'), false);
  assert.equal(out.includes('[`ok`](https://example.com)'), true);
  assert.equal(out.includes('`bad`'), true);
  assert.equal(out.includes('data:text/html'), false);
  assert.equal(out.includes('[r1]\\:'), true);
  assert.equal(out.includes('[ok](https://example.com)'), true);
  assert.equal(out.includes('Trailing unmatched `'), true);
  assert.equal(out.includes('<div>keep verbatim</div>'), true);
});

test('mergeAssistantParts handles prose -> chart-only -> prose and prose-only omission', () => {
  const proseOnly = mergeAssistantParts([
    { content: 'First' },
    { content: 'Second' },
  ]);
  assert.equal(proseOnly.blocks, undefined);
  assert.equal(proseOnly.components, undefined);
  assert.equal(proseOnly.content, 'First\n\nSecond');

  const chart = makeComponent({
    id: 'chart-1',
    kind: 'chart',
    title: 'Widths',
    source: { host: 'chatgpt.com', type: 'charts_widget_v2' },
    capture: { status: 'complete', method: 'conversation-api' },
    data: {
      shape: 'chart',
      chartType: 'bar',
      x: { key: 'label', label: 'Variant' },
      series: [{ key: 'px', label: 'Width', unit: 'px' }],
      rows: [
        { x: { value: 'A' }, values: [{ value: 195 }] },
        { x: { value: 'B' }, values: [{ value: 154 }] },
      ],
    },
  });

  const merged = mergeAssistantParts([
    { content: 'Before chart.' },
    { blocks: [{ kind: 'component', componentId: 'chart-1' }], components: [chart] },
    { content: 'After chart.' },
  ]);
  assert.equal(merged.blocks.length, 3);
  assert.equal(merged.components.length, 1);
  assert.match(merged.content, /^Before chart\.\n\n\*\*Widths\*\*/);
  assert.match(merged.content, /After chart\.$/);
  const mergedUnplaced = mergeAssistantParts([
    { content: 'Before unplaced.' },
    { components: [chart] },
    { content: 'After unplaced.' },
  ]);
  assert.match(mergedUnplaced.content, /^Before unplaced\.\n\n\*\*Widths\*\*[\s\S]*After unplaced\.$/);
});

test('mergeRemountMessage keeps fuller prose even when later chart makes content longer', () => {
  const obs1 = makeMessage({
    id: 'm1',
    role: 'assistant',
    blocks: [
      { kind: 'markdown', text: 'Full detailed explanation of both widgets.' },
      { kind: 'component', componentId: 'comp-a' },
      { kind: 'component', componentId: 'comp-b' },
    ],
    components: [
      makeComponent({
        id: 'comp-a',
        kind: 'chart',
        title: 'Chart A',
        source: { host: 'chatgpt.com', type: 'visualization' },
        capture: { status: 'reference', method: 'dom', reason: 'not-hydrated' },
      }),
      makeComponent({
        id: 'comp-b',
        kind: 'code',
        title: 'Diagram B',
        source: { host: 'chatgpt.com', type: 'code_block' },
        capture: { status: 'complete', method: 'dom' },
        data: { shape: 'source', text: 'graph TD; A-->B;', language: 'mermaid' },
      }),
    ],
  });

  const obs2 = makeMessage({
    id: 'm1',
    role: 'assistant',
    blocks: [
      { kind: 'markdown', text: 'Short' },
      { kind: 'component', componentId: 'comp-a' },
    ],
    components: [
      makeComponent({
        id: 'comp-a',
        kind: 'chart',
        title: 'Chart A',
        source: { host: 'chatgpt.com', type: 'visualization' },
        capture: { status: 'complete', method: 'dom' },
        data: {
          shape: 'chart',
          chartType: 'bar',
          x: { key: 'k' },
          series: [{ key: 'v', label: 'Very Long Series Header Label' }],
          rows: [
            { x: { value: 'row-one' }, values: [{ value: 42 }] },
            { x: { value: 'row-two' }, values: [{ value: 99 }] },
            { x: { value: 'row-three' }, values: [{ value: 123 }] },
            { x: { value: 'row-four' }, values: [{ value: 456 }] },
          ],
        },
      }),
    ],
  });

  assert.equal(obs2.content.length > obs1.content.length, true);
  const merged = mergeRemountMessage(obs1, obs2);
  assert.equal(merged.components.length, 2);
  assert.equal(merged.components[0].capture.status, 'complete');
  assert.equal(merged.components[1].id, 'comp-b');
  assert.equal(merged.content.includes('Full detailed explanation of both widgets.'), true);
  assert.equal(merged.content.includes('| row-one | 42 |'), true);
  assert.equal(merged.content.includes('graph TD; A-->B;'), true);

  // Also verify attachments from a later hydrated observation are retained when earlier prose wins.
  const obsFullProse = makeMessage({ id: 'm2', role: 'assistant', content: 'Detailed explanation from early mount.' });
  const obsHydrated = makeMessage({
    id: 'm2',
    role: 'assistant',
    content: 'Short',
    attachments: [{ name: 'Artifact X', type: 'artifact', componentId: 'art-x' }],
    components: [makeComponent({
      id: 'art-x',
      kind: 'artifact',
      title: 'Artifact X',
      source: { host: 'claude.ai', type: 'artifact' },
      capture: { status: 'reference', method: 'dom' },
    })],
  });
  const mergedAtt = mergeRemountMessage(obsFullProse, obsHydrated);
  assert.equal(mergedAtt.attachments.length, 1);
  assert.equal(mergedAtt.attachments[0].componentId, 'art-x');
});

test('renderMessageBlocksToMarkdown tolerates unresolved block IDs and appends unplaced components', async () => {
  const comp = makeComponent({
    id: 'real-1',
    kind: 'code',
    source: { host: 'chatgpt.com', type: 'code_block' },
    capture: { status: 'complete', method: 'conversation-api' },
    data: { shape: 'source', text: 'console.log(1);', language: 'js' },
  });
  const out = renderMessageBlocksToMarkdown({
    blocks: [
      { kind: 'markdown', text: 'Hello' },
      { kind: 'component', componentId: 'missing-id' },
    ],
    components: [comp],
  });
  assert.match(out, /^Hello\n\n```js\nconsole\.log\(1\);\n```$/);

  // makeMessage with components and NO explicit blocks materializes blocks and renders component once.
  const noBlocksMsg = makeMessage({
    role: 'assistant',
    content: 'Intro prose.',
    components: [comp],
  });
  assert.equal(noBlocksMsg.blocks.length, 2);
  const noBlocksConv = makeConversation({ source: 'chatgpt', title: 'Once', messages: [noBlocksMsg] });
  const noBlocksMd = await exportMarkdown(noBlocksConv).blob.text();
  assert.equal(noBlocksMd.split('console.log(1);').length - 1, 1);
});

test('exporters handle components, deduplicated attachments, fences, 7-col CSV, and legacy conversations', async () => {
  const docComp = makeComponent({
    id: 'doc-1',
    kind: 'document',
    title: 'Spec | v1',
    source: { host: 'claude.ai', type: 'artifact', nativeId: 'art_1' },
    capture: { status: 'complete', method: 'editor' },
    data: {
      shape: 'source',
      language: 'markdown',
      text: '# Doc H1\n\n<script>bad()</script>\n\n[x](javascript:void(0))\n\n```recharts-json\n{"a":1}\n\n\n```',
    },
  });
  const chartComp = makeComponent({
    id: 'chart-1',
    kind: 'chart',
    title: 'Metrics',
    source: { host: 'chatgpt.com', type: 'charts_widget_v2' },
    capture: { status: 'complete', method: 'conversation-api' },
    data: {
      shape: 'chart',
      chartType: 'bar',
      x: { key: 'name', label: 'Name' },
      series: [{ key: 'val', label: 'Val|ue' }],
      rows: [{ x: { value: 'a\nb' }, values: [{ value: 0 }] }],
    },
  });

  const blocks = [
    { kind: 'markdown', text: '# Answer\n\nHere are the results:' },
    { kind: 'component', componentId: 'chart-1' },
    { kind: 'component', componentId: 'doc-1' },
  ];
  const components = [chartComp, docComp];
  const msg = makeMessage({
    id: 'm1',
    role: 'assistant',
    content: 'Ignored duplicate prose when blocks supplied',
    html: '',
    attachments: [
      { name: 'Spec | v1', type: 'artifact', componentId: 'doc-1' },
      { name: 'notes.txt', type: 'file' },
    ],
    blocks,
    components,
  });
  assert.equal(msg.content.includes('| a b | 0 |'), true);
  assert.equal(msg.content.includes('Here are the results:'), true);

  const conv = makeConversation({
    source: 'chatgpt',
    title: 'Test Conv',
    sessionId: 'abc',
    messages: [msg],
  });

  const mdText = await exportMarkdown(conv).blob.text();
  assert.equal(mdText.includes('*Attachments: notes.txt*'), true);
  assert.equal(mdText.includes('Spec | v1, notes.txt'), false);
  assert.equal(mdText.includes('### Answer'), true);
  assert.equal(mdText.includes('### Doc H1'), true);
  assert.equal(mdText.includes('#### Doc H1'), false); // not double-demoted
  assert.equal(mdText.includes('<script>bad()'), false);
  assert.equal(mdText.includes('javascript:'), false);
  assert.equal(mdText.includes('| Val\\|ue |'), true);
  assert.equal(mdText.includes('| a b | 0 |'), true);
  assert.equal(mdText.includes('{"a":1}\n\n\n```'), true);

  const txtText = await exportText(conv).blob.text();
  assert.equal(txtText.includes('Attachments: notes.txt'), true);
  assert.equal(txtText.includes('Name\tVal|ue'), true);
  assert.equal(txtText.includes('a b\t0'), true);

  // Ordinary transcript message with 4-backtick and ~~~c++ fences strips info strings in Text.
  const fencedConv = makeConversation({
    source: 'chatgpt',
    title: 'Fences',
    messages: [makeMessage({
      role: 'assistant',
      content: '````recharts-json\n{"x":1}\n````\n\n~~~c++\nint main(){}\n~~~',
    })],
  });
  const fencedTxt = await exportText(fencedConv).blob.text();
  assert.equal(fencedTxt.includes('recharts-json'), false);
  assert.equal(fencedTxt.includes('c++'), false);
  assert.equal(fencedTxt.includes('{"x":1}'), true);
  assert.equal(fencedTxt.includes('int main(){}'), true);

  const jsonParsed = JSON.parse(await exportJSON(conv).blob.text());
  assert.equal(jsonParsed.messages[0].components[1].data.text.includes('<script>bad()</script>'), true);

  const csvBlob = exportCSV(conv).blob;
  const csvBom = [...new Uint8Array(await csvBlob.arrayBuffer()).slice(0, 3)];
  assert.deepEqual(csvBom, [0xEF, 0xBB, 0xBF]);
  const csvText = await csvBlob.text();
  assert.equal(csvText.startsWith('index,role,content,reasoning,attachments,timestamp,components\r\n'), true);
  assert.equal(csvText.includes('| a b | 0 |'), true);

  const htmlOut = exportPrintableHTML(conv);
  assert.equal(htmlOut.html.includes('| a b | 0 |'), true);

  // Legacy conversation without components still emits 7 columns cleanly.
  const legacy = makeConversation({
    source: 'perplexity',
    title: 'Legacy',
    messages: [makeMessage({ role: 'user', content: 'Hi' })],
  });
  const legacyCsv = await exportCSV(legacy).blob.text();
  assert.equal(legacyCsv.endsWith('1,user,Hi,,,,\r\n') || legacyCsv.endsWith('1,user,Hi,,,,'), true);
});

test('Profile and Article exporters remain intact', async () => {
  const profile = makeProfile({
    source: 'linkedin',
    slug: 'ada',
    name: 'Ada Lovelace',
    experiences: [{ company: 'Analytical Engines', roles: [{ title: 'Mathematician', skills: ['Math'], hiddenSkillCount: 0 }] }],
  });
  assert.match(await exportProfileMarkdown(profile).blob.text(), /Ada Lovelace/);
  assert.match(await exportProfileCSV(profile).blob.text(), /company,companyUrl/);

  const article = makeArticle({ title: 'Note', content: 'Body', extractorTier: 'defuddle', wordCount: 1, contentLength: 4 });
  assert.match(await exportArticleMarkdown(article).blob.text(), /# Note/);
  assert.match(await exportArticleCSV(article).blob.text(), /title,byline/);
});

test('Text export preserves trailing empty-cell tab delimiters', async () => {
  const tsvConv = makeConversation({
    source: 'chatgpt',
    title: 'TSV',
    messages: [makeMessage({
      role: 'assistant',
      components: [makeComponent({
        id: 't1',
        kind: 'table',
        source: { host: 'chatgpt.com', type: 'table' },
        capture: { status: 'complete', method: 'conversation-api' },
        data: {
          shape: 'table',
          columns: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }, { key: 'c', label: 'C' }],
          rows: [[{ value: 'row1' }, {}, {}]],
        },
      })],
    })],
  });
  const tsvTxt = await exportText(tsvConv).blob.text();
  assert.equal(tsvTxt.endsWith('row1\t\t'), true);
});
