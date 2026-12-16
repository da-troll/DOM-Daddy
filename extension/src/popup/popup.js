import {
  exportMarkdown,
  exportText,
  exportJSON,
  exportCSV,
  exportProfileMarkdown,
  exportProfileText,
  exportProfileJSON,
  exportProfileCSV,
  exportArticleMarkdown,
  exportArticleText,
  exportArticleJSON,
  exportArticleCSV,
} from '../exporters/exporters.js';
import { prettySource } from '../lib/schema.js';

// Site registry: hostname → { source, kind, content script path, optional pageReady check }.
// pageReady gates extraction so we can show actionable hints (e.g. "open the
// experience details page first" for LinkedIn) instead of a generic error.
//
// Hosts NOT in this registry fall through to RawMode (generic extraction via
// vendored Defuddle + tiered fallbacks). RawMode treats the page as
// `kind: 'article'` and reuses the four format buttons.
const SITES = {
  'chatgpt.com':         { source: 'chatgpt',    kind: 'conversation', script: 'src/content/chatgpt.js' },
  'chat.openai.com':     { source: 'chatgpt',    kind: 'conversation', script: 'src/content/chatgpt.js' },
  'claude.ai':           { source: 'claude',     kind: 'conversation', script: 'src/content/claude.js' },
  'gemini.google.com':   { source: 'gemini',     kind: 'conversation', script: 'src/content/gemini.js' },
  'aistudio.google.com': { source: 'aistudio',   kind: 'conversation', script: 'src/content/aistudio.js', refreshOnExport: false },
  // Google AI Mode lives on ordinary google.com search URLs (?udm=50, or a
  // thread id in ?mtid=). Any other google.com page falls through to RawMode.
  'www.google.com': {
    source: 'aimode',
    kind: 'conversation',
    script: 'src/content/aimode.js',
    pageReady: (url) => { const p = new URL(url).searchParams; return p.get('udm') === '50' || p.has('mtid'); },
    rawModeWhenNotReady: true,
  },
  'www.perplexity.ai':   { source: 'perplexity', kind: 'conversation', script: 'src/content/perplexity.js' },
  'perplexity.ai':       { source: 'perplexity', kind: 'conversation', script: 'src/content/perplexity.js' },
  'www.linkedin.com':    {
    source: 'linkedin',
    kind: 'profile',
    script: 'src/content/linkedin.js',
    pageReady: (url) => /^\/in\/[^/]+\/details\/experience\/?$/.test(new URL(url).pathname),
    // pageHint is a function of `actionUrl` — when there's no slug in the URL
    // (e.g. /feed/) we can't build a "take me there" link, so the copy must
    // tell the user to navigate manually first.
    pageHint: (actionUrl) => actionUrl
      ? [
          { text: 'DOM Daddy only grabs the ' },
          { text: 'Experience details', italic: true },
          { text: ' page. Click below to navigate there.' },
        ]
      : [
          { text: 'DOM Daddy only grabs the ' },
          { text: 'Experience details', italic: true },
          { text: " page. Navigate to a person's profile page and re-open DOM Daddy to initiate an export." },
        ],
    pageHintAction: (url) => {
      const m = new URL(url).pathname.match(/^\/in\/([^/]+)/);
      return m ? `https://www.linkedin.com/in/${m[1]}/details/experience/` : null;
    },
  },
};

// Synthetic site entry for RawMode — used as `cachedSite` after Analyze.
const RAWMODE_SITE = {
  source: 'rawmode',
  kind: 'article',
  script: 'src/content/rawmode.js',
  refreshOnExport: false,
};

