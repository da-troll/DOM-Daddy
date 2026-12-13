import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

async function loadChatGPTExtractor(apiPayload) {
  let listener = null;
  globalThis.chrome = {
    runtime: {
      getURL: (p) => new URL(`../extension/${p}`, import.meta.url).href,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
  };
  globalThis.location = {
    href: 'https://chatgpt.com/c/test-session-123',
    pathname: '/c/test-session-123',
  };
  globalThis.document = {
    cookie: '',
    title: 'Test Chat - ChatGPT',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.fetch = async (path) => {
    if (path === '/api/auth/session') {
      return { ok: true, json: async () => ({ accessToken: 'tok' }) };
    }
    if (path.startsWith('/backend-api/conversation/')) {
      return { ok: true, json: async () => apiPayload };
    }
    throw new Error(`Unexpected fetch: ${path}`);
  };

  const src = await fs.readFile(new URL('../extension/src/content/chatgpt.js', import.meta.url), 'utf8');
  const fn = new Function(`return (${src.trim().replace(/;$/, '')})`);
  await fn();

  return () => new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (resp) => {
      if (resp?.ok) resolve(resp.data);
      else reject(new Error(resp?.error || 'failed'));
    });
  });
}

test('ChatGPT API extracts bar chart with missing marker in its own merged part, plus multi-series line chart', async () => {
  const payload = {
    title: 'Review Model Responses',
    current_node: 'a3',
    mapping: {
      root: { id: 'root', parent: null, message: null },
      u1: {
        id: 'u1',
        parent: 'root',
        message: { id: 'u1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Compare widths'] } },
      },
      a1: {
        id: 'a1',
        parent: 'u1',
        message: {
          id: 'a1',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Here is the width breakdown.'] },
          metadata: {
            content_references: [{
              type: 'client_defined_widget',
              category: 'visualization',
              matched_text: '\ue200missing\ue201',
              start_idx: 5,
              end_idx: 12,
              data: {
                widget_type: 'charts_widget_v2',
                language: 'recharts-json',
                content: {
                  title: 'Column Widths',
                  chartType: 'bar',
                  xKey: 'variant',
                  series: [
                    { key: 'min', label: 'Min', unit: 'px' },
                    { key: 'max', label: 'Max', unit: 'px' },
                  ],
                  data: [
                    { variant: 'A', min: 154, max: 195 },
                    { variant: 'B', min: 170, max: 195 },
                  ],
                },
              },
            }],
          },
        },
      },
      a2: {
        id: 'a2',
        parent: 'a1',
        message: {
          id: 'a2',
          author: { role: 'assistant' },
          content: {
            content_type: 'text',
            parts: ['Follow-up \ue200cite\ue202turn0\ue201 prose.\n\n\ue200viz1\ue201\n\nClosing note.'],
          },
          metadata: {
            content_references: [
              {
                matched_text: '\ue200cite\ue202turn0\ue201',
                items: [{ title: 'Example', url: 'https://example.com' }],
              },
              {
                type: 'client_defined_widget',
                category: 'visualization',
                matched_text: '\ue200viz1\ue201',
                data: {
                  widget_type: 'charts_widget_v2',
                  language: 'recharts-json',
                  content: JSON.stringify({
                    title: 'Quiz Trend',
                    chartType: 'line',
                    xKey: 'step',
                    series: [{ key: 'score', label: 'Score', axisId: 'y1' }],
                    axes: [{ id: 'y1', dimension: 'y', unit: '%' }],
                    data: [{ step: 1, score: 80 }, { step: 2, score: 95 }],
                    formattedData: [{ step: 1, score: '80%' }, { step: 2, score: '95%' }],
                  }),
                },
              },
            ],
          },
        },
      },
      a3: {
        id: 'a3',
        parent: 'a2',
        message: {
          id: 'a3',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Final summary.'] },
        },
      },
    },
  };

  const extract = await loadChatGPTExtractor(payload);
  const conv = await extract();
  assert.equal(conv.messages.length, 2);

  const asst = conv.messages[1];
  assert.equal(asst.components.length, 2);
  assert.equal(asst.components[0].data.rows[0].values[0].value, 154);
  assert.equal(asst.components[0].data.rows[0].values[1].value, 195);
  assert.equal(asst.components[0].data.rows[1].values[0].value, 170);
  assert.equal(asst.components[1].data.rows[1].values[0].display, '95%');
  assert.equal(asst.components[1].data.axes[0].unit, '%');

  // Prose from a1 stays intact, chart 0 sits after a1 (before a2), chart 1 sits inside a2, a3 prose stays at end.
  assert.match(
    asst.content,
    /^Here is the width breakdown\.\n\n\*\*Column Widths\*\*[\s\S]*Follow-up\s+\[Example\]\(https:\/\/example\.com\) prose\.\n\n\*\*Quiz Trend\*\*[\s\S]*Closing note\.\n\nFinal summary\.$/
  );
});

