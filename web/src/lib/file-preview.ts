import { isOfficeFile } from '../components/chat/OfficePreview';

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
  if (isOfficeFile(name)) return 'office';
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
 * RFC 4180 delimited text parser (CSV / TSV) with row cap so huge exports stay
 * responsive when previewed in the browser.
 */
export function parseDelimitedTable(
  raw: string,
  delimiter: ',' | '\t' = ',',
  maxRows = 500,
): ParsedDelimitedTable {
  const input = raw.startsWith('﻿') ? raw.slice(1) : raw;
  const parsed: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') {
        parsed.push(row);
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') {
      parsed.push(row);
    }
  }

  if (parsed.length === 0) {
    return { headers: [], rows: [], truncated: false, totalRows: 0 };
  }

  const [headers, ...allBody] = parsed;
  const colCount = headers.length;
  const truncated = allBody.length > maxRows;
  const rows = allBody.slice(0, maxRows).map((r) => {
    if (r.length === colCount) return r;
    if (r.length > colCount) return r.slice(0, colCount);
    return [...r, ...Array<string>(colCount - r.length).fill('')];
  });

  return {
    headers,
    rows,
    truncated,
    totalRows: allBody.length,
  };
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