const els = {
  status:        document.getElementById('status'),
  refreshBtn:    document.getElementById('refresh-btn'),
  context:       document.getElementById('context'),
  metaTitle:     document.getElementById('meta-title'),
  metaSub:       document.getElementById('meta-sub'),
  configure:     document.getElementById('configure'),
  options:       document.getElementById('options'),
  extractZone:   document.getElementById('extract-zone'),
  extractHead:   document.getElementById('extract-head'),
  modeHint:      document.getElementById('mode-hint'),
  formats:       document.getElementById('formats'),
  mode:          document.getElementById('mode'),
  modeDownload:  document.getElementById('mode-download'),
  modeClipboard: document.getElementById('mode-clipboard'),
  optReasoning:  document.getElementById('opt-reasoning'),
  defaultFmt:    document.getElementById('default-fmt'),
  analyzeBtn:    document.getElementById('analyze-btn'),
  fmtTxt:        document.querySelector('button.fmt[data-format="txt"]'),
  fmtJson:       document.querySelector('button.fmt[data-format="json"]'),
  fmtCsv:        document.querySelector('button.fmt[data-format="csv"]'),
  hint:          document.getElementById('hint'),
  hintAction:    document.getElementById('hint-action'),
};

let cachedData = null;
let cachedSite = null;
let cachedTab = null;

// Bumped on every detect/extract pass. A pass whose generation is no longer
// current (the user hit refresh while it was still scrolling the page) drops
// its result instead of overwriting the newer one.
let generation = 0;
let refreshing = false;

// Global toggle: 'clipboard' (copy the built output — the default) or
// 'download' (save a file). Persisted in chrome.storage.local so it survives
// popup closes and browser restarts, and applies across every supported site.
const MODE_KEY = 'exportMode';
let exportMode = 'clipboard';

init();

async function init() {
  await loadExportMode();
  els.mode?.addEventListener('click', onModeClick);
  els.formats.addEventListener('click', onFormatClick);
  els.analyzeBtn?.addEventListener('click', onAnalyzeClick);
  els.refreshBtn?.addEventListener('click', onRefreshClick);
  await detectAndExtract();
}

// Refresh button: re-run the whole detect → extract pass against the page as
// it is *now*. Chats keep growing after the popup first read them, and SPAs
// can navigate to a different thread without a page load, so re-query the tab
// too rather than reusing cachedTab. On RawMode this re-analyzes immediately
// (the click is the opt-in the Analyze button would otherwise ask for).
async function onRefreshClick() {
  if (refreshing) return;
  refreshing = true;
  els.refreshBtn.disabled = true;
  els.refreshBtn.classList.add('is-spinning');
  try {
    await detectAndExtract({ forceRawMode: true, forceExtract: true });
  } finally {
    refreshing = false;
    els.refreshBtn.disabled = false;
    els.refreshBtn.classList.remove('is-spinning');
  }
}

async function detectAndExtract({ forceRawMode = false, forceExtract = false } = {}) {
  const gen = ++generation;

  const tab = await getActiveTab();
  if (gen !== generation) return;
  cachedTab = tab;
  if (!tab?.url) {
    resetUI();
    setStatus('No active tab', 'error');
    return;
  }

  let host;
  try { host = new URL(tab.url).hostname; }
  catch { host = ''; }

  let site = SITES[host];
  // Hosts that are only "supported" on some URLs (Google AI Mode on
  // google.com) drop to RawMode everywhere else instead of showing a hint.
  if (site?.rawModeWhenNotReady && site.pageReady && !site.pageReady(tab.url)) site = undefined;

  if (!site) {
    // Unsupported host → RawMode.
    await initRawMode(tab, gen, { force: forceRawMode });
    return;
  }

  cachedSite = site;

  if (site.pageReady && !site.pageReady(tab.url)) {
    // Wrong-page branch: force-hide formats + options so they can't bleed
    // through under the hint, and show the hint with action. pageHint can be
    // a function that adapts copy based on whether we have an actionable URL.
    resetUI();
    setStatus(`Detected: ${prettySource(site.source)}`, 'detect');
    const actionUrl = site.pageHintAction?.(tab.url);
    const hint = typeof site.pageHint === 'function' ? site.pageHint(actionUrl) : site.pageHint;
    showHint(hint, actionUrl, site);
    return;
  }

  // Conversation hosts scroll the page during extraction. Defer the scroll pass
  // until the user actually clicks one of the four format buttons (or explicitly
  // hits Refresh) so opening the popup never auto-scrolls the page or causes a
  // double-scroll on export.
  if (site.kind === 'conversation' && !forceExtract) {
    cachedData = null;
    els.hint.hidden = true;
    els.hintAction.hidden = true;
    setStatus(`Detected: ${prettySource(site.source)}`, 'detect');
    populatePendingMeta(tab, site);
    configureUI(site);
    revealFormatButtons();
    return;
  }

  // Leave the previous result on screen while re-extracting (a long thread
  // takes 20–60 s); only the status line says a pass is running.
  if (cachedData) setStatus('Refreshing…');
  else setStatus('Extracting…');
  await runExtractionFlow(tab, site, gen);
}