test('ChatGPT API deduplicates Mermaid code_block and writing_block, skips plain code, handles canmore and malformed widgets', async () => {
  const mermaidSrc = 'graph TD\n  A --> B';
  const docSrc = '# Spec\r\n\r\nDetails here.';
  const payload = {
    title: 'Review Background Hooks',
    current_node: 'a2',
    mapping: {
      root: { id: 'root', parent: null, message: null },
      u1: {
        id: 'u1',
        parent: 'root',
        message: { id: 'u1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Show diagram and doc'] } },
      },
      a1: {
        id: 'a1',
        parent: 'u1',
        message: {
          id: 'a1',
          author: { role: 'assistant' },
          content: {
            content_type: 'text',
            parts: [
              `Intro\n\n\`\`\`mermaid\n${mermaidSrc}\n\`\`\`\n\n\`\`\`js\nconst x = 1;\n\`\`\`\n\n# Spec\n\nDetails here.`,
            ],
          },
          metadata: {
            content_references: [
              {
                type: 'code_block',
                id: 'cb1',
                data: { language: 'mermaid', content: mermaidSrc },
              },
              {
                type: 'code_block',
                id: 'cb2',
                data: { language: 'js', content: 'const x = 1;' },
              },
              {
                type: 'writing_block',
                id: 'wb1',
                title: 'Spec Doc',
                content: docSrc,
              },
              {
                type: 'client_defined_widget',
                category: 'visualization',
                title: 'Broken Chart',
                data: { widget_type: 'charts_widget_v2', content: '{not-json' },
              },
            ],
          },
        },
      },
      a2: {
        id: 'a2',
        parent: 'a1',
        message: {
          id: 'a2',
          author: { role: 'assistant' },
          recipient: 'canmore.create_textdoc',
          content: {
            content_type: 'code',
            text: JSON.stringify({ name: 'plan.md', type: 'document', content: '# Canvas Plan\n\nReady.' }),
          },
        },
      },
    },
  };

  const extract = await loadChatGPTExtractor(payload);
  const conv = await extract();
  const asst = conv.messages[1];

  // Promoted: mermaid (cb1), writing_block (wb1), broken chart reference, and canmore doc; NOT plain js cb2.
  assert.equal(asst.components.length, 4);
  assert.equal(asst.components[0].kind, 'diagram');
  assert.equal(asst.components[1].kind, 'document');
  assert.equal(asst.components[2].capture.status, 'reference');
  assert.equal(asst.components[2].capture.reason, 'unsupported-payload');
  assert.equal(asst.components[3].source.type, 'canmore');

  // Mermaid and Spec appear once (not duplicated); plain js fence stays inline.
  assert.equal(asst.content.split('A --> B').length - 1, 1);
  assert.equal(asst.content.split('Details here.').length - 1, 1);
  assert.equal(asst.content.includes('const x = 1;'), true);
  assert.equal(asst.content.includes('Canvas Plan'), true);
});

