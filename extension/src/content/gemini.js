// Gemini (gemini.google.com) message extractor.
// Gemini uses Angular-style component tags; selectors target those component names.

(async () => {
  const { htmlToMarkdown } = await import(chrome.runtime.getURL('src/lib/markdown.js'));
  const { makeMessage, makeConversation } = await import(chrome.runtime.getURL('src/lib/schema.js'));
  const { makeComponent } = await import(chrome.runtime.getURL('src/lib/components.js'));

  const SELECTORS = {
    // Each conversation turn is a <user-query> followed by <model-response>.
    userQuery: 'user-query, .user-query-bubble-with-background',
    modelResponse: 'model-response, .model-response-text',
    // Inside the model response, the rendered Markdown lives in .markdown.
    modelMarkdown: '.markdown, message-content',
    userText: '.query-text, [data-test-id="user-prompt"]',
    // Thinking / drafts.
    thinking: 'thought-process, [data-test-id="thinking-block"]',
    // Native cards and preview/canvas components.
    weatherCard: 'old-weather-card, [data-test-id="weather-card"]',
    miniApp: 'mini-app, [data-test-id="mini-app"]',
    canvasChip: 'immersive-entry-chip, [data-test-id="immersive-entry-chip"], inline-preview',
  };

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  function findScrollRoot(fromEl) {
    let el = fromEl;
    while (el) {
      const cs = getComputedStyle(el);
      if ((cs.overflowY === 'auto' || cs.overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 4) return el;
      el = el.parentElement;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Gemini lazy-loads older turns when the conversation is scrolled to the
  // top. Keep scrolling up until the turn count stops growing, then restore
  // the user's position. Harmless on short chats (one pass, nothing loads).
  async function loadAllTurns() {
    const first = document.querySelector(SELECTORS.userQuery) || document.querySelector(SELECTORS.modelResponse);
    if (!first) return;
    const root = findScrollRoot(first);
    const saved = root.scrollTop;
    const count = () => document.querySelectorAll(`${SELECTORS.userQuery}, ${SELECTORS.modelResponse}`).length;
    let prev = -1, cur = count(), rounds = 0;
    while (cur !== prev && rounds < 60) {
      prev = cur;
      // Nudge so a scroll event fires even if we're already at the top.
      root.scrollTop = 1;
      await sleep(30);
      root.scrollTop = 0;
      // Give the loader a moment; poll for growth up to ~4s.
      const start = performance.now();
      while (performance.now() - start < 4000) {
        await sleep(100);
        if (count() > prev) break;
      }
      cur = count();
      rounds++;
    }
    if (cur !== prev) console.warn(`[DOM Daddy] Gemini: gave up after ${rounds} scroll rounds with ${cur} turns; export may be incomplete.`);
    root.scrollTop = saved;
  }

  async function extractGemini() {
    await loadAllTurns();
    // Walk turns in document order by selecting outermost nodes and sorting.
    const userNodes = Array.from(document.querySelectorAll(SELECTORS.userQuery))
      .filter(n => !n.parentElement?.closest(SELECTORS.userQuery));
    const modelNodes = Array.from(document.querySelectorAll(SELECTORS.modelResponse))
      .filter(n => !n.parentElement?.closest(SELECTORS.modelResponse));

    const all = [...userNodes.map(n => ({ n, role: 'user' })),
                 ...modelNodes.map(n => ({ n, role: 'assistant' }))];

    all.sort((a, b) => {
      if (a.n === b.n) return 0;
      const pos = a.n.compareDocumentPosition(b.n);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });

    const messages = all.map(({ n, role }, idx) => extractMessage(n, role, idx)).filter(Boolean);

    return makeConversation({
      source: 'gemini',
      title: getTitle(),
      url: location.href,
      sessionId: getSessionId(),
      messages,
    });
  }

  function getSessionId() {
    // /app/{id}
    const m = location.pathname.match(/\/app\/([^/?#]+)/);
    return m ? m[1] : '';
  }

  function collectVisibleTextTokens(root) {
    const tokens = [];
    const walk = (n) => {
      if (!n) return;
      if (n.nodeType === 3) {
        const t = (n.nodeValue || '').replace(/\s+/g, ' ').trim();
        if (t) tokens.push(t);
        return;
      }
      if (n.nodeType !== 1) return;
      const tag = n.tagName?.toLowerCase() || '';
      if (tag === 'svg' || tag === 'mat-icon' || tag === 'button') return;
      if (n.getAttribute?.('aria-hidden') === 'true') return;
      for (const c of n.childNodes || []) walk(c);
    };
    walk(root);
    return tokens;
  }

  function extractWeatherCard(card, id) {
    const title = card.querySelector('h1, h2, h3, [data-test-id="weather-location"], .location')?.textContent?.trim()
      || card.getAttribute('aria-label')?.trim()
      || 'Weather Forecast';
    const sourceText = card.querySelector('[data-test-id="weather-source"], .attribution, .source')?.textContent?.trim();
    const items = [...card.querySelectorAll('div[role="listitem"], li')];
    const rows = [];
    let hasTemp = false;
    let hasPrecip = false;
    let hasWind = false;

    for (const item of items) {
      let time = (item.querySelector('[data-test-id*="time"], .time, time')?.textContent || '').trim();
      let temp = (item.querySelector('[data-test-id*="temp"], .temperature, .temp')?.textContent || '').trim();
      let precip = (item.querySelector('[data-test-id*="precip"], .precipitation, .precip')?.textContent || '').trim();
      let wind = (item.querySelector('[data-test-id*="wind"], .wind')?.textContent || '').trim();

      if (!time || !temp || !precip) {
        const tokens = collectVisibleTextTokens(item);
        if (!time) time = tokens.find(t => /^(?:\d{1,2}(?::\d{2})?\s*(?:AM|PM)|Now)$/i.test(t)) || '';
        if (!temp) temp = tokens.find(t => /^-?\d+(?:\.\d+)?\s*°[CF]?$/i.test(t)) || '';
        if (!precip) precip = tokens.find(t => /^\d{1,3}\s*%$/.test(t)) || '';
        if (!wind) wind = tokens.find(t => /\d+\s*(?:m\/s|mph|km\/h|kt)\b/i.test(t)) || '';
      }

      if (!time && !temp && !precip && !wind) continue;
      if (temp) hasTemp = true;
      if (precip) hasPrecip = true;
      if (wind) hasWind = true;
      rows.push({ time, temp, precip, wind });
    }

    const columns = [{ key: 'time', label: 'Time' }];
    if (hasTemp) columns.push({ key: 'temp', label: 'Temperature' });
    if (hasPrecip) columns.push({ key: 'precip', label: 'Precipitation' });
    if (hasWind) columns.push({ key: 'wind', label: 'Wind' });

    const tableRows = rows.map(r => {
      const cells = [r.time ? { display: r.time } : {}];
      if (hasTemp) cells.push(r.temp ? { display: r.temp } : {});
      if (hasPrecip) cells.push(r.precip ? { display: r.precip } : {});
      if (hasWind) cells.push(r.wind ? { display: r.wind } : {});
      return cells;
    });

    return makeComponent({
      id,
      kind: 'card',
      title,
      ...(sourceText ? { summary: sourceText } : {}),
      source: { host: 'gemini.google.com', type: 'weather-card' },
      capture: tableRows.length
        ? { status: 'partial', method: 'dom', reason: 'display-values-only' }
        : { status: 'reference', method: 'dom', reason: 'source-unavailable' },
      ...(tableRows.length ? { data: { shape: 'table', columns, rows: tableRows } } : {}),
    });
  }

  function extractGeminiComponents(node, turnIdx) {
    const comps = [];
    let ord = 0;

    node.querySelectorAll(SELECTORS.weatherCard).forEach(card => {
      if (card.parentElement?.closest(SELECTORS.weatherCard)) return;
      comps.push(extractWeatherCard(card, `gem-t${turnIdx}-weather-${ord++}`));
    });

    node.querySelectorAll(SELECTORS.miniApp).forEach(app => {
      if (app.parentElement?.closest(SELECTORS.miniApp)) return;
      const title = app.querySelector('iframe')?.getAttribute('title')?.trim()
        || app.getAttribute('aria-label')?.trim()
        || app.querySelector('h1, h2, h3, .title, [data-test-id="title"]')?.textContent?.trim()
        || 'Interactive chart';
      const nativeId = app.getAttribute('data-app-id') || app.getAttribute('id') || undefined;
      comps.push(makeComponent({
        id: `gem-t${turnIdx}-miniapp-${ord++}`,
        kind: 'chart',
        title,
        url: location.href,
        source: { host: 'gemini.google.com', type: 'mini-app', ...(nativeId ? { nativeId } : {}) },
        capture: { status: 'reference', method: 'dom', reason: 'frame-unavailable' },
      }));
    });

    node.querySelectorAll(SELECTORS.canvasChip).forEach(chip => {
      if (chip.parentElement?.closest(SELECTORS.canvasChip)) return;
      if (chip.closest(SELECTORS.miniApp)) return;
      const title = chip.getAttribute('aria-label')?.trim()
        || chip.querySelector('.title, [data-test-id="title"], h1, h2, h3')?.textContent?.trim()
        || chip.textContent?.trim().split('\n')[0]?.slice(0, 120)
        || 'Canvas document';
      const nativeId = chip.getAttribute('data-artifact-id') || chip.getAttribute('data-id') || undefined;
      const version = chip.getAttribute('data-version')
        || chip.querySelector('[data-test-id*="version"], .version')?.textContent?.trim()
        || undefined;
      comps.push(makeComponent({
        id: `gem-t${turnIdx}-canvas-${ord++}`,
        kind: 'artifact',
        title,
        url: location.href,
        source: {
          host: 'gemini.google.com',
          type: 'canvas',
          ...(nativeId ? { nativeId } : {}),
          ...(version ? { version } : {}),
        },
        capture: { status: 'reference', method: 'dom', reason: 'source-unavailable' },
      }));
    });

    return comps;
  }

  function extractMessage(node, role, turnIdx = 0) {
    const components = role === 'assistant' ? extractGeminiComponents(node, turnIdx) : [];

    let contentEl;
    if (role === 'user') {
      contentEl = node.querySelector(SELECTORS.userText) || node;
    } else {
      contentEl = node.querySelector(SELECTORS.modelMarkdown) || node;
    }

    let reasoning;
    const thinkingEl = node.querySelector(SELECTORS.thinking);
    if (thinkingEl && role === 'assistant') {
      reasoning = htmlToMarkdown(thinkingEl.cloneNode(true));
    }

    const clone = contentEl.cloneNode(true);
    stripJunk(clone);
    if (thinkingEl) {
      clone.querySelectorAll(SELECTORS.thinking).forEach(el => el.remove());
    }
    if (components.length) {
      clone.querySelectorAll(`${SELECTORS.weatherCard}, ${SELECTORS.miniApp}, ${SELECTORS.canvasChip}`).forEach(el => el.remove());
    }

    const html = clone.innerHTML;
    const prose = htmlToMarkdown(clone).trim();
    if (!prose && !components.length) return null;

    const blocks = components.length
      ? [
          ...(prose ? [{ kind: 'markdown', text: prose }] : []),
          ...components.map(c => ({ kind: 'component', componentId: c.id })),
        ]
      : undefined;

    return makeMessage({
      role,
      content: prose || undefined,
      html,
      reasoning,
      blocks,
      components,
    });
  }

  function stripJunk(root) {
    const junkSelectors = [
      'button',
      '[role="button"]',
      'mat-icon',
      '.action-buttons',
      '[aria-label="Copy"]',
    ];
    junkSelectors.forEach(sel => {
      root.querySelectorAll(sel).forEach(el => el.remove());
    });
  }

  function getTitle() {
    // Gemini's active conversation title sits in the side rail.
    const active = document.querySelector(
      '[data-test-id="conversation"][aria-current="page"], .conversation.selected, .gds-title-s.selected'
    );
    if (active) {
      const t = active.textContent.trim();
      if (t) return t;
    }
    const docTitle = document.title.replace(/\s*[-–|]\s*Gemini\s*$/, '').trim();
    return docTitle || 'Gemini conversation';
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'EXTRACT') {
      extractGemini()
        .then(conv => sendResponse({ ok: true, data: conv }))
        .catch(err => sendResponse({ ok: false, error: String(err?.message || err) }));
      return true; // async
    }
  });
})();