function populatePendingMeta(tab, site) {
  const rawTitle = (tab?.title || '')
    .replace(/^ChatGPT\s*[-–—|]\s*/i, '')
    .replace(/\s*[-–—|]\s*(?:ChatGPT|Claude|Google\s+Gemini|Gemini|Google\s+AI\s+Studio|Perplexity)\s*$/i, '')
    .trim();
  const title = rawTitle || `${prettySource(site.source)} conversation`;
  els.metaTitle.textContent = title;
  els.metaTitle.title = title;
  els.metaSub.textContent = `Select a format to extract · ${prettySource(site.source)}`;
  els.metaTitle.hidden = false;
  els.metaSub.hidden = false;
  if (els.context) els.context.hidden = false;
  updateModeHint();
}

async function runExtractionFlow(tab, site, gen) {
  try {
    // For profile pages (LinkedIn) the experience list hydrates AFTER the
    // page-load event, so a one-shot extraction can land on an empty DOM.
    // Poll with short retries until the entries appear or we time out.
    const data = site.kind === 'profile'
      ? await extractWithRetry(tab.id, site, { maxAttempts: 12, intervalMs: 500 })
      : await requestExtraction(tab.id, site);
    if (gen !== generation) return;
    if (!isUseful(data, site.kind)) {
      resetUI();
      setStatus('Nothing to export on this page', 'error');
      return;
    }
    cachedData = data;
    els.hint.hidden = true;
    els.hintAction.hidden = true;
    setStatus(`Detected: ${prettySource(site.source)}`, 'detect');
    populateMeta(data, site);
    configureUI(site);
    revealFormatButtons();
  } catch (err) {
    if (gen !== generation) return;
    resetUI();
    setStatus('Could not read this page', 'error');
    console.error(err);
  }
}

// ---------- RawMode ----------

async function initRawMode(tab, gen, { force = false } = {}) {
  cachedSite = RAWMODE_SITE;

  // Reopening the popup on a page that was already analyzed (same tab + URL)
  // re-analyzes automatically — the page may have changed since (a chat on a
  // host we don't special-case keeps growing on the same URL). The cached
  // snapshot is shown meanwhile so the popup is usable immediately.
  const cached = force ? null : await sessionGet(rawmodeKey(tab));
  if (gen !== generation) return;
  if (cached && isUseful(cached, 'article')) {
    cachedData = cached;
    populateMeta(cached, RAWMODE_SITE);
    configureUI(RAWMODE_SITE);
    revealFormatButtons();
  }

  if (cached || force) {
    await analyzeRawMode(gen);
    return;
  }

  // Never analyzed → show the single Analyze Page button spanning both grid columns.
  showAnalyzeButton();
  setStatus('Unknown site. Using RawMode...', 'raw');
  els.analyzeBtn.disabled = false;
}

function showAnalyzeButton() {
  resetUI();
  if (els.extractZone) {
    els.extractZone.hidden = false;
    els.extractZone.classList.add('extract-zone--plain');
  }
  els.formats.hidden = false;
  els.analyzeBtn.hidden = false;
}

function onAnalyzeClick() {
  if (!cachedTab?.id) return;
  els.analyzeBtn.disabled = true;
  analyzeRawMode(++generation);
}

