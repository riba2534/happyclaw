import { OFFICE_EXTENSIONS } from './office-extensions';

export type FilePreviewKind =
  | 'image'
  | 'pdf'
  | 'office'
  | 'markdown'
  | 'csv'
  | 'json'
  | 'code'
  | 'text'
  | 'video'
  | 'audio'
  | 'unsupported';

const IMAGE_EXTS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'ico',
  'avif',
  'svg',
]);

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'avi', 'mkv']);

const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'aac', 'm4a', 'flac']);

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx']);

const CSV_EXTS = new Set(['csv', 'tsv']);

const CODE_EXT_TO_LANG: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',
  sql: 'sql',
  html: 'xml',
  htm: 'xml',
  xml: 'xml',
  vue: 'xml',
  svelte: 'xml',
  css: 'css',
  scss: 'scss',
  less: 'less',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  conf: 'ini',
  properties: 'properties',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
  gradle: 'groovy',
  graphql: 'graphql',
  diff: 'diff',
  patch: 'diff',
  json: 'json',
  jsonl: 'json',
  ndjson: 'json',
  tex: 'latex',
  proto: 'protobuf',
};

const PLAIN_TEXT_EXTS = new Set(['txt', 'log']);

/** Read as text for the preview; `/files/content/` must serve each of them. */
export const TEXT_PREVIEW_EXTENSIONS: readonly string[] = [
  ...MARKDOWN_EXTS,
  ...CSV_EXTS,
  ...Object.keys(CODE_EXT_TO_LANG),
  ...PLAIN_TEXT_EXTS,
  'svg',
];

