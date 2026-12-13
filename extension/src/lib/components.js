// Pure, DOM-free component contract, normalization, size bounds, and
// Markdown / Text projections. Shared by content scripts and exporters.

export const MAX_SOURCE_CHARS = 512_000;
export const MAX_TABLE_CELLS = 10_000;

export const VALID_COMPONENT_KINDS = new Set([
  'chart', 'table', 'diagram', 'document', 'code', 'artifact', 'card', 'unknown',
]);
export const VALID_CAPTURE_STATUSES = new Set(['complete', 'partial', 'reference']);
export const VALID_CAPTURE_METHODS = new Set([
  'conversation-api', 'dom', 'frame-json', 'frame-table', 'editor',
]);
export const CAPTURE_STATUS_RANK = { reference: 1, partial: 2, complete: 3 };

const SAFE_COMPONENT_URL_RE = /^https?:\/\//i;
const SAFE_MD_HREF_RE = /^(?:https?:\/\/|mailto:|#)/i;

export function sanitizeComponentUrl(url) {
  if (typeof url !== 'string') return undefined;
  const trimmed = url.trim();
  if (!trimmed || !SAFE_COMPONENT_URL_RE.test(trimmed)) return undefined;
  try {
    return new URL(trimmed).href;
  } catch {
    return undefined;
  }
}

export function sanitizeMarkdownHref(href) {
  if (typeof href !== 'string') return null;
  let trimmed = href.trim();
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  // Strip ASCII control chars / whitespace that browsers ignore in schemes.
  const schemeCheck = trimmed.replace(/[\u0000-\u0020]+/g, '');
  if (!schemeCheck || !SAFE_MD_HREF_RE.test(schemeCheck)) return null;
  return trimmed;
}

export function normalizeCell(raw) {
  if (raw === undefined) return {};
  if (raw === null) return { value: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? { value: raw } : {};
    if (typeof raw === 'string' || typeof raw === 'boolean') return { value: raw };
    return {};
  }
  const out = {};
  if ('value' in raw && raw.value !== undefined) {
    const v = raw.value;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') out.value = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out.value = v;
  }
  if (typeof raw.display === 'string' && raw.display !== '') {
    out.display = raw.display;
  }
  return out;
}

function normalizeColMeta(col, fallbackKey) {
  const key = typeof col?.key === 'string' && col.key ? col.key : fallbackKey;
  const label = typeof col?.label === 'string' && col.label ? col.label : key;
  const out = { key, label };
  if (typeof col?.unit === 'string' && col.unit) out.unit = col.unit;
  if (typeof col?.axisId === 'string' && col.axisId) out.axisId = col.axisId;
  return out;
}

export function normalizeChartData(raw) {
  if (!raw || typeof raw !== 'object') return { data: undefined, truncated: false };
  const validChartTypes = new Set(['bar', 'line', 'pie', 'scatter', 'area', 'other']);
  const chartType = validChartTypes.has(raw.chartType) ? raw.chartType : 'other';
  const xKey = typeof raw.x?.key === 'string' && raw.x.key ? raw.x.key : 'x';
  const x = { key: xKey };
  if (typeof raw.x?.label === 'string' && raw.x.label) x.label = raw.x.label;
  if (typeof raw.x?.unit === 'string' && raw.x.unit) x.unit = raw.x.unit;

  const series = Array.isArray(raw.series)
    ? raw.series.map((s, i) => normalizeColMeta(s, `series_${i}`))
    : [];

  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  const colCount = Math.max(1, series.length + 1);
  const maxRows = Math.floor(MAX_TABLE_CELLS / colCount);
  const truncated = rawRows.length > maxRows;
  const slicedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

  const rows = slicedRows.map(r => {
    const vals = Array.isArray(r?.values) ? r.values : [];
    const padded = series.map((_, i) => normalizeCell(vals[i]));
    return { x: normalizeCell(r?.x), values: padded };
  });

  const data = { shape: 'chart', chartType, x, series, rows };
  if (Array.isArray(raw.axes) && raw.axes.length) {
    data.axes = raw.axes
      .filter(a => a && typeof a === 'object' && typeof a.id === 'string' && a.id)
      .map(a => {
        const ax = { id: a.id };
        if (a.dimension === 'x' || a.dimension === 'y') ax.dimension = a.dimension;
        if (typeof a.label === 'string' && a.label) ax.label = a.label;
        if (typeof a.unit === 'string' && a.unit) ax.unit = a.unit;
        if (Array.isArray(a.domain) && a.domain.length === 2 &&
            typeof a.domain[0] === 'number' && Number.isFinite(a.domain[0]) &&
            typeof a.domain[1] === 'number' && Number.isFinite(a.domain[1])) {
          ax.domain = [a.domain[0], a.domain[1]];
        }
        if (Array.isArray(a.ticks) && a.ticks.length) {
          ax.ticks = a.ticks.map(normalizeCell);
        }
        return ax;
      });
  }
  return { data, truncated };
}

export function normalizeTableData(raw) {
  if (!raw || typeof raw !== 'object') return { data: undefined, truncated: false };
  const columns = Array.isArray(raw.columns)
    ? raw.columns.map((c, i) => {
        const meta = normalizeColMeta(c, `col_${i}`);
        delete meta.axisId;
        return meta;
      })
    : [];
  const rawRows = Array.isArray(raw.rows) ? raw.rows : [];
  const colCount = Math.max(1, columns.length);
  const maxRows = Math.floor(MAX_TABLE_CELLS / colCount);
  const truncated = rawRows.length > maxRows;
  const slicedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

  const rows = slicedRows.map(r => {
    const arr = Array.isArray(r) ? r : [];
    return columns.map((_, i) => normalizeCell(arr[i]));
  });
  return { data: { shape: 'table', columns, rows }, truncated };
}

export function normalizeSourceData(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.text !== 'string') {
    return { data: undefined, truncated: false };
  }
  const truncated = raw.text.length > MAX_SOURCE_CHARS;
  const text = truncated ? raw.text.slice(0, MAX_SOURCE_CHARS) : raw.text;
  const data = { shape: 'source', text };
  if (typeof raw.language === 'string' && raw.language) data.language = raw.language;
  if (typeof raw.mediaType === 'string' && raw.mediaType) data.mediaType = raw.mediaType;
  return { data, truncated };
}

