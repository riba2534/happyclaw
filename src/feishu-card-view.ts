/** Display-only card data. Provider actions and credentials never cross this boundary. */
export type FeishuCardBlock =
  | { type: 'markdown' | 'text'; text: string }
  | { type: 'divider' }
  | { type: 'table'; columns: string[]; rows: string[][] }
  | { type: 'columns'; columns: FeishuCardBlock[][] }
  | {
      type: 'chart';
      kind: 'line' | 'bar';
      title?: string;
      labels: string[];
      series: { name: string; values: (number | null)[] }[];
    }
  | {
      type: 'button';
      label: string;
      style?: 'primary' | 'danger' | 'default';
      disabled: boolean;
    };

export interface FeishuCardAttachment {
  type: 'feishu_card';
  messageId?: string;
  providerWatermarkMs?: number;
  awaitingPatchVersion?: boolean;
  revision: number;
  historical?: boolean;
  title?: string;
  color?: string;
  blocks: FeishuCardBlock[];
}

const MAX_DEPTH = 8;
const MAX_ELEMENTS = 120;
const MAX_COLUMNS = 20;
const MAX_ROWS = 100;
const MAX_POINTS = 200;
const MAX_SERIES = 8;
const MAX_TEXT = 24_000;
const COLORS = new Set([
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
  'gray',
]);
const SENSITIVE_FIELD =
  /(?:nonce|authorization|credential|password|secret|cookie|signature|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|^token$)/i;

type RecordValue = Record<string, unknown>;
interface Budget {
  elements: number;
  text: number;
  cells: number;
  truncated: boolean;
  incomplete: boolean;
  imageKeys: Set<string>;
  maxImageKeys: number;
}

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as RecordValue)
    : {};
}

function array(value: unknown, limit = MAX_ELEMENTS): unknown[] {
  return Array.isArray(value) ? value.slice(0, limit) : [];
}

function jsonObject(value: unknown): RecordValue {
  if (typeof value !== 'string') return record(value);
  // Only the known card / chart-spec containers accept serialized JSON.
  if (value.length > 64_000) return {};
  try {
    return record(JSON.parse(value));
  } catch {
    return {};
  }
}

/** Keep link labels, never destinations, including nested Markdown URLs. */
function removeMarkdownDestinations(text: string): string {
  let output = '';
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === ']' && (text[index + 1] === '(' || text[index + 1] === '[')) {
      output += char;
      const opening = text[++index];
      const closing = opening === '(' ? ')' : ']';
      let depth = 1;
      while (++index < text.length && depth > 0) {
        if (text[index] === '\\') index++;
        else if (text[index] === opening) depth++;
        else if (text[index] === closing) depth--;
      }
      index--;
      continue;
    }
    output += char;
  }
  return output;
}

