const NAMED_HTML_ENTITIES: Record<string, string> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  sbquo: '‚',
  bdquo: '„',
  mdash: '—',
  ndash: '–',
  minus: '−',
  sect: '§',
  para: '¶',
  deg: '°',
  bull: '•',
  middot: '·',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  frac12: '½',
  frac14: '¼',
  frac34: '¾',
  times: '×',
  divide: '÷',
  plusmn: '±',
  aacute: 'á',
  Aacute: 'Á',
  eacute: 'é',
  Eacute: 'É',
  iacute: 'í',
  Iacute: 'Í',
  oacute: 'ó',
  Oacute: 'Ó',
  uacute: 'ú',
  Uacute: 'Ú',
  ntilde: 'ñ',
  Ntilde: 'Ñ',
  uuml: 'ü',
  Uuml: 'Ü',
};

const KNOWN_HTML_TAGS_REGEX =
  /<\/?(?:a|abbr|acronym|address|article|aside|b|base|bdi|bdo|big|blockquote|body|br|button|caption|center|cite|code|col|colgroup|data|dd|del|details|dfn|div|dl|dt|em|fieldset|figcaption|figure|font|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|meta|nav|nobr|noscript|o:p|object|ol|optgroup|option|p|param|pre|q|s|samp|script|section|select|small|span|strike|strong|style|sub|summary|sup|table|tbody|td|textarea|tfoot|th|thead|time|title|tr|tt|u|ul|var|wbr)\b[^>]*>/gi;

export function decodeHtmlEntities(input: string): string {
  if (!input) return '';
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const codePoint = parseInt(hex, 16);
      if (Number.isNaN(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return ' ';
      if (codePoint === 0xa0) return ' ';
      return String.fromCodePoint(codePoint);
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const codePoint = parseInt(dec, 10);
      if (Number.isNaN(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) return ' ';
      if (codePoint === 0xa0) return ' ';
      return String.fromCodePoint(codePoint);
    })
    .replace(/&([a-zA-Z0-9]+);/g, (full, name: string) => {
      if (name in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[name];
      const lower = name.toLowerCase();
      if (lower in NAMED_HTML_ENTITIES) return NAMED_HTML_ENTITIES[lower];
      return full;
    })
    .replace(/\u00A0/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '');
}

function normalizePlainTextWhitespace(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/\u00A0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .join('\n')
    .trim();
}

/**
 * Converts HTML documents (TLO bill text, analyses, LBB fiscal notes, author reports,
 * Texas Statutes ZIP chapters, StatutesByDate bodies) into clean indexed plain text.
 */
export function htmlToCleanPlainText(rawHtml: string): string {
  if (!rawHtml) return '';
  const stripped = rawHtml
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(
      /<\/?(?:p|div|tr|li|br|hr|h[1-6]|table|thead|tbody|tfoot|blockquote|section|article|header|footer|pre)\b[^>]*>/gi,
      '\n'
    )
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(stripped);
  return normalizePlainTextWhitespace(decoded);
}

/**
 * Converts TLO bill text HTML into compact, XSS-safe sanitized HTML preserving
 * Texas Legislature proposed additions (<u>) and proposed deletions (<s>).
 */
export function tloBillHtmlToRedlineHtml(rawHtml: string): string {
  if (!rawHtml) return '';

  const U_OPEN = '\u0001U_OPEN\u0001';
  const U_CLOSE = '\u0001U_CLOSE\u0001';
  const S_OPEN = '\u0001S_OPEN\u0001';
  const S_CLOSE = '\u0001S_CLOSE\u0001';

  const stripped = rawHtml
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, '')
    .replace(/<meta\b[^>]*>/gi, '')
    // Preserve TLO redline inline tags using safe placeholders
    .replace(/<(?:u|ins)\b[^>]*>/gi, U_OPEN)
    .replace(/<\/(?:u|ins)\s*>/gi, U_CLOSE)
    .replace(/<(?:s|strike|del)\b[^>]*>/gi, S_OPEN)
    .replace(/<\/(?:s|strike|del)\s*>/gi, S_CLOSE)
    // Convert row/paragraph breaks to newlines and strip all other tags
    .replace(/<\/?(?:tr|p|div|li|br|hr|h[1-6]|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');

  const decoded = decodeHtmlEntities(stripped).replace(/\r\n?/g, '\n');

  const lines = decoded
    .split('\n')
    .map((line) => {
      // Preserve gentle visual indentation when a line starts with multiple spaces (e.g. Texas bill clauses)
      const leadingSpaces = line.match(/^[ \t]+/)?.[0]?.length ?? 0;
      const collapsed = line.replace(/[ \t]+/g, ' ').trim();
      if (!collapsed) return '';
      const indent = leadingSpaces >= 10 ? '    ' : leadingSpaces >= 5 ? '  ' : '';
      return indent + collapsed;
    })
    .filter((line) => {
      // Skip lines that only contain empty placeholder tags and whitespace
      const visible = line
        .replaceAll(U_OPEN, '')
        .replaceAll(U_CLOSE, '')
        .replaceAll(S_OPEN, '')
        .replaceAll(S_CLOSE, '')
        .trim();
      return visible.length > 0;
    });

  // Escape raw text HTML entities first so only whitelisted <u> and <s> tags exist
  let escaped = lines
    .join('\n')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  // Restore whitelisted tags and ensure clean nesting/balancing
  let uDepth = 0;
  let sDepth = 0;
  escaped = escaped.replace(/\u0001(?:U_OPEN|U_CLOSE|S_OPEN|S_CLOSE)\u0001/g, (tok) => {
    if (tok === U_OPEN) {
      uDepth++;
      return uDepth === 1 ? '<u>' : '';
    }
    if (tok === U_CLOSE) {
      if (uDepth <= 0) return '';
      uDepth--;
      return uDepth === 0 ? '</u>' : '';
    }
    if (tok === S_OPEN) {
      sDepth++;
      return sDepth === 1 ? '<s>' : '';
    }
    if (tok === S_CLOSE) {
      if (sDepth <= 0) return '';
      sDepth--;
      return sDepth === 0 ? '</s>' : '';
    }
    return '';
  });

  if (sDepth > 0) escaped += '</s>';
  if (uDepth > 0) escaped += '</u>';

  return escaped.trim();
}

/**
 * Sanitizes already-stored plain text (preserving non-HTML angle brackets like "< 5%",
 * while stripping stray HTML tags and decoding leftover HTML/numeric entities).
 */
export function sanitizeStoredPlainText(rawText: string): string {
  if (!rawText) return '';
  const cleaned = rawText
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(KNOWN_HTML_TAGS_REGEX, (tag) =>
      /^<\/?(?:p|div|tr|li|br|hr|h[1-6]|table|blockquote)\b/i.test(tag) ? '\n' : ' '
    );
  const decoded = decodeHtmlEntities(cleaned);
  return normalizePlainTextWhitespace(decoded);
}