export function normalizeComponentData(raw) {
  if (!raw || typeof raw !== 'object') return { data: undefined, truncated: false };
  if (raw.shape === 'chart' || ('chartType' in raw && 'series' in raw)) {
    return normalizeChartData(raw);
  }
  if (raw.shape === 'table' || ('columns' in raw && Array.isArray(raw.rows))) {
    return normalizeTableData(raw);
  }
  if (raw.shape === 'source' || typeof raw.text === 'string') {
    return normalizeSourceData(raw);
  }
  return { data: undefined, truncated: false };
}

export function makeComponent({ id, kind, title, summary, url, source, capture, data } = {}) {
  const safeKind = VALID_COMPONENT_KINDS.has(kind) ? kind : 'unknown';
  const srcHost = typeof source?.host === 'string' ? source.host : '';
  const srcType = typeof source?.type === 'string' ? source.type : '';
  const normSource = {
    host: srcHost,
    type: srcType,
    ...(typeof source?.nativeId === 'string' && source.nativeId ? { nativeId: source.nativeId } : {}),
    ...(typeof source?.version === 'string' && source.version ? { version: source.version } : {}),
  };

  let status = VALID_CAPTURE_STATUSES.has(capture?.status) ? capture.status : 'reference';
  const method = VALID_CAPTURE_METHODS.has(capture?.method) ? capture.method : 'dom';
  let reason = typeof capture?.reason === 'string' && capture.reason ? capture.reason : undefined;

  const { data: normData, truncated } = normalizeComponentData(data);
  if (truncated) {
    if (status === 'complete') status = 'partial';
    if (!reason) reason = 'size-limit';
  }

  const safeUrl = sanitizeComponentUrl(url);
  return {
    id: String(id || ''),
    kind: safeKind,
    ...(typeof title === 'string' && title.trim() ? { title: title.trim() } : {}),
    ...(typeof summary === 'string' && summary.trim() ? { summary: summary.trim() } : {}),
    ...(safeUrl ? { url: safeUrl } : {}),
    source: normSource,
    capture: { status, method, ...(reason ? { reason } : {}) },
    ...(normData ? { data: normData } : {}),
  };
}

