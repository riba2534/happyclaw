import { describe, expect, test } from 'vitest';
import {
  classifyFilePreview,
  clipSource,
  formatJsonPretty,
  highlightLanguageForFile,
  parseDelimitedTable,
} from './file-preview';

describe('classifyFilePreview', () => {
  test('classifies supported preview categories and ignores dotfiles', () => {
    expect(classifyFilePreview('photo.png')).toBe('image');
    expect(classifyFilePreview('diagram.svg')).toBe('image');
    expect(classifyFilePreview('report.pdf')).toBe('pdf');
    expect(classifyFilePreview('sheet.xlsx')).toBe('office');
    expect(classifyFilePreview('README.md')).toBe('markdown');
    expect(classifyFilePreview('data.csv')).toBe('csv');
    expect(classifyFilePreview('data.tsv')).toBe('csv');
    expect(classifyFilePreview('config.json')).toBe('json');
    expect(classifyFilePreview('app.tsx')).toBe('code');
    expect(classifyFilePreview('notes.txt')).toBe('text');
    expect(classifyFilePreview('demo.mp4')).toBe('video');
    expect(classifyFilePreview('voice.mp3')).toBe('audio');
    expect(classifyFilePreview('bundle.zip')).toBe('unsupported');
    expect(classifyFilePreview('.xlsx')).toBe('unsupported');
    expect(classifyFilePreview('Makefile')).toBe('unsupported');
  });

  test('maps code extensions to highlight.js language ids', () => {
    expect(highlightLanguageForFile('index.ts')).toBe('typescript');
    expect(highlightLanguageForFile('App.swift')).toBe('swift');
    expect(highlightLanguageForFile('query.sql')).toBe('sql');
    expect(highlightLanguageForFile('unknown.bin')).toBeUndefined();
  });
});

describe('parseDelimitedTable', () => {
  test('parses RFC 4180 quoted commas, escaped quotes, CRLF, and UTF-8 BOM', () => {
    const csv =
      '﻿name,note,score\r\n"Alice, A","says ""hi""",98\r\nBob,plain,85\r\n';
    const table = parseDelimitedTable(csv);
    expect(table.headers).toEqual(['name', 'note', 'score']);
    expect(table.rows).toEqual([
      ['Alice, A', 'says "hi"', '98'],
      ['Bob', 'plain', '85'],
    ]);
    expect(table.truncated).toBe(false);
    expect(table.totalRows).toBe(2);
  });

  test('parses TSV and enforces maxRows cap', () => {
    const tsv = ['a\tb', '1\t2', '3\t4', '5\t6'].join('\n');
    const table = parseDelimitedTable(tsv, '\t', 2);
    expect(table.headers).toEqual(['a', 'b']);
    expect(table.rows).toEqual([
      ['1', '2'],
      ['3', '4'],
    ]);
    expect(table.truncated).toBe(true);
    expect(table.totalRows).toBe(3);
  });

  test('early-stops cell allocation after maxRows while counting quoted multiline rows accurately', () => {
    const lines = [
      'id,note',
      '1,first',
      '2,"line a\nline b"',
      '',
      '3,"escaped ""quote""\nstill row 3"',
      '""',
      '4,last',
    ];
    const table = parseDelimitedTable(lines.join('\n'), ',', 1);
    expect(table.headers).toEqual(['id', 'note']);
    expect(table.rows).toEqual([['1', 'first']]);
    expect(table.truncated).toBe(true);
    expect(table.totalRows).toBe(4);
  });
});

describe('clipSource', () => {
  test('leaves a text within the limits alone', () => {
    const text = Array.from({ length: 5_000 }, (_, i) => `line ${i}`).join(
      '\n',
    );
    expect(clipSource(text)).toEqual({ text });
    expect(clipSource('')).toEqual({ text: '' });
  });

  test('shows the first lines of a long text and says how many there are', () => {
    const clipped = clipSource('a,b\n'.repeat(260_000));
    expect(clipped.text.split('\n')).toHaveLength(5_000);
    expect(clipped.notice).toContain('前 5000 行（共 260001 行）');
  });

  test('cuts a text that is one huge line', () => {
    const clipped = clipSource('x'.repeat(2_000_000));
    expect(clipped.text).toHaveLength(500_000);
    expect(clipped.notice).toContain('前 500000 个字符（共 2000000 个）');
  });
});

describe('formatJsonPretty', () => {
  test('pretty-prints valid JSON and falls back cleanly on invalid JSON', () => {
    expect(formatJsonPretty('{"a":1,"b":[2,3]}')).toEqual({
      formatted: '{\n  "a": 1,\n  "b": [\n    2,\n    3\n  ]\n}',
      valid: true,
    });
    expect(formatJsonPretty('{broken')).toEqual({
      formatted: '{broken',
      valid: false,
    });
  });
});