test('ChatGPT API survives primitive data[] / null axes, CRLF mixed offsets, ordinary code_block marker, and xAxisLabel/valueSuffix', async () => {
  const payload = {
    title: 'Edge Cases',
    current_node: 'a2',
    mapping: {
      root: { id: 'root', parent: null, message: null },
      u1: {
        id: 'u1',
        parent: 'root',
        message: { id: 'u1', author: { role: 'user' }, content: { content_type: 'text', parts: ['Test'] } },
      },
      a1: {
        id: 'a1',
        parent: 'u1',
        message: {
          id: 'a1',
          author: { role: 'assistant' },
          content: {
            content_type: 'text',
            parts: [
              'Start\r\n\ue200chart_ok\ue201\r\nMiddle\r\n```mermaid\r\ngraph LR; X-->Y;\r\n```\r\nEnd\r\n\ue200code_plain\ue201',
            ],
          },
          metadata: {
            content_references: [
              {
                type: 'client_defined_widget',
                category: 'visualization',
                matched_text: '\ue200chart_ok\ue201',
                data: {
                  widget_type: 'charts_widget_v2',
                  language: 'recharts-json',
                  content: {
                    title: 'Suffix Chart',
                    chartType: 'bar',
                    xKey: 'item',
                    xAxisLabel: 'Item Name',
                    series: [{ key: 'w', label: 'Width', valueSuffix: 'px' }],
                    axes: [null, { id: 'y', dimension: 'y', unit: 'px' }],
                    data: [{ item: 'One', w: 195 }],
                  },
                },
              },
              {
                type: 'code_block',
                id: 'm1',
                data: { language: 'mermaid', content: 'graph LR; X-->Y;' },
              },
              {
                type: 'code_block',
                id: 'c1',
                matched_text: '\ue200code_plain\ue201',
                data: { language: 'js', content: 'const n = 1;' },
              },
              {
                type: 'client_defined_widget',
                category: 'visualization',
                title: 'Primitive Row Chart',
                data: {
                  widget_type: 'charts_widget_v2',
                  content: {
                    chartType: 'bar',
                    xKey: 'k',
                    series: [{ key: 'v', label: 'V' }],
                    axes: [null],
                    data: [42],
                  },
                },
              },
            ],
          },
        },
      },
      a2: {
        id: 'a2',
        parent: 'a1',
        message: {
          id: 'a2',
          author: { role: 'assistant' },
          content: { content_type: 'text', parts: ['Done.'] },
        },
      },
    },
  };

  const extract = await loadChatGPTExtractor(payload);
  const conv = await extract();
  const asst = conv.messages[1];

  // Suffix Chart (complete), Mermaid (complete), Primitive Row Chart (downgraded to reference, didn't throw!)
  assert.equal(asst.components.length, 3);
  assert.equal(asst.components[0].data.x.label, 'Item Name');
  assert.equal(asst.components[0].data.series[0].unit, 'px');
  assert.equal(asst.components[2].capture.status, 'reference');
  assert.equal(asst.components[2].capture.reason, 'unsupported-payload');

  // Ordinary code_block resolved to fence, not unsupported-payload; CRLF slicing left no stray chars.
  assert.equal(asst.content.includes('```js\nconst n = 1;\n```'), true);
  assert.equal(asst.content.includes('| Item Name | Width (px) |'), true);
  assert.equal(asst.content.includes('Middle\n\n```mermaid\ngraph LR; X-->Y;\n```\n\nEnd'), true);
  assert.equal(asst.content.includes('\r'), false);
});