async function analyzeRawMode(gen) {
  const tab = cachedTab;
  const hadData = !!cachedData;
  setStatus(hadData ? 'Refreshing…' : 'Analyzing…');

  try {
    const data = await injectAndExtract(tab.id, RAWMODE_SITE.script);
    if (gen !== generation) return;
    if (!isUseful(data, 'article')) {
      if (!hadData) { showAnalyzeButton(); }
      els.analyzeBtn.disabled = false;
      setStatus('Nothing to extract on this page', 'error');
      return;
    }
    cachedData = data;
    await sessionSet(rawmodeKey(tab), data);
    populateMeta(data, RAWMODE_SITE);
    configureUI(RAWMODE_SITE);
    revealFormatButtons();
    setStatus(`Detected: ${data.hostname || 'page'} · RawMode`, 'detect');
  } catch (err) {
    if (gen !== generation) return;
    const msg = String(err?.message || err);
    if (/cannot access|chrome:|chrome-extension:|edge:/i.test(msg)) {
      setStatus("Can't analyze this page", 'error');
    } else {
      setStatus('Analysis failed', 'error');
    }
    if (!hadData) { showAnalyzeButton(); }
    els.analyzeBtn.disabled = false;
    console.error(err);
  }
}

function rawmodeKey(tab) {
  return `rawmode:${tab.id}:${tab.url}`;
}

async function injectAndExtract(tabId, file) {
  await chrome.scripting.executeScript({ target: { tabId }, files: [file] });
  return await sendExtractMessage(tabId);
}

async function sessionGet(key) {
  try {
    const out = await chrome.storage.session.get(key);
    return out?.[key] || null;
  } catch { return null; }
}

async function sessionSet(key, value) {
  try { await chrome.storage.session.set({ [key]: value }); }
  catch { /* non-fatal */ }
}

// ---------- UI helpers ----------

function isUseful(data, kind) {
  if (!data) return false;
  if (kind === 'conversation') return !!data.messages?.length;
  if (kind === 'profile')      return !!data.experiences?.length;
  if (kind === 'article')      return !!data.content;
  return false;
}

function formatComponentSummary(messages) {
  let total = 0;
  let refs = 0;
  for (const m of messages || []) {
    for (const c of m.components || []) {
      total++;
      if (c.capture?.status === 'reference') refs++;
    }
  }
  if (!total) return '';
  const dataCount = total - refs;
  if (refs === total) return `${refs} ref${refs === 1 ? '' : 's'}`;
  if (refs === 0) return `${total} component${total === 1 ? '' : 's'}`;
  return `${dataCount} component${dataCount === 1 ? '' : 's'}, ${refs} ref${refs === 1 ? '' : 's'}`;
}

function populateMeta(data, site) {
  if (site.kind === 'conversation') {
    els.metaTitle.textContent = data.title;
    els.metaTitle.title = data.title;
    const n = data.messages.length;
    const compSummary = formatComponentSummary(data.messages);
    els.metaSub.textContent = `${n} message${n === 1 ? '' : 's'} · ${prettySource(data.source)}${compSummary ? ` · ${compSummary}` : ''}`;
  } else if (site.kind === 'profile') {
    els.metaTitle.textContent = data.name || 'Profile';
    els.metaTitle.title = data.name || '';
    const companies = data.experiences.length;
    const roles = data.experiences.reduce((s, e) => s + (e.roles?.length || 0), 0);
    els.metaSub.textContent = `${companies} compan${companies === 1 ? 'y' : 'ies'} · ${roles} role${roles === 1 ? '' : 's'} · ${prettySource(data.source)}`;
  } else if (site.kind === 'article') {
    els.metaTitle.textContent = data.title || 'Untitled';
    els.metaTitle.title = data.title || '';
    const wc = data.wordCount || 0;
    const tierLabel = data.extractorTier ? ` (${data.extractorTier})` : '';
    els.metaSub.textContent = `${wc.toLocaleString()} words · ${data.hostname || ''} · ${prettySource(data.source)}${tierLabel}`;
  }
  els.metaTitle.hidden = false;
  els.metaSub.hidden = false;
  if (els.context) els.context.hidden = false;
  updateModeHint();
}

