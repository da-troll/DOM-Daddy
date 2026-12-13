import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import { exportMarkdown, exportText } from '../extension/src/exporters/exporters.js';

function makeEl({ tag = 'div', attrs = {}, text = '', children = [] } = {}) {
  const classes = (attrs.class || '').split(/\s+/).filter(Boolean);
  const el = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    children,
    childNodes: children.length ? children : (text ? [{ nodeType: 3, nodeValue: text }] : []),
    parentElement: null,
    get textContent() {
      if (children.length) return children.map(c => c.textContent).join('');
      return text;
    },
    get innerText() { return el.textContent; },
    innerHTML: '',
    classList: { contains: (c) => classes.includes(c) },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    hasAttribute: (k) => k in attrs,
    matches: (sel) => sel.split(',').some(s => {
      const t = s.trim();
      if (!t) return false;
      if (t.startsWith('.')) return classes.includes(t.slice(1));
      const tagPart = t.match(/^[a-z0-9_-]+/i)?.[0];
      if (tagPart && tag.toLowerCase() !== tagPart.toLowerCase()) return false;
      const parts = [...t.matchAll(/\[([^\]]+)\]/g)].map(m => m[1]);
      if (parts.length) {
        return parts.every(inner => {
          const eqIdx = inner.indexOf('=');
          if (eqIdx !== -1) {
            const k = inner.slice(0, eqIdx).replace(/[~*]$/, '');
            const v = inner.slice(eqIdx + 1).replace(/^"|"$/g, '');
            if (inner[eqIdx - 1] === '~') return (attrs[k] || '').split(/\s+/).includes(v);
            return attrs[k] === v;
          }
          return inner in attrs;
        });
      }
      return !!tagPart;
    }),
    closest: (sel) => {
      let cur = el;
      while (cur) {
        if (cur.matches?.(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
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
    cloneNode: (deep) => {
      const clonedChildren = deep ? children.map(c => c.cloneNode(true)) : [];
      return makeEl({ tag, attrs: { ...attrs }, text, children: clonedChildren });
    },
    remove: () => {
      if (!el.parentElement) return;
      const idx = el.parentElement.children.indexOf(el);
      if (idx !== -1) el.parentElement.children.splice(idx, 1);
    },
    compareDocumentPosition: () => 0,
  };
  for (const c of children) c.parentElement = el;
  return el;
}

test('Gemini captures 16-row div[role="listitem"] weather card and deduplicates nested model-response', async () => {
  const hourlyItems = Array.from({ length: 16 }, (_, i) => {
    const hour = 8 + i;
    const label = hour < 12 ? `${hour} AM` : (hour === 12 ? '12 PM' : `${hour - 12} PM`);
    const temp = i === 0 ? '-1°' : `${i}°`;
    const precip = i === 0 ? '78%' : `${10 + i}%`;
    return makeEl({
      tag: 'div',
      attrs: { role: 'listitem' },
      children: [
        makeEl({ tag: 'span', text: label }),
        makeEl({ tag: 'svg' }),
        makeEl({ tag: 'span', text: temp }),
        makeEl({ tag: 'span', text: precip }),
      ],
    });
  });

  const weatherCard = makeEl({
    tag: 'old-weather-card',
    attrs: { 'data-test-id': 'weather-card' },
    children: [
      makeEl({ tag: 'h2', text: 'Södermalm Weather Forecast' }),
      makeEl({ tag: 'div', attrs: { role: 'list' }, children: hourlyItems }),
    ],
  });

  const miniApp = makeEl({
    tag: 'mini-app',
    attrs: { 'data-app-id': 'app-1' },
    children: [makeEl({ tag: 'iframe', attrs: { title: 'EuroBonus Gold Projection' } })],
  });

  const canvasChip = makeEl({
    tag: 'immersive-entry-chip',
    attrs: { 'data-artifact-id': 'canv-1', 'data-version': 'v3' },
    children: [makeEl({ tag: 'span', attrs: { class: 'title' }, text: 'Gold Plan' })],
  });

  const userNode = makeEl({
    tag: 'user-query',
    children: [makeEl({ tag: 'div', attrs: { class: 'query-text' }, text: 'Weather and charts?' })],
  });
  // Nest .model-response-text inside model-response to verify it is not extracted twice.
  const nestedInner = makeEl({
    tag: 'div',
    attrs: { class: 'model-response-text' },
    children: [makeEl({
      tag: 'div',
      attrs: { class: 'markdown' },
      children: [
        makeEl({ tag: 'p', text: 'Here is the forecast and projection.' }),
        weatherCard,
        miniApp,
        canvasChip,
      ],
    })],
  });
  const modelNode = makeEl({
    tag: 'model-response',
    children: [nestedInner],
  });

  // Wire document order comparison.
  userNode.compareDocumentPosition = (other) => (other === modelNode ? 4 : 0);
  modelNode.compareDocumentPosition = (other) => (other === userNode ? 2 : 0);

  let listener = null;
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_POSITION_FOLLOWING: 4, DOCUMENT_POSITION_PRECEDING: 2 };
  globalThis.chrome = {
    runtime: {
      getURL: (p) => new URL(`../extension/${p}`, import.meta.url).href,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
  };
  globalThis.location = { href: 'https://gemini.google.com/app/gem-123', pathname: '/app/gem-123' };
  globalThis.getComputedStyle = () => ({ overflowY: 'visible' });
  globalThis.document = {
    title: 'Gemini',
    scrollingElement: { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
    documentElement: { scrollTop: 0, scrollHeight: 100, clientHeight: 100 },
    querySelector: (sel) => (sel.includes('user-query') ? userNode : null),
    querySelectorAll: (sel) => {
      if (sel.includes('user-query') && sel.includes('model-response')) return [userNode, modelNode, nestedInner];
      if (sel.includes('user-query')) return [userNode];
      if (sel.includes('model-response')) return [modelNode, nestedInner];
      return [];
    },
  };

  const src = await fs.readFile(new URL('../extension/src/content/gemini.js', import.meta.url), 'utf8');
  const fn = new Function(`return (${src.trim().replace(/;$/, '')})`);
  await fn();

  const conv = await new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (r) => (r?.ok ? resolve(r.data) : reject(new Error(r?.error))));
  });

  assert.equal(conv.messages.length, 2);
  const asst = conv.messages[1];
  assert.equal(asst.components.length, 3);
  assert.equal(asst.components[0].kind, 'card');
  assert.equal(asst.components[0].data.rows.length, 16);
  assert.equal(asst.components[0].data.columns.some(c => c.key === 'wind'), false);
  assert.equal(asst.content.includes('| 8 AM | -1° | 78% |'), true);
  assert.equal(asst.components[1].title, 'EuroBonus Gold Projection');
  assert.equal(asst.components[1].capture.status, 'reference');
  assert.equal(asst.components[1].capture.reason, 'frame-unavailable');
  assert.equal(asst.components[2].source.version, 'v3');
});