function fileExtension(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

export function classifyFilePreview(name: string): FilePreviewKind {
  const ext = fileExtension(name);
  if (!ext) return 'unsupported';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (OFFICE_EXTENSIONS.has(ext)) return 'office';
  if (MARKDOWN_EXTS.has(ext)) return 'markdown';
  if (CSV_EXTS.has(ext)) return 'csv';
  if (ext === 'json') return 'json';
  if (ext in CODE_EXT_TO_LANG) return 'code';
  if (PLAIN_TEXT_EXTS.has(ext)) return 'text';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'unsupported';
}

export function isPreviewableFileName(name: string): boolean {
  return classifyFilePreview(name) !== 'unsupported';
}

export function highlightLanguageForFile(name: string): string | undefined {
  const ext = fileExtension(name);
  return ext ? CODE_EXT_TO_LANG[ext] : undefined;
}

export function fileFormatBadge(name: string): string | null {
  const ext = fileExtension(name);
  if (!ext || ext.length > 8) return null;
  return ext.toUpperCase();
}

export function isTsvFile(name: string): boolean {
  return fileExtension(name) === 'tsv';
}

export interface ParsedDelimitedTable {
  headers: string[];
  rows: string[][];
  truncated: boolean;
  totalRows: number;
}

/**
 * RFC 4180 delimited text parser (CSV / TSV) with row cap and early-stop
 * counting so multi-megabyte exports preview in milliseconds without building
 * millions of discarded cell strings.
 */
export function parseDelimitedTable(
  raw: string,
  delimiter: ',' | '\t' = ',',
  maxRows = 500,
): ParsedDelimitedTable {
  const input = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const len = input.length;
  const limit = maxRows + 1; // header + maxRows body rows
  const parsed: string[][] = [];
  let row: string[] = [];
  let field = '';
  let plainStart = 0;
  let hasField = false;
  let inQuotes = false;
  let i = 0;

  const flushField = (end: number) => {
    if (plainStart < end) {
      field += input.slice(plainStart, end);
    }
    row.push(field);
    field = '';
    hasField = false;
  };

  for (; i < len && parsed.length < limit; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (plainStart < i) field += input.slice(plainStart, i);
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
          plainStart = i + 1;
        } else {
          inQuotes = false;
          plainStart = i + 1;
        }
      }
      continue;
    }

    if (ch === '"' && !hasField && field.length === 0 && plainStart === i) {
      inQuotes = true;
      hasField = true;
      plainStart = i + 1;
    } else if (ch === delimiter) {
      flushField(i);
      plainStart = i + 1;
    } else if (ch === '\r' || ch === '\n') {
      flushField(i);
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      plainStart = i + 1;
      if (row.length > 1 || row[0] !== '') {
        parsed.push(row);
      }
      row = [];
    } else {
      hasField = true;
    }
  }

  if (parsed.length < limit) {
    if (plainStart < len) field += input.slice(plainStart, len);
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      if (row.length > 1 || row[0] !== '') {
        parsed.push(row);
      }
    }
  }

  if (parsed.length === 0) {
    return { headers: [], rows: [], truncated: false, totalRows: 0 };
  }

  // Count remaining non-empty rows without allocating strings or arrays.
  let extraRows = 0;
  if (i < len) {
    let q = false;
    let atFieldStart = true;
    let hasDelimiter = false;
    let fieldHasChar = false;
    for (; i < len; i += 1) {
      const ch = input[i];
      if (q) {
        if (ch === '"') {
          if (input[i + 1] === '"') {
            fieldHasChar = true;
            i += 1;
          } else {
            q = false;
          }
        } else {
          fieldHasChar = true;
        }
        continue;
      }
      if (ch === '"' && atFieldStart) {
        q = true;
        atFieldStart = false;
      } else if (ch === delimiter) {
        hasDelimiter = true;
        atFieldStart = true;
      } else if (ch === '\r' || ch === '\n') {
        if (ch === '\r' && input[i + 1] === '\n') i += 1;
        if (hasDelimiter || fieldHasChar) extraRows += 1;
        hasDelimiter = false;
        fieldHasChar = false;
        atFieldStart = true;
      } else {
        fieldHasChar = true;
        atFieldStart = false;
      }
    }
    if (hasDelimiter || fieldHasChar) extraRows += 1;
  }

  const [headers, ...bodyRows] = parsed;
  const colCount = headers.length;
  const totalRows = bodyRows.length + extraRows;
  const truncated = totalRows > maxRows;
  const rows = bodyRows.slice(0, maxRows).map((r) => {
    if (r.length === colCount) return r;
    if (r.length > colCount) return r.slice(0, colCount);
    return [...r, ...Array<string>(colCount - r.length).fill('')];
  });

  return {
    headers,
    rows,
    truncated,
    totalRows,
  };
}

const MAX_SOURCE_LINES = 5_000;
const MAX_SOURCE_CHARS = 500_000;

/**
 * The start of a text the source view lays out, and what to say when that is
 * not all of it. The character limit covers files that are one huge line.
 */
export function clipSource(content: string): { text: string; notice?: string } {
  let totalLines = 1;
  let end = content.length;
  for (
    let index = content.indexOf('\n');
    index !== -1;
    index = content.indexOf('\n', index + 1)
  ) {
    if (totalLines === MAX_SOURCE_LINES) end = index;
    totalLines += 1;
  }
  if (end > MAX_SOURCE_CHARS) {
    return {
      text: content.slice(0, MAX_SOURCE_CHARS),
      notice: `已显示前 ${MAX_SOURCE_CHARS} 个字符（共 ${content.length} 个），完整内容请下载原文件。`,
    };
  }
  if (end < content.length) {
    return {
      text: content.slice(0, end),
      notice: `已显示前 ${MAX_SOURCE_LINES} 行（共 ${totalLines} 行），完整内容请下载原文件。`,
    };
  }
  return { text: content };
}

const MAX_PRETTY_JSON_CHARS = 512 * 1024;

export function formatJsonPretty(raw: string): {
  formatted: string;
  valid: boolean;
} {
  if (raw.length > MAX_PRETTY_JSON_CHARS) {
    return { formatted: raw, valid: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return { formatted: JSON.stringify(parsed, null, 2), valid: true };
  } catch {
    return { formatted: raw, valid: false };
  }
}