function configureUI(site) {
  // Reasoning checkbox: only for conversations (chats with thinking blocks).
  // Hidden for both profile (LinkedIn) and article (RawMode).
  els.options.hidden = site.kind !== 'conversation';
}

function revealFormatButtons() {
  if (els.configure) els.configure.hidden = false;
  if (els.extractZone) {
    els.extractZone.hidden = false;
    els.extractZone.classList.remove('extract-zone--plain');
  }
  if (els.extractHead) els.extractHead.hidden = false;
  els.formats.hidden = false;
  if (els.mode)       els.mode.hidden = false;
  if (els.analyzeBtn) els.analyzeBtn.hidden = true;
  if (els.defaultFmt) els.defaultFmt.hidden = false;
  if (els.fmtTxt)     els.fmtTxt.hidden = false;
  if (els.fmtJson)    els.fmtJson.hidden = false;
  if (els.fmtCsv)     els.fmtCsv.hidden = false;
  updateModeHint();
}

function hideExportUI() {
  if (els.configure) els.configure.hidden = true;
  if (els.extractZone) els.extractZone.hidden = true;
  if (els.extractHead) els.extractHead.hidden = true;
  els.formats.hidden = true;
  els.options.hidden = true;
  if (els.mode) els.mode.hidden = true;
  if (els.analyzeBtn) els.analyzeBtn.hidden = true;
  if (els.defaultFmt) els.defaultFmt.hidden = true;
  if (els.fmtTxt)     els.fmtTxt.hidden = true;
  if (els.fmtJson)    els.fmtJson.hidden = true;
  if (els.fmtCsv)     els.fmtCsv.hidden = true;
}

// Back to the bare header — used before a refresh lands on a different state
// (error, hint, Analyze) so nothing from the previous pass lingers.
function resetUI() {
  cachedData = null;
  hideExportUI();
  if (els.context) els.context.hidden = true;
  els.metaTitle.hidden = true;
  els.metaSub.hidden = true;
  if (els.hint)       els.hint.hidden = true;
  if (els.hintAction) els.hintAction.hidden = true;
}

// ---------- Export-mode toggle (download vs clipboard) ----------

async function loadExportMode() {
  try {
    const out = await chrome.storage.local.get(MODE_KEY);
    if (out?.[MODE_KEY] === 'clipboard' || out?.[MODE_KEY] === 'download') {
      exportMode = out[MODE_KEY];
    }
  } catch { /* fall back to the default 'download' */ }
  reflectMode();
}

function updateModeHint() {
  if (!els.modeHint) return;
  if (exportMode === 'clipboard') {
    els.modeHint.textContent = 'Copies to clipboard';
    return;
  }
  const source = cachedData?.source || cachedSite?.source || 'export';
  const date = new Date().toISOString().slice(0, 10);
  els.modeHint.textContent = `${source}-${date}.{ext}`;
}

function reflectMode() {
  const clip = exportMode === 'clipboard';
  els.modeDownload?.classList.toggle('is-active', !clip);
  els.modeClipboard?.classList.toggle('is-active', clip);
  els.modeDownload?.setAttribute('aria-selected', String(!clip));
  els.modeClipboard?.setAttribute('aria-selected', String(clip));
  els.modeDownload?.setAttribute('aria-pressed', String(!clip));
  els.modeClipboard?.setAttribute('aria-pressed', String(clip));
  els.formats?.classList.toggle('is-download', !clip);
  updateModeHint();
}

function onModeClick(e) {
  const btn = e.target.closest('button[data-mode]');
  if (!btn) return;
  const mode = btn.dataset.mode;
  if ((mode !== 'download' && mode !== 'clipboard') || mode === exportMode) return;
  exportMode = mode;
  reflectMode();
  chrome.storage.local.set({ [MODE_KEY]: mode }).catch(() => { /* non-fatal */ });
}