// --- Fence & Markdown safety helpers ---

export function pickFence(text, minLen = 3) {
  const s = String(text || '');
  let maxBackticks = 0;
  let maxTildes = 0;
  for (const m of s.matchAll(/`+/g)) {
    if (m[0].length > maxBackticks) maxBackticks = m[0].length;
  }
  for (const m of s.matchAll(/~+/g)) {
    if (m[0].length > maxTildes) maxTildes = m[0].length;
  }
  if (maxBackticks < minLen) return '`'.repeat(minLen);
  if (maxTildes < minLen) return '~'.repeat(minLen);
  return maxBackticks <= maxTildes ? '`'.repeat(maxBackticks + 1) : '~'.repeat(maxTildes + 1);
}

// Parse an opening CommonMark fenced code block line. Returns null or { char, len, info }.
export function matchFenceOpen(line) {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const char = m[1][0];
  const info = m[2].trim();
  // CommonMark: backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) return null;
  return { char, len: m[1].length, info };
}

export function matchFenceClose(line, openFence) {
  const m = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
  if (!m) return false;
  return m[1][0] === openFence.char && m[1].length >= openFence.len;
}

export function demoteHeadings(md, levels = 2) {
  if (!md) return md;
  const lines = md.split('\n');
  let openFence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (openFence) {
      if (matchFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      openFence = open;
      continue;
    }
    const h = line.match(/^(#{1,6})(\s+)/);
    if (!h) continue;
    const newLevel = Math.min(6, h[1].length + levels);
    lines[i] = '#'.repeat(newLevel) + h[2] + line.slice(h[0].length);
  }
  return lines.join('\n');
}

export function collapseBlankLines(md) {
  if (!md) return md;
  const lines = md.split('\n');
  const out = [];
  let openFence = null;
  let blankRun = 0;

  for (const line of lines) {
    if (openFence) {
      out.push(line);
      if (matchFenceClose(line, openFence)) {
        openFence = null;
        blankRun = 0;
      }
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      blankRun = 0;
      openFence = open;
      out.push(line);
      continue;
    }
    if (line === '') {
      blankRun++;
      if (blankRun <= 1) out.push(line);
    } else {
      blankRun = 0;
      out.push(line);
    }
  }
  return out.join('\n');
}

function escapeGfmText(s) {
  return String(s ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([*_`[\]])/g, '\\$1')
    .replace(/\r?\n/g, ' ')
    .trim();
}

function findClosingBackticks(line, start, tickLen) {
  let i = start;
  while (i < line.length) {
    if (line[i] === '`') {
      let run = 0;
      while (i + run < line.length && line[i + run] === '`') run++;
      if (run === tickLen) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function sanitizeOutsideCodeSpans(line) {
  const codeSpans = [];
  let masked = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\\' && i + 1 < line.length && (line[i + 1] === '\\' || line[i + 1] === '`')) {
      masked += line.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (line[i] === '`') {
      let tickLen = 0;
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen++;
      const end = findClosingBackticks(line, i + tickLen, tickLen);
      if (end !== -1) {
        const idx = codeSpans.length;
        codeSpans.push(line.slice(i, end + tickLen));
        masked += `\uE000C${idx}\uE001`;
        i = end + tickLen;
        continue;
      }
      // Unmatched backtick run: keep literal and advance past it so we never stall.
      masked += line.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    masked += line[i];
    i++;
  }
  const sanitized = sanitizeMarkdownSegment(masked);
  return codeSpans.length
    ? sanitized.replace(/\uE000C(\d+)\uE001/g, (_, n) => codeSpans[Number(n)])
    : sanitized;
}

function sanitizeMarkdownSegment(seg) {
  // Defang unsafe image/link destinations outside { https:, http:, mailto:, #anchor }.
  let s = seg.replace(/(!?)\[([^\]]*)\]\(([^)\n]*)\)/g, (full, bang, label, dest) => {
    const safe = sanitizeMarkdownHref(dest);
    if (safe) return `${bang}[${label}](${safe})`;
    return bang ? (label || 'image') : label;
  });
  // Neutralize raw HTML tags, comments, processing instructions, and declarations.
  s = s.replace(/<(?=\/?[a-zA-Z!?])/g, '&lt;');
  return s;
}

// Neutralize raw HTML blocks/tags, unsafe inline/reference links outside code
// spans and fenced code blocks while keeping fenced code and inline code verbatim.
export function sanitizeInlineMarkdown(md) {
  if (!md) return '';
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let openFence = null;
  for (const line of lines) {
    if (openFence) {
      out.push(line);
      if (matchFenceClose(line, openFence)) openFence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      openFence = open;
      out.push(line);
      continue;
    }
    // Defang reference-style link definitions with unsafe destinations: `[ref]: javascript:...`
    const refDef = line.match(/^(\s{0,3}\[[^\]]+\]:\s*)(<[^>]+>|\S+)(.*)$/);
    if (refDef && !sanitizeMarkdownHref(refDef[2])) {
      out.push(refDef[1].replace(':', '\\:') + '#blocked');
      continue;
    }
    out.push(sanitizeOutsideCodeSpans(line));
  }
  return out.join('\n');
}

// --- Shared table projection & component renderers ---

function formatHeaderLabel(label, unit) {
  if (!unit) return label;
  const suffix = `(${unit})`;
  return label.includes(suffix) ? label : `${label} ${suffix}`;
}

function formatCell(cell) {
  if (!cell || typeof cell !== 'object') return '';
  if (typeof cell.display === 'string' && cell.display !== '') return cell.display;
  if (cell.value === undefined || cell.value === null) return '';
  return String(cell.value);
}

export function projectToTable(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.shape === 'chart') {
    const axesById = new Map((data.axes || []).map(a => [a.id, a]));
    const xHeader = formatHeaderLabel(data.x?.label || data.x?.key || 'x', data.x?.unit);
    const seriesHeaders = (data.series || []).map(s => {
      const unit = s.unit || axesById.get(s.axisId)?.unit;
      return formatHeaderLabel(s.label || s.key, unit);
    });
    const headers = [xHeader, ...seriesHeaders];
    const rows = (data.rows || []).map(r => [
      formatCell(r.x),
      ...(data.series || []).map((_, i) => formatCell(r.values?.[i])),
    ]);
    return { headers, rows };
  }
  if (data.shape === 'table') {
    const headers = (data.columns || []).map(c => formatHeaderLabel(c.label || c.key, c.unit));
    const rows = (data.rows || []).map(r => (data.columns || []).map((_, i) => formatCell(r?.[i])));
    return { headers, rows };
  }
  return null;
}

function isMarkdownSource(comp) {
  if (comp.kind !== 'document' || comp.data?.shape !== 'source') return false;
  const lang = (comp.data.language || '').toLowerCase();
  const media = (comp.data.mediaType || '').toLowerCase();
  return lang === 'markdown' || lang === 'md' || media === 'text/markdown';
}

function componentCaptionMarkdown(comp) {
  const label = comp.title ? escapeGfmText(comp.title) : '';
  const head = label
    ? (comp.url ? `**[${label}](${comp.url})**` : `**${label}**`)
    : (comp.url ? `[Source](${comp.url})` : '');
  const status = comp.capture?.status;
  const note = status && status !== 'complete'
    ? `*(${status}: ${escapeGfmText(comp.capture.reason || comp.capture.method || 'partial')})*`
    : '';
  return [head, note].filter(Boolean).join(' ');
}

export function componentToMarkdown(comp) {
  if (!comp) return '';
  const parts = [];
  const cap = componentCaptionMarkdown(comp);
  if (cap) parts.push(cap);
  if (comp.summary) parts.push(escapeGfmText(comp.summary));

  if (comp.data?.shape === 'chart' || comp.data?.shape === 'table') {
    const tbl = projectToTable(comp.data);
    if (tbl && tbl.headers.length) {
      const hdr = tbl.headers.map(h => escapeGfmText(h));
      const sep = hdr.map(() => '---');
      const lines = [
        `| ${hdr.join(' | ')} |`,
        `| ${sep.join(' | ')} |`,
        ...tbl.rows.map(r => `| ${r.map(c => escapeGfmText(c)).join(' | ')} |`),
      ];
      parts.push(lines.join('\n'));
    }
  } else if (comp.data?.shape === 'source') {
    if (isMarkdownSource(comp)) {
      parts.push(demoteHeadings(sanitizeInlineMarkdown(comp.data.text), 2));
    } else {
      const lang = comp.data.language || (comp.kind === 'diagram' ? 'mermaid' : '');
      const fence = pickFence(comp.data.text);
      const body = comp.data.text.replace(/\n$/, '');
      parts.push(`${fence}${lang}\n${body}\n${fence}`);
    }
  }

  return parts.join('\n\n').trim();
}

function escapeTsvCell(s) {
  return String(s ?? '').replace(/\t/g, '\\t').replace(/\r?\n/g, ' ');
}

export function componentToText(comp) {
  if (!comp) return '';
  const lines = [];
  const headParts = [];
  if (comp.title) headParts.push(comp.title);
  if (comp.url) headParts.push(`(${comp.url})`);
  if (comp.capture?.status && comp.capture.status !== 'complete') {
    headParts.push(`[${comp.capture.status}: ${comp.capture.reason || comp.capture.method || 'partial'}]`);
  }
  if (headParts.length) lines.push(headParts.join(' '));
  if (comp.summary) lines.push(comp.summary);

  if (comp.data?.shape === 'chart' || comp.data?.shape === 'table') {
    const tbl = projectToTable(comp.data);
    if (tbl && tbl.headers.length) {
      lines.push(tbl.headers.map(escapeTsvCell).join('\t'));
      for (const r of tbl.rows) lines.push(r.map(escapeTsvCell).join('\t'));
    }
  } else if (comp.data?.shape === 'source') {
    lines.push(comp.data.text);
  }

  return lines.join('\n').replace(/^\n+|\n+$/g, '');
}

export function renderMessageBlocksToMarkdown(msg, { demoteMarkdownBlocks = false } = {}) {
  const comps = Array.isArray(msg?.components) ? msg.components : [];
  const byId = new Map(comps.map(c => [c.id, c]));
  const rendered = new Set();
  const out = [];

  if (Array.isArray(msg?.blocks) && msg.blocks.length) {
    for (const blk of msg.blocks) {
      if (!blk) continue;
      if (blk.kind === 'markdown' && typeof blk.text === 'string' && blk.text.trim()) {
        const txt = blk.text.trim();
        out.push(demoteMarkdownBlocks ? demoteHeadings(txt) : txt);
      } else if (blk.kind === 'component' && blk.componentId) {
        const comp = byId.get(blk.componentId);
        if (comp && !rendered.has(comp.id)) {
          rendered.add(comp.id);
          const md = componentToMarkdown(comp);
          if (md) out.push(md);
        }
      }
    }
  } else if (msg?.content) {
    out.push(demoteMarkdownBlocks ? demoteHeadings(msg.content) : msg.content);
  }

  for (const comp of comps) {
    if (!rendered.has(comp.id)) {
      const md = componentToMarkdown(comp);
      if (md) out.push(md);
    }
  }
  return out.join('\n\n').replace(/^\n+|\n+$/g, '');
}

export function renderMessageBlocksToText(msg, stripMarkdownFn) {
  const comps = Array.isArray(msg?.components) ? msg.components : [];
  const byId = new Map(comps.map(c => [c.id, c]));
  const rendered = new Set();
  const out = [];

  if (Array.isArray(msg?.blocks) && msg.blocks.length) {
    for (const blk of msg.blocks) {
      if (!blk) continue;
      if (blk.kind === 'markdown' && typeof blk.text === 'string' && blk.text.trim()) {
        out.push(stripMarkdownFn(blk.text.trim()));
      } else if (blk.kind === 'component' && blk.componentId) {
        const comp = byId.get(blk.componentId);
        if (comp && !rendered.has(comp.id)) {
          rendered.add(comp.id);
          const txt = componentToText(comp);
          if (txt) out.push(txt);
        }
      }
    }
  } else if (msg?.content) {
    out.push(stripMarkdownFn(msg.content));
  }

  for (const comp of comps) {
    if (!rendered.has(comp.id)) {
      const txt = componentToText(comp);
      if (txt) out.push(txt);
    }
  }
  return out.join('\n\n').replace(/^\n+|\n+$/g, '');
}

// --- Multi-part & remount merge helpers ---

function toWorkingBlocks(part) {
  if (Array.isArray(part?.blocks) && part.blocks.length) return part.blocks.map(b => ({ ...b }));
  if (typeof part?.content === 'string' && part.content.trim()) {
    return [{ kind: 'markdown', text: part.content.trim() }];
  }
  return [];
}

function componentRichness(comp) {
  const rank = CAPTURE_STATUS_RANK[comp?.capture?.status] || 0;
  const hasData = comp?.data ? 1 : 0;
  const size = comp?.data?.shape === 'source'
    ? (comp.data.text?.length || 0)
    : (comp?.data?.rows?.length || 0);
  return rank * 1e9 + hasData * 1e8 + Math.min(size, 1e7);
}

export function mergeComponentLists(prevList = [], nextList = []) {
  const byId = new Map();
  const order = [];
  for (const c of prevList) {
    if (!c?.id) continue;
    if (!byId.has(c.id)) order.push(c.id);
    byId.set(c.id, c);
  }
  for (const c of nextList) {
    if (!c?.id) continue;
    const prev = byId.get(c.id);
    if (!prev) {
      order.push(c.id);
      byId.set(c.id, c);
    } else if (componentRichness(c) > componentRichness(prev)) {
      byId.set(c.id, c);
    }
  }
  return order.map(id => byId.get(id));
}

function proseLength(msg) {
  if (Array.isArray(msg?.blocks) && msg.blocks.length) {
    return msg.blocks.reduce((sum, b) => (
      b?.kind === 'markdown' && typeof b.text === 'string' ? sum + b.text.length : sum
    ), 0);
  }
  return typeof msg?.content === 'string' ? msg.content.length : 0;
}

export function mergeAssistantParts(parts) {
  const blocks = [];
  let components = [];
  for (const part of parts) {
    if (!part) continue;
    const partBlocks = toWorkingBlocks(part);
    const placedIds = new Set(
      partBlocks.filter(b => b.kind === 'component' && b.componentId).map(b => b.componentId)
    );
    if (Array.isArray(part.components) && part.components.length) {
      for (const c of part.components) {
        if (c?.id && !placedIds.has(c.id)) {
          placedIds.add(c.id);
          partBlocks.push({ kind: 'component', componentId: c.id });
        }
      }
      components = mergeComponentLists(components, part.components);
    }
    blocks.push(...partBlocks);
  }
  const hasComponents = components.length > 0;
  const content = renderMessageBlocksToMarkdown({ blocks, components });
  return {
    content,
    ...(hasComponents ? { blocks, components } : {}),
  };
}

function attachmentKey(att) {
  if (att?.componentId) return `comp:${att.componentId}`;
  return `${att?.type || 'file'}:${att?.name || ''}:${att?.url || ''}`;
}

export function mergeAttachmentLists(prevList = [], nextList = []) {
  const byKey = new Map();
  const order = [];
  for (const a of [...prevList, ...nextList]) {
    if (!a?.name) continue;
    const key = attachmentKey(a);
    if (!byKey.has(key)) {
      order.push(key);
      byKey.set(key, a);
    } else if (a.componentId && !byKey.get(key).componentId) {
      byKey.set(key, a);
    }
  }
  return order.map(k => byKey.get(k));
}

export function mergeRemountMessage(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const components = mergeComponentLists(prev.components || [], next.components || []);
  const attachments = mergeAttachmentLists(prev.attachments || [], next.attachments || []);
  const prevProseLen = proseLength(prev);
  const nextProseLen = proseLength(next);
  const keepNextBody = nextProseLen > prevProseLen
    || (nextProseLen === prevProseLen && (next.components?.length || 0) > (prev.components?.length || 0));
  const base = keepNextBody ? next : prev;
  const blocks = toWorkingBlocks(base);
  const content = components.length
    ? renderMessageBlocksToMarkdown({ blocks, components })
    : (base.content || '');
  return {
    ...base,
    content,
    ...(attachments.length ? { attachments } : {}),
    ...(components.length ? { blocks, components } : {}),
  };
}
