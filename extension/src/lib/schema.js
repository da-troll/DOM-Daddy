// Shared schemas. Every extractor returns one of these; popup branches on `kind`.
//
// Conversation = {
//   kind: 'conversation',
//   source: 'chatgpt' | 'claude' | 'gemini' | 'aistudio' | 'perplexity',
//   title, url, sessionId?, exportedAt, messages: Message[]
// }
//
// Message = {
//   id, role: 'user'|'assistant'|'system', content, html,
//   reasoning?, attachments?, blocks?, components?, timestamp?
// }
//
// Attachment = { name, type: 'file'|'image'|'artifact', kind?, url?, componentId? }
//
// Profile = {
//   kind: 'profile',
//   source: 'linkedin',
//   profileUrl, slug, name, headline?,
//   experiences: Experience[],
//   extractedAt
// }
//
// Article = {
//   kind: 'article',
//   source: 'rawmode',
//   url, hostname,
//   title, byline?, siteName?, lang?, publishedTime?, excerpt?,
//   wordCount, contentLength,
//   content,  // Markdown (post-conversion via lib/markdown.js)
//   html,     // cleaned HTML from the extractor tier that won
//   extractorTier: 'defuddle' | 'semantic-walker' | 'plain-text',
//   extractedAt
// }
//
// Experience = {
//   company, companyUrl?, companyId?, logoUrl?,
//   employmentType?, totalDurationText?,
//   location?, locationType?,                 // company-level (optional; can also live on a Role)
//   roles: Role[]
// }
//
// Role = {
//   title, startDateText?, endDateText?, startDate?, endDate?,
//   durationText?, location?, locationType?,
//   description?, skills: string[], hiddenSkillCount: number
// }

import { renderMessageBlocksToMarkdown } from './components.js';

export const SCHEMA_VERSION = 2;

// Human-friendly labels for the lowercase `source` keys that travel inside
// Conversation / Profile objects. The lowercase keys are kept stable in JSON,
// filenames, and the SITES registry — only the user-visible display strings
// (popup meta line, Markdown / Text headers) use these labels.
export const SOURCE_LABELS = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  gemini: 'Gemini',
  aimode: 'Google AI Mode',
  aistudio: 'AI Studio',
  perplexity: 'Perplexity',
  linkedin: 'LinkedIn',
  rawmode: 'RawMode',
};

export function prettySource(source) {
  return SOURCE_LABELS[source] || source || '';
}

export function makeConversation({ source, title, url, sessionId, messages }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'conversation',
    source,
    title: title || 'Untitled conversation',
    url: url || (typeof location !== 'undefined' ? location.href : ''),
    ...(sessionId ? { sessionId } : {}),
    exportedAt: new Date().toISOString(),
    messages: messages || [],
  };
}

export function makeMessage({ id, role, content, html, reasoning, attachments, blocks, components, timestamp }) {
  const effectiveBlocks = blocks?.length
    ? blocks
    : (components?.length
        ? [
            ...(content ? [{ kind: 'markdown', text: content }] : []),
            ...components.map(c => ({ kind: 'component', componentId: c.id })),
          ]
        : undefined);
  const derivedContent = effectiveBlocks?.length
    ? renderMessageBlocksToMarkdown({ blocks: effectiveBlocks, components })
    : (content || '');
  return {
    id: id || cryptoRandomId(),
    role,
    content: derivedContent,
    html: html || '',
    ...(reasoning ? { reasoning } : {}),
    ...(attachments && attachments.length ? { attachments } : {}),
    ...(effectiveBlocks?.length ? { blocks: effectiveBlocks } : {}),
    ...(components && components.length ? { components } : {}),
    ...(timestamp ? { timestamp } : {}),
  };
}

export function makeArticle({
  url, hostname, title, byline, siteName, lang, publishedTime, excerpt,
  wordCount, contentLength, content, html, extractorTier,
}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'article',
    source: 'rawmode',
    url: url || (typeof location !== 'undefined' ? location.href : ''),
    hostname: hostname || (typeof location !== 'undefined' ? location.hostname : ''),
    title: title || 'Untitled article',
    ...(byline ? { byline } : {}),
    ...(siteName ? { siteName } : {}),
    ...(lang ? { lang } : {}),
    ...(publishedTime ? { publishedTime } : {}),
    ...(excerpt ? { excerpt } : {}),
    wordCount: wordCount || 0,
    contentLength: contentLength || 0,
    content: content || '',
    ...(html ? { html } : {}),
    extractorTier: extractorTier || 'plain-text',
    extractedAt: new Date().toISOString(),
  };
}

export function makeProfile({ source, profileUrl, slug, name, headline, experiences }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    kind: 'profile',
    source,
    profileUrl: profileUrl || (typeof location !== 'undefined' ? location.href : ''),
    slug: slug || '',
    name: name || '',
    ...(headline ? { headline } : {}),
    experiences: experiences || [],
    extractedAt: new Date().toISOString(),
  };
}

function cryptoRandomId() {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${ts}-${rand}`;
}