function showHint(hint, actionUrl, site) {
  if (!els.hint) return;
  // Clear and rebuild — never set innerHTML from a string.
  els.hint.replaceChildren();
  if (!hint) {
    els.hint.hidden = true;
  } else if (Array.isArray(hint)) {
    for (const tok of hint) {
      if (tok.italic) {
        const em = document.createElement('em');
        em.textContent = tok.text || '';
        els.hint.appendChild(em);
      } else {
        els.hint.appendChild(document.createTextNode(tok.text || ''));
      }
    }
    els.hint.hidden = false;
  } else {
    els.hint.textContent = String(hint);
    els.hint.hidden = false;
  }

  if (els.hintAction) {
    if (actionUrl) {
      els.hintAction.hidden = false;
      // Chrome action popups close when the active tab navigates — a hard
      // platform constraint, no workaround. Background-tab + extract-then-
      // close fails because LinkedIn defers React hydration on inactive tabs.
      // So: just navigate. Popup closes; when the user re-opens it on the
      // loaded experience page, init() picks up automatically and (with the
      // hydration-retry below) reliably finds the experience entries.
      els.hintAction.onclick = () => chrome.tabs.update(cachedTab.id, { url: actionUrl });
    } else {
      els.hintAction.hidden = true;
    }
  }
}

async function extractWithRetry(tabId, site, { maxAttempts = 12, intervalMs = 500 } = {}) {
  let last = null;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const data = await requestExtraction(tabId, site);
      if (isUseful(data, site.kind)) return data;
      last = data;
    } catch (err) {
      // Content script may not yet be ready; requestExtraction's fallback
      // re-injects, but the SPA itself may still be hydrating. Keep retrying.
      console.debug('[DOM Daddy] extract attempt', i + 1, 'failed:', err);
    }
    if (i < maxAttempts - 1) await new Promise(r => setTimeout(r, intervalMs));
  }
  return last;
}

// ---------- Format-click + downloads ----------

function setFormatButtonsDisabled(disabled) {
  for (const el of [els.defaultFmt, els.fmtTxt, els.fmtJson, els.fmtCsv]) {
    if (el) el.disabled = disabled;
  }
}

async function onFormatClick(e) {
  const btn = e.target.closest('button.fmt');
  if (!btn || !cachedSite || !cachedTab?.id) return;
  if (btn.id === 'analyze-btn') return; // analyze has its own handler

  const format = btn.dataset.format;

  // Run extraction once when the user picks a format (if we haven't extracted
  // yet for this popup session). Subsequent format clicks reuse `cachedData`
  // without scrolling again unless the user explicitly hits Refresh.
  if (!cachedData && !refreshing) {
    const snap = { gen: generation, tabId: cachedTab.id, url: cachedTab.url };
    setFormatButtonsDisabled(true);
    setStatus('Extracting…');
    try {
      const fresh = await requestExtraction(snap.tabId, cachedSite);
      if (snap.gen !== generation || cachedTab?.id !== snap.tabId || cachedTab?.url !== snap.url) return;
      if (!isUseful(fresh, cachedSite.kind)) {
        resetUI();
        setStatus('Nothing to export on this page', 'error');
        return;
      }
      cachedData = fresh;
      populateMeta(fresh, cachedSite);
    } catch (err) {
      if (snap.gen !== generation || cachedTab?.id !== snap.tabId || cachedTab?.url !== snap.url) return;
      setStatus('Could not read this page', 'error');
      console.error(err);
      return;
    } finally {
      setFormatButtonsDisabled(false);
    }
  }

  if (!cachedData) return;

  // Content is fully built at this point. Only the final delivery differs
  // between the two modes.
  const result = runExport(cachedData, cachedSite.kind, format);
  if (!result) return;

  if (exportMode === 'clipboard') {
    const outcome = await copyToClipboard(result.blob);
    if (outcome.copied) {
      setStatus(`Copied ${format.toUpperCase()} to clipboard`, 'ok');
    } else {
      setStatus('Copy failed', 'error');
    }
    return;
  }

  const outcome = await downloadBlob(result.filename, result.blob);
  if (outcome.saved) {
    setStatus(`Saved ${outcome.filename || result.filename}`, 'ok');
  } else if (outcome.canceled) {
    setStatus('Canceled', 'ok');
  } else {
    setStatus('Download failed', 'error');
  }
}