test('ChatGPT DOM widget IDs stay distinct across remounts and nested Mermaid wrappers do not double-emit', async () => {
  // Minimal DOM element stub for extractDomComponents via messageFromUnit path.
  function makeEl({ tag = 'div', attrs = {}, text = '', children = [] } = {}) {
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      children,
      childNodes: children.length ? children : (text ? [{ nodeType: 3, nodeValue: text }] : []),
      parentElement: null,
      textContent: text,
      innerText: text,
      innerHTML: '',
      getAttribute: (k) => (k in attrs ? attrs[k] : null),
      hasAttribute: (k) => k in attrs,
      matches: (sel) => sel.split(',').some(s => {
        const t = s.trim();
        if (!t) return false;
        const tagPart = t.match(/^[a-z0-9_-]+/i)?.[0];
        if (tagPart && tag.toLowerCase() !== tagPart.toLowerCase()) return false;
        const attrParts = [...t.matchAll(/\[([^\]]+)\]/g)].map(m => m[1]);
        if (attrParts.length) {
          return attrParts.every(inner => {
            const [k, v] = inner.split('=');
            if (v !== undefined) return attrs[k] === v.replace(/^"|"$/g, '');
            return k in attrs;
          });
        }
        return !!tagPart;
      }),
      closest: () => null,
      querySelectorAll: (sel) => {
        const res = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (c.matches?.(sel)) res.push(c);
            walk(c);
          }
        };
        walk(el);
        return res;
      },
      querySelector: (sel) => el.querySelectorAll(sel)[0] || null,
      cloneNode: () => makeEl({ tag, attrs, text, children: [] }),
      remove: () => {},
    };
    for (const c of children) c.parentElement = el;
    return el;
  }

  // Verify nested [data-client-defined-widget] > [data-chatgpt-mermaid-preview] in unit.
  let listener = null;
  const mermaidCode = makeEl({ tag: 'code', text: 'graph TD; A-->B;' });
  const mermaidPre = makeEl({ tag: 'pre', children: [mermaidCode] });
  const mermaidWrap = makeEl({ attrs: { 'data-chatgpt-mermaid-preview': '' }, children: [mermaidPre] });
  const outerWidget = makeEl({ attrs: { 'data-client-defined-widget': 'diagram' }, children: [mermaidWrap] });
  const vizA = makeEl({ attrs: { 'data-client-defined-widget': 'visualization' } });
  const vizBAttrs = { 'data-client-defined-widget': 'visualization' };
  const vizB = makeEl({ attrs: vizBAttrs });

  let mountPhase = 1;
  const unitEl = makeEl({
    attrs: { 'data-chatgpt-search-unit-key': 'fallback-turn-0:0:assistant', 'data-dil-message-id': 'msg-1' },
    children: [outerWidget, vizA, vizB],
  });

  // Dynamically swap children between mount 1 (vizA + vizB) and mount 2 (vizB only).
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  globalThis.chrome = {
    runtime: {
      getURL: (p) => new URL(`../extension/${p}`, import.meta.url).href,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
  };
  globalThis.location = { href: 'https://chatgpt.com/c/dom-test', pathname: '/c/dom-test' };
  globalThis.fetch = async () => ({ ok: false, status: 404 });
  globalThis.getComputedStyle = () => ({ overflowY: 'visible', display: 'block', whiteSpace: 'normal', flexDirection: 'column' });
  globalThis.window = { scrollY: 0, scrollTo: () => {} };
  globalThis.document = {
    cookie: '',
    title: 'DOM Test - ChatGPT',
    body: makeEl(),
    documentElement: makeEl(),
    scrollingElement: { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
    querySelector: (sel) => {
      if (sel.includes('data-turn-key') || sel.includes('data-chatgpt-search-unit-key')) {
        return mountPhase === 1 ? unitEl : makeEl({
          attrs: { 'data-chatgpt-search-unit-key': 'fallback-turn-0:0:assistant', 'data-dil-message-id': 'msg-1' },
          children: [vizB],
        });
      }
      return null;
    },
    querySelectorAll: (sel) => {
      if (sel.includes('data-chatgpt-search-unit-key')) {
        return [mountPhase === 1 ? unitEl : makeEl({
          attrs: { 'data-chatgpt-search-unit-key': 'fallback-turn-0:0:assistant', 'data-dil-message-id': 'msg-1' },
          children: [vizB],
        })];
      }
      return [];
    },
  };

  const src = await fs.readFile(new URL('../extension/src/content/chatgpt.js', import.meta.url), 'utf8');
  const fn = new Function(`return (${src.trim().replace(/;$/, '')})`);
  await fn();

  const conv1 = await new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (r) => (r?.ok ? resolve(r.data) : reject(new Error(r?.error))));
  });
  const comps1 = conv1.messages[0].components;
  // outerWidget (containing mermaidWrap) + vizA + vizB = 3 components (NOT 4!).
  assert.equal(comps1.length, 3);
  const vizBId1 = comps1[2].id;
  assert.notEqual(vizBId1, comps1[1].id);

  mountPhase = 2;
  const conv2 = await new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (r) => (r?.ok ? resolve(r.data) : reject(new Error(r?.error))));
  });
  const vizBId2 = conv2.messages[0].components[0].id;
  // Chart B keeps the exact same ID even after Chart A disappeared!
  assert.equal(vizBId2, vizBId1);

  // Hydrating a label and a table keeps the same ID.
  vizBAttrs['aria-label'] = 'Chart B';
  const tbl = makeEl({
    tag: 'table',
    children: [
      makeEl({ tag: 'tr', children: [makeEl({ tag: 'th', text: 'K' }), makeEl({ tag: 'th', text: 'V' })] }),
      makeEl({ tag: 'tr', children: [makeEl({ tag: 'td', text: 'x' }), makeEl({ tag: 'td', text: '1' })] }),
    ],
  });
  vizB.children = [tbl];
  tbl.parentElement = vizB;
  const conv3 = await new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (r) => (r?.ok ? resolve(r.data) : reject(new Error(r?.error))));
  });
  assert.equal(conv3.messages[0].components[0].id, vizBId1);
  assert.equal(conv3.messages[0].components[0].data.shape, 'table');
});