function visibleText(value: unknown, budget: Budget): string {
  if (budget.text <= 0) {
    if (typeof value === 'string' && value.length > 0) budget.truncated = true;
    return '';
  }
  const source =
    typeof value === 'string'
      ? value
      : typeof value === 'number' && Number.isFinite(value)
        ? String(value)
        : typeof value === 'boolean'
          ? String(value)
          : '';
  if (
    /^\s*\{/.test(source) ||
    /^\s*\[\s*(?:["{\[\]\d-]|true\b|false\b|null\b)/.test(source)
  ) {
    return '';
  }
  let limit = budget.text;
  if (limit > 0 && /[\uD800-\uDBFF]/.test(source[limit - 1] ?? '')) limit--;
  if (source.length > limit) budget.truncated = true;
  let text = source.slice(0, limit).trim();
  if (!text) return '';
  // Malformed/unknown components must not surface serialized payloads.
  if (/^[\[{]/.test(text)) {
    try {
      if (typeof JSON.parse(text) === 'object') return '';
    } catch {
      // Ordinary Markdown may start with a bracket.
    }
  }
  text = removeMarkdownDestinations(text)
    .replace(/^\s{0,3}\[[^\]\r\n]+\]:[^\r\n]*$/gm, '')
    .replace(/<\s*(script|style)\b[^<>]*>[\s\S]*?(?:<\s*\/\s*\1\s*>|$)/gi, '')
    .replace(/<at\b[^<>]*>([^<>]*?)<\/at>/gi, '@$1')
    .replace(/<[^<>]*>/g, '')
    .replace(/\b[a-z][a-z\d+.-]{0,32}:\/\/[^\s<>]+|\/\/[^\s<>]+/gi, '')
    .replace(/\b(?:javascript|data|vbscript|file):[^\s<>]*/gi, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  budget.text -= text.length;
  return text;
}

/** Only known, visible text properties are read from rich-text objects. */
function textOf(value: unknown, budget: Budget): string {
  if (value === null || typeof value !== 'object') {
    return visibleText(value, budget);
  }
  const item = record(value);
  return visibleText(item.content ?? item.text, budget);
}

function safeField(value: unknown): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    !SENSITIVE_FIELD.test(value) &&
    !['__proto__', 'constructor', 'prototype'].includes(value)
    ? value
    : undefined;
}

function valueAt(row: unknown, field: string, index: number): unknown {
  return Array.isArray(row) ? row[index] : record(row)[field];
}

function tableBlock(
  element: RecordValue,
  budget: Budget,
): FeishuCardBlock | undefined {
  if (
    (Array.isArray(element.columns) && element.columns.length > MAX_COLUMNS) ||
    (Array.isArray(element.rows) && element.rows.length > MAX_ROWS)
  ) {
    budget.truncated = true;
  }
  const definitions = array(element.columns, MAX_COLUMNS).map(record);
  const fields = definitions
    .map((column, index) => ({
      field: safeField(column.name ?? column.key),
      label: textOf(column.display_name ?? column.title ?? column.name, budget),
      index,
    }))
    .filter((column): column is typeof column & { field: string } =>
      Boolean(column.field),
    );
  if (fields.length === 0) return undefined;
  const rowLimit = Math.floor(budget.cells / fields.length);
  if (Array.isArray(element.rows) && element.rows.length > rowLimit) {
    budget.truncated = true;
  }
  const rows = array(element.rows, MAX_ROWS)
    .slice(0, rowLimit)
    .map((row) =>
      fields.map(({ field, index }) => {
        budget.cells--;
        return textOf(valueAt(row, field, index), budget);
      }),
    );
  return {
    type: 'table',
    columns: fields.map(({ label }, index) => label || `列 ${index + 1}`),
    rows,
  };
}

function chartRows(spec: RecordValue, budget: Budget): RecordValue[] {
  const data = spec.data;
  const datasets = Array.isArray(data) ? data.slice(0, 20) : [data];
  const dataset =
    datasets.find((entry) => record(entry).id === spec.dataId) ?? datasets[0];
  const values = Array.isArray(record(dataset).values)
    ? record(dataset).values
    : Array.isArray(data) &&
        !datasets.some((entry) => Array.isArray(record(entry).values))
      ? data
      : [];
  if (Array.isArray(values) && values.length > 1_000) budget.truncated = true;
  return array(values, 1_000).map(record);
}

function chartFallback(
  rows: RecordValue[],
  budget: Budget,
): FeishuCardBlock | undefined {
  // Sparse series may first appear in a later row. Keep one extra column
  // so tableBlock can report clipping and protect the last full snapshot.
  const names = new Set<string>();
  for (const row of rows.slice(0, MAX_ROWS)) {
    for (const name of Object.keys(row)) {
      if (safeField(name)) names.add(name);
      if (names.size > MAX_COLUMNS) break;
    }
    if (names.size > MAX_COLUMNS) break;
  }
  if (!names.size) return undefined;
  const columns = Array.from(names, (name) => ({ name }));
  return tableBlock({ columns, rows }, budget);
}

function chartBlock(element: RecordValue, budget: Budget): FeishuCardBlock[] {
  const spec = jsonObject(element.chart_spec);
  const rows = chartRows(spec, budget);
  const kind = spec.type;
  const xFields = Array.isArray(spec.xField) ? spec.xField : [spec.xField];
  const yFields = Array.isArray(spec.yField) ? spec.yField : [spec.yField];
  const horizontal = kind === 'bar' && spec.direction === 'horizontal';
  const labelField = safeField(horizontal ? yFields[0] : xFields[0]);
  const valueFields = (horizontal ? xFields : yFields)
    .map(safeField)
    .filter((field): field is string => Boolean(field))
    .slice(0, MAX_SERIES);
  const seriesField = safeField(spec.seriesField ?? xFields[1]);
  const title = textOf(record(spec.title).text ?? spec.title, budget);
  const fallback = (): FeishuCardBlock[] => {
    const table = chartFallback(rows, budget);
    // A complete data table can refresh the rest of the card in history.
    // Missing data or an exceeded table budget must not replace a full card.
    if (!table) budget.incomplete = true;
    return [
      {
        type: 'text',
        text: `${title ? `${title}\n` : ''}此图表暂不支持绘制${table ? '，以下为原始数据。' : '，请在飞书查看。'}`,
      },
      ...(table ? [table] : []),
    ];
  };
  // Stacked and percentage series require transforms absent from this DTO.
  if (
    (kind !== 'line' && kind !== 'bar') ||
    spec.stack === true ||
    spec.percent === true ||
    !labelField ||
    valueFields.length === 0 ||
    rows.length === 0
  ) {
    return fallback();
  }

  const labels: string[] = [];
  const labelIndexes = new Map<string, number>();
  const valuesBySeries = new Map<string, Map<number, number | null>>();
  let cells = 0;
  for (const row of rows) {
    const rawLabel = row[labelField];
    if (typeof rawLabel !== 'string' && typeof rawLabel !== 'number') continue;
    const labelKey = String(rawLabel);
    let labelIndex = labelIndexes.get(labelKey);
    if (labelIndex === undefined) {
      if (labels.length >= MAX_POINTS) {
        budget.truncated = true;
        break;
      }
      labelIndex = labels.length;
      labelIndexes.set(labelKey, labelIndex);
      labels.push(visibleText(rawLabel, budget));
    }
    const rawGroup = seriesField ? row[seriesField] : undefined;
    const group =
      typeof rawGroup === 'string' || typeof rawGroup === 'number'
        ? String(rawGroup)
        : '';
    for (const field of valueFields) {
      if (cells >= budget.cells) {
        budget.truncated = true;
        break;
      }
      const key = `${group}\u0000${field}`;
      let values = valuesBySeries.get(key);
      if (!values) {
        if (valuesBySeries.size >= MAX_SERIES) {
          budget.truncated = true;
          continue;
        }
        values = new Map();
        valuesBySeries.set(key, values);
      }
      // Without a declared aggregation there is no faithful way to plot
      // duplicate category/series pairs. Keep every row in a readable table.
      if (values.has(labelIndex)) return fallback();
      const raw = row[field];
      const value =
        typeof raw === 'number'
          ? raw
          : typeof raw === 'string' && raw.trim()
            ? Number(raw)
            : Number.NaN;
      values.set(labelIndex, Number.isFinite(value) ? value : null);
      cells++;
    }
  }
  if (
    labels.length === 0 ||
    ![...valuesBySeries.values()].some((values) =>
      [...values.values()].some((value) => value !== null),
    )
  ) {
    return fallback();
  }
  budget.cells -= cells;
  const series = [...valuesBySeries].map(([key, values]) => {
    const [group, field] = key.split('\u0000');
    return {
      name: visibleText(
        group && valueFields.length === 1
          ? group
          : group
            ? `${group} · ${field}`
            : field,
        budget,
      ),
      values: labels.map((_, index) => values.get(index) ?? null),
    };
  });
  return [{ type: 'chart', kind, ...(title ? { title } : {}), labels, series }];
}

function blocksOf(
  elements: unknown,
  budget: Budget,
  depth = 0,
): FeishuCardBlock[] {
  if (depth >= MAX_DEPTH || budget.elements <= 0) {
    if (Array.isArray(elements) && elements.length > 0) budget.truncated = true;
    return [];
  }
  if (Array.isArray(elements) && elements.length > budget.elements) {
    budget.truncated = true;
  }
  const blocks: FeishuCardBlock[] = [];
  for (const value of array(elements, budget.elements)) {
    if (budget.elements-- <= 0) {
      budget.truncated = true;
      break;
    }
    if (Array.isArray(value)) {
      blocks.push(...blocksOf(value, budget, depth + 1));
      continue;
    }
    const element = record(value);
    const tag = element.tag;
    switch (tag) {
      case 'markdown':
      case 'lark_md':
      case 'plain_text':
      case 'text':
      case 'a': {
        const text =
          tag === 'a'
            ? textOf(element.text ?? element.content ?? element.title, budget)
            : textOf(element, budget);
        if (text) {
          blocks.push({
            type: tag === 'markdown' || tag === 'lark_md' ? 'markdown' : 'text',
            text,
          });
        }
        break;
      }
      case 'hr':
        blocks.push({ type: 'divider' });
        break;
      case 'button': {
        const label = textOf(element.text, budget) || '按钮';
        blocks.push({
          type: 'button',
          label,
          style:
            element.type === 'primary' || element.type === 'danger'
              ? element.type
              : 'default',
          disabled: element.disabled === true,
        });
        break;
      }
      case 'table': {
        const table = tableBlock(element, budget);
        blocks.push(
          table ?? { type: 'text', text: '表格缺少可显示的列，请在飞书查看。' },
        );
        break;
      }
      case 'chart':
        blocks.push(...chartBlock(element, budget));
        break;
      case 'column_set': {
        if (Array.isArray(element.columns) && element.columns.length > 6) {
          budget.truncated = true;
        }
        const columns = array(element.columns, 6).map((column) =>
          blocksOf(record(column).elements, budget, depth + 1),
        );
        if (columns.some((column) => column.length > 0)) {
          blocks.push({ type: 'columns', columns });
        }
        break;
      }
      case 'action':
        blocks.push(...blocksOf(element.actions, budget, depth + 1));
        break;
      case 'note':
        blocks.push(...blocksOf(element.elements, budget, depth + 1));
        break;
      case 'div': {
        const text = textOf(element.text, budget);
        if (text) {
          blocks.push({
            type: record(element.text).tag === 'lark_md' ? 'markdown' : 'text',
            text,
          });
        }
        const fields = array(element.fields).map((field) => ({
          tag: 'div',
          text: record(field).text,
        }));
        blocks.push(...blocksOf(fields, budget, depth + 1));
        if (
          ['button', 'img', 'image'].includes(String(record(element.extra).tag))
        ) {
          blocks.push(...blocksOf([element.extra], budget, depth + 1));
        }
        break;
      }
      case 'img':
      case 'image': {
        const key = element.img_key ?? element.image_key;
        if (typeof key === 'string' && /^[\w-]{1,512}$/.test(key)) {
          if (
            budget.imageKeys.size < budget.maxImageKeys ||
            budget.imageKeys.has(key)
          ) {
            budget.imageKeys.add(key);
          } else {
            budget.truncated = true;
          }
        }
        const alt = textOf(element.alt, budget);
        blocks.push({
          type: 'text',
          text: alt ? `[图片] ${alt}` : '[图片]',
        });
        break;
      }
      default: {
        budget.incomplete = true;
        // An unknown component may still provide visible text or children.
        // Never recursively enumerate arbitrary objects such as action.value.
        const text = textOf(
          element.text ?? element.content ?? element.title,
          budget,
        );
        const children = blocksOf(element.elements, budget, depth + 1);
        if (text) blocks.push({ type: 'text', text });
        blocks.push(...children);
        if (!text && children.length === 0) {
          blocks.push({
            type: 'text',
            text: '此组件暂无可显示的文字，请在飞书查看。',
          });
        }
      }
    }
  }
  return blocks;
}

function readableBlock(block: FeishuCardBlock): string {
  switch (block.type) {
    case 'text':
    case 'markdown':
      return block.text;
    case 'divider':
      return '';
    case 'button':
      return `${block.label}${block.disabled ? '（已禁用）' : ''}（只读）`;
    case 'columns':
      return block.columns
        .map((column) => column.map(readableBlock).join('\n'))
        .join('\n');
    case 'table':
      return [
        block.columns.join(' | '),
        ...block.rows.map((row) => row.join(' | ')),
      ].join('\n');
    case 'chart':
      return [
        block.title ?? (block.kind === 'line' ? '折线图' : '柱状图'),
        ['项目', ...block.series.map((series) => series.name)].join(' | '),
        ...block.labels.map((label, index) =>
          [
            label,
            ...block.series.map((series) => series.values[index] ?? '—'),
          ].join(' | '),
        ),
      ].join('\n');
  }
}

/**
 * Build a bounded public representation from a Feishu card. The raw card stays
 * server-side. Nothing here can execute a callback, carry a provider image URL,
 * or disclose a button's action/value/behaviors payload.
 */
export function feishuCardView(
  card: unknown,
  limits: {
    maxElements?: number;
    maxTextChars?: number;
    maxImageKeys?: number;
  } = {},
): {
  content: string;
  attachment: FeishuCardAttachment;
  /** Server-only resources for inbound references; never store in attachments. */
  imageKeys: string[];
  truncated: boolean;
} {
  const source = jsonObject(card);
  const bounded = (
    value: number | undefined,
    fallback: number,
    maximum: number,
  ): number =>
    Number.isSafeInteger(value)
      ? Math.max(0, Math.min(value!, maximum))
      : fallback;
  const textLimit = bounded(limits.maxTextChars, MAX_TEXT, MAX_TEXT);
  const budget: Budget = {
    elements: bounded(limits.maxElements, MAX_ELEMENTS, 500),
    text: textLimit,
    cells: 1_000,
    truncated: false,
    incomplete: false,
    imageKeys: new Set(),
    maxImageKeys: bounded(limits.maxImageKeys, 12, 20),
  };
  const header = record(source.header);
  const title = textOf(header.title ?? source.title, budget);
  const template = header.template ?? record(header.theme).color_style;
  const color =
    typeof template === 'string' && COLORS.has(template) ? template : undefined;
  const body = record(source.body);
  const localized = record(source.i18n_elements);
  const elements =
    body.elements ?? source.elements ?? localized.zh_cn ?? localized.en_us;
  const blocks = blocksOf(elements, budget);
  if (blocks.length === 0) {
    budget.incomplete = true;
    blocks.push({
      type: 'text',
      text: '卡片包含暂不支持的内容，请在飞书查看。',
    });
  }
  const bodyContent = [title, ...blocks.map(readableBlock)]
    .filter(Boolean)
    .join('\n\n');
  if (bodyContent.length > textLimit) budget.truncated = true;
  let content = bodyContent;
  if (budget.truncated) {
    const note = '部分内容超出展示限制，请在飞书查看完整卡片。';
    blocks.push({ type: 'text', text: note });
    // Keep the explanation inside the same bound as the text. Appending it
    // and then slicing silently discarded it whenever the body filled the cap.
    const marker = textLimit >= note.length ? note : textLimit > 0 ? '…' : '';
    let end = Math.max(0, textLimit - marker.length - 2);
    if (end > 0 && /[\uD800-\uDBFF]/.test(bodyContent[end - 1] ?? '')) end--;
    const prefix = bodyContent.slice(0, end).trimEnd();
    content = [prefix, marker].filter(Boolean).join('\n\n');
  }
  return {
    content,
    imageKeys: [...budget.imageKeys],
    truncated: budget.truncated || budget.incomplete,
    attachment: {
      type: 'feishu_card',
      revision: 1,
      ...(title ? { title } : {}),
      ...(color ? { color } : {}),
      blocks,
    },
  };
}