// Copy the built export text to the clipboard. The exporters return text-based
// blobs (Markdown / plain text / JSON / CSV), so we read the blob back as text
// rather than re-deriving it — the clipboard gets byte-for-byte what a download
// would have contained.
async function copyToClipboard(blob) {
  let text;
  try {
    text = await blob.text();
  } catch (err) {
    console.error(err);
    return { copied: false };
  }

  // CSV exports prepend a UTF-8 BOM so Excel opens the file as UTF-8. On the
  // clipboard that BOM is just an invisible stray character, so drop it.
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);

  try {
    await navigator.clipboard.writeText(text);
    return { copied: true };
  } catch (err) {
    // A slow refreshOnExport re-extract can outlast the click's transient user
    // activation, which the async Clipboard API requires. Fall back to the
    // execCommand path, which only needs the popup document to be focused.
    console.debug('[DOM Daddy] clipboard.writeText failed, trying execCommand', err);
  }

  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return { copied: ok };
  } catch (err) {
    console.error(err);
    return { copied: false };
  }
}

function runExport(data, kind, format) {
  if (kind === 'conversation') {
    const opts = { includeReasoning: els.optReasoning?.checked };
    switch (format) {
      case 'md':   return exportMarkdown(data, opts);
      case 'txt':  return exportText(data);
      case 'json': return exportJSON(data);
      case 'csv':  return exportCSV(data);
    }
  } else if (kind === 'profile') {
    switch (format) {
      case 'md':   return exportProfileMarkdown(data);
      case 'txt':  return exportProfileText(data);
      case 'json': return exportProfileJSON(data);
      case 'csv':  return exportProfileCSV(data);
    }
  } else if (kind === 'article') {
    switch (format) {
      case 'md':   return exportArticleMarkdown(data);
      case 'txt':  return exportArticleText(data);
      case 'json': return exportArticleJSON(data);
      case 'csv':  return exportArticleCSV(data);
    }
  }
  return null;
}

async function downloadBlob(filename, blob) {
  const url = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({ url, filename, saveAs: true });
    if (typeof downloadId !== 'number') {
      return { saved: false, canceled: true };
    }
    return await waitForDownload(downloadId);
  } catch (err) {
    const msg = String(err?.message || err).toLowerCase();
    if (msg.includes('cancel')) return { saved: false, canceled: true };
    console.error(err);
    return { saved: false, canceled: false };
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

function waitForDownload(downloadId) {
  return new Promise(resolve => {
    const onChanged = (delta) => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === 'complete') {
        chrome.downloads.onChanged.removeListener(onChanged);
        chrome.downloads.search({ id: downloadId }, (items) => {
          const final = items?.[0]?.filename || '';
          const base = final.split(/[/\\]/).pop() || '';
          resolve({ saved: true, filename: base });
        });
      } else if (delta.state?.current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(onChanged);
        const reason = delta.error?.current || '';
        const canceled = /USER_CANCELED|CANCELED/i.test(reason);
        resolve({ saved: false, canceled });
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
  });
}

async function requestExtraction(tabId, site) {
  try {
    return await sendExtractMessage(tabId);
  } catch (err) {
    // Likely the content script wasn't injected yet (extension installed
    // after the tab was already open). Inject programmatically and retry.
    if (!site?.script) throw err;
    await chrome.scripting.executeScript({ target: { tabId }, files: [site.script] });
    return await sendExtractMessage(tabId);
  }
}

function sendExtractMessage(tabId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, { type: 'EXTRACT' }, (resp) => {
      const lastErr = chrome.runtime.lastError;
      if (lastErr) return reject(new Error(lastErr.message));
      if (!resp?.ok) return reject(new Error(resp?.error || 'extraction failed'));
      resolve(resp.data);
    });
  });
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function setStatus(text, kind = '') {
  els.status.textContent = text;
  els.status.className = 'status' + (kind ? ` status--${kind}` : '');
  els.status.title = text; // tooltip in case it ellipsis-truncates
}