test('Claude deduplicates icon/title controls per row, preserves cross-turn refs, and suppresses duplicate Attachments', async () => {
  const makeAsstRow = (pos, text) => makeEl({
    tag: 'div',
    attrs: { role: 'article', 'aria-posinset': String(pos), 'aria-setsize': '2' },
    children: [makeEl({
      tag: 'div',
      attrs: { 'data-is-streaming': 'false' },
      children: [
        makeEl({ tag: 'p', text }),
        // Icon-only control + titled control for same artifact ID in one row
        makeEl({ tag: 'div', attrs: { 'data-opens-artifact': 'art-42', 'aria-label': '' } }),
        makeEl({ tag: 'div', attrs: { 'data-opens-artifact': 'art-42' }, text: 'Wit by Bit' }),
      ],
    })],
  });

  const row1 = makeAsstRow(1, 'First turn.');
  const row2 = makeAsstRow(2, 'Second turn.');
  const list = makeEl({
    attrs: { 'data-testid': 'transcript-list' },
    children: [row1, row2],
  });

  let listener = null;
  globalThis.Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  globalThis.chrome = {
    runtime: {
      getURL: (p) => new URL(`../extension/${p}`, import.meta.url).href,
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
  };
  globalThis.location = { href: 'https://claude.ai/chat/cl-99', pathname: '/chat/cl-99' };
  globalThis.getComputedStyle = () => ({ overflowY: 'visible' });
  const genericPanel = makeEl({
    attrs: { 'data-testid': 'artifact-panel' },
    children: [makeEl({ attrs: { class: 'markdown' }, text: 'Unidentified drawer text' })],
  });
  let scrollTop = 0;
  let polls = 0;
  const scroller = {
    scrollHeight: 600,
    clientHeight: 100,
    get scrollTop() { return scrollTop; },
    set scrollTop(value) {
      scrollTop = Math.min(value, 500);
      polls = 0;
    },
  };
  globalThis.document = {
    title: 'Wit by Bit - Claude',
    scrollingElement: scroller,
    querySelector: (sel) => {
      if (sel === '[data-testid="transcript-list"]') return list;
      if (sel.includes('aria-posinset')) return row1;
      if (sel.includes('artifact-panel')) return genericPanel;
      return null;
    },
    querySelectorAll: (sel) => {
      // The next row mounts on the second poll at this scroll position.
      if (sel.includes('aria-posinset')) return scrollTop === 200 && polls >= 2 ? [row1, row2] : [row1];
      return [];
    },
  };

  const src = await fs.readFile(new URL('../extension/src/content/claude.js', import.meta.url), 'utf8');
  const fn = new Function('setTimeout', `return (${src.trim().replace(/;$/, '')})`);
  await fn(callback => {
    polls++;
    callback();
  });

  const conv = await new Promise((resolve, reject) => {
    listener({ type: 'EXTRACT' }, {}, (r) => (r?.ok ? resolve(r.data) : reject(new Error(r?.error))));
  });

  assert.equal(conv.messages.length, 2);
  assert.equal(scroller.scrollTop, 0);
  assert.equal(conv.messages[0].components.length, 1);
  assert.equal(conv.messages[1].components.length, 1);
  assert.equal(conv.messages[0].components[0].capture.status, 'reference');
  assert.equal(conv.messages[1].components[0].capture.status, 'reference');
  assert.equal(conv.messages[0].attachments[0].componentId, conv.messages[0].components[0].id);

  // Markdown and Text should NOT print *Attachments: Wit by Bit* when paired with componentId.
  const md = await exportMarkdown(conv).blob.text();
  assert.equal(md.includes('*Attachments:'), false);
  const txt = await exportText(conv).blob.text();
  assert.equal(txt.includes('Attachments:'), false);
});
