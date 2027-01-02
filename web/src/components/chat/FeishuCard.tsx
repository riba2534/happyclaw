import { memo, useState, type CSSProperties } from 'react';
import ReactMarkdown from 'react-markdown';
import type {
  FeishuCardAttachment,
  FeishuCardBlock,
} from '../../../../src/feishu-card-view';
import { cn } from '@/lib/utils';
import { REMARK_BASE } from '../../lib/markdown/pipeline';
import { remarkLiteralHtml } from '../../lib/markdown/remark-literal-html';
import { useIsPhone } from '../layout/phone';

const HEADER_COLORS: Record<string, string> = {
  blue: 'border-chart-3/30 bg-chart-3/10',
  wathet: 'border-chart-3/30 bg-chart-3/10',
  turquoise: 'border-chart-1/30 bg-chart-1/10',
  green: 'border-success/30 bg-success/10',
  yellow: 'border-warning/30 bg-warning/10',
  orange: 'border-warning/30 bg-warning/10',
  red: 'border-error/30 bg-error/10',
  purple: 'border-chart-4/30 bg-chart-4/10',
  indigo: 'border-chart-3/30 bg-chart-3/10',
  carmine: 'border-error/30 bg-error/10',
  violet: 'border-chart-4/30 bg-chart-4/10',
};

// Ordinary replies preserve unknown HTML as source text. A provider card may
// carry credentials in HTML attributes, so discard all raw HTML here.
const CARD_MARKDOWN_PLUGINS = REMARK_BASE.filter(
  (plugin) => plugin !== remarkLiteralHtml,
);

/** Display-only Markdown: even a link or image is text, with no network action. */
function CardMarkdown({ text }: { text: string }) {
  // Most table cells are labels or numbers. Avoid constructing a Markdown
  // parser for each of the up to 2,000 plain cells in a provider table.
  if (
    !/[\\`*_~[\]<>|&#\n]/.test(text) &&
    !/^\s*(?:[-+>]|\d+[.)])\s/.test(text)
  ) {
    return (
      <div className="min-w-0 break-words text-body leading-relaxed">
        {text}
      </div>
    );
  }
  return (
    <div className="min-w-0 break-words text-body leading-relaxed [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5 [&_blockquote]:border-l-2 [&_blockquote]:border-surface-border [&_blockquote]:pl-3 [&_blockquote]:text-muted-foreground [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-muted/50 [&_pre]:p-3 [&_code]:break-all [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_table]:w-full [&_th]:border-b [&_th]:border-surface-border [&_th]:p-2 [&_th]:text-left [&_td]:border-b [&_td]:border-surface-border [&_td]:p-2">
      <ReactMarkdown
        remarkPlugins={CARD_MARKDOWN_PLUGINS}
        skipHtml
        urlTransform={() => ''}
        components={{
          a: ({ children }) => <span>{children}</span>,
          img: ({ alt }) => <span>{alt || '图片'}</span>,
          table: ({ children }) => (
            <div className="max-w-full overflow-x-auto">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

function CardTable({ columns, rows }: { columns: string[]; rows: string[][] }) {
  return (
    <div className="max-w-full overflow-x-auto rounded-lg border border-surface-border">
      <table className="w-full border-collapse text-left text-body tabular-nums">
        <thead className="bg-muted/40 text-muted-foreground">
          <tr>
            {columns.map((column, index) => (
              <th key={index} scope="col" className="px-3 py-2.5 font-medium">
                <CardMarkdown text={column} />
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-surface-border">
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {columns.map((_, columnIndex) => (
                <td
                  key={columnIndex}
                  className="max-w-72 px-3 py-2.5 align-top"
                >
                  <CardMarkdown text={row[columnIndex] ?? ''} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type ChartBlock = Extract<FeishuCardBlock, { type: 'chart' }>;
const SERIES_COLORS = [
  'var(--chart-3)',
  'var(--success)',
  'var(--warning)',
  'var(--chart-4)',
  'var(--error)',
  'var(--chart-1)',
];
const formatNumber = new Intl.NumberFormat('zh-CN', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

function CardChart({ block }: { block: ChartBlock }) {
  const phone = useIsPhone();
  const [showData, setShowData] = useState(false);
  const width = phone ? 360 : 640;
  const height = phone ? 250 : 270;
  const left = 48;
  const right = 18;
  const top = 14;
  const bottom = 38;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const values = block.series.flatMap((series) =>
    series.values.filter(
      (value): value is number => value !== null && Number.isFinite(value),
    ),
  );
  const minimum = Math.min(0, ...values);
  const maximum = Math.max(0, ...values);
  const range = maximum - minimum || 1;
  const domainMax = maximum === minimum ? minimum + 1 : maximum;
  const y = (value: number) => top + ((domainMax - value) / range) * plotHeight;
  const slotWidth = plotWidth / Math.max(1, block.labels.length);
  const x = (index: number) => left + slotWidth * (index + 0.5);
  const title = block.title || (block.kind === 'line' ? '折线图' : '柱状图');
  const labelStep = Math.max(
    1,
    Math.ceil(block.labels.length / (phone ? 4 : 8)),
  );
  const colorOf = (index: number) =>
    SERIES_COLORS[index % SERIES_COLORS.length];

  return (
    <figure className="min-w-0 space-y-3">
      {block.title && (
        <figcaption className="text-body font-medium">{block.title}</figcaption>
      )}
      <svg
        role="img"
        aria-label={title}
        data-feishu-chart={block.kind}
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full overflow-visible text-muted-foreground"
      >
        <title>{title}</title>
        <desc>
          {block.series.map((series) => series.name).join('、')}
          ，详细数值见下方数据表。
        </desc>
        {[0, 1, 2, 3, 4].map((tick) => {
          const value = minimum + (range * tick) / 4;
          const at = y(value);
          return (
            <g key={tick}>
              <line
                x1={left}
                x2={width - right}
                y1={at}
                y2={at}
                stroke="currentColor"
                opacity={0.15}
              />
              <text
                x={left - 8}
                y={at + 4}
                textAnchor="end"
                fill="currentColor"
                fontSize={11}
              >
                {formatNumber.format(value)}
              </text>
            </g>
          );
        })}
        {block.labels.map((label, index) =>
          index % labelStep === 0 ? (
            <text
              key={index}
              x={x(index)}
              y={height - 12}
              textAnchor="middle"
              fill="currentColor"
              fontSize={11}
            >
              {label.length > 12 ? `${label.slice(0, 11)}…` : label}
              <title>{label}</title>
            </text>
          ) : null,
        )}
        {block.series.map((series, seriesIndex) => {
          const color = colorOf(seriesIndex);
          const points = series.values.slice(0, block.labels.length);
          const barWidth = Math.min(
            36,
            (slotWidth * 0.76) / Math.max(1, block.series.length),
          );
          let lineStarted = false;
          const path = points
            .map((value, index) => {
              if (value === null || !Number.isFinite(value)) {
                lineStarted = false;
                return '';
              }
              const command = lineStarted ? 'L' : 'M';
              lineStarted = true;
              return `${command}${x(index)},${y(value)}`;
            })
            .join(' ');
          return (
            <g key={seriesIndex} fill={color}>
              {block.kind === 'line' && (
                <path
                  d={path}
                  fill="none"
                  stroke={color}
                  strokeWidth={2.5}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}
              {points.map((value, index) => {
                if (value === null || !Number.isFinite(value)) return null;
                const description = `${series.name} · ${block.labels[index]} · ${value}`;
                return block.kind === 'line' ? (
                  <circle key={index} cx={x(index)} cy={y(value)} r={3}>
                    <title>{description}</title>
                  </circle>
                ) : (
                  <rect
                    key={index}
                    x={
                      x(index) +
                      (seriesIndex - block.series.length / 2) * barWidth
                    }
                    y={Math.min(y(0), y(value))}
                    width={Math.max(0.5, barWidth - 2)}
                    height={Math.abs(y(0) - y(value))}
                    rx={2}
                  >
                    <title>{description}</title>
                  </rect>
                );
              })}
            </g>
          );
        })}
      </svg>
      <ul
        aria-label="图例"
        className="flex flex-wrap justify-center gap-x-4 gap-y-1 text-caption text-muted-foreground"
      >
        {block.series.map((series, index) => (
          <li key={index} className="flex items-center gap-1.5">
            <span
              className="size-2 rounded-full"
              style={{ backgroundColor: colorOf(index) }}
            />
            {series.name}
          </li>
        ))}
      </ul>
      <details
        className="text-caption text-muted-foreground"
        onToggle={(event) => setShowData(event.currentTarget.open)}
      >
        <summary className="w-fit cursor-pointer py-1">查看图表数据</summary>
        {showData && (
          <div className="mt-2 text-foreground">
            <CardTable
              columns={['项目', ...block.series.map((series) => series.name)]}
              rows={block.labels.map((label, index) => [
                label,
                ...block.series.map((series) =>
                  series.values[index] == null
                    ? '—'
                    : String(series.values[index]),
                ),
              ])}
            />
          </div>
        )}
      </details>
    </figure>
  );
}

function CardBlocks({
  blocks,
  depth = 0,
}: {
  blocks: FeishuCardBlock[];
  depth?: number;
}) {
  if (depth > 8) return null;
  return (
    <div className="min-w-0 space-y-3">
      {blocks.map((block, index) => {
        switch (block.type) {
          case 'markdown':
            return <CardMarkdown key={index} text={block.text} />;
          case 'text':
            return (
              <p
                key={index}
                className="whitespace-pre-wrap break-words text-body leading-relaxed"
              >
                {block.text}
              </p>
            );
          case 'divider':
            return <hr key={index} className="border-surface-border" />;
          case 'table':
            return (
              <CardTable
                key={index}
                columns={block.columns}
                rows={block.rows}
              />
            );
          case 'columns':
            return (
              <div
                key={index}
                className="grid min-w-0 grid-cols-[repeat(var(--card-columns),minmax(0,1fr))] gap-4 phone:grid-cols-1"
                style={
                  {
                    '--card-columns': Math.max(
                      1,
                      Math.min(4, block.columns.length),
                    ),
                  } as CSSProperties
                }
              >
                {block.columns.map((column, columnIndex) => (
                  <CardBlocks
                    key={columnIndex}
                    blocks={column}
                    depth={depth + 1}
                  />
                ))}
              </div>
            );
          case 'chart':
            return <CardChart key={index} block={block} />;
          case 'button':
            return (
              <button
                key={index}
                type="button"
                disabled
                data-card-button-state={
                  block.disabled ? 'disabled' : 'available'
                }
                title="只读展示，请在飞书中操作"
                className={cn(
                  'mr-2 inline-flex min-h-9 max-w-full cursor-default items-center gap-2 rounded-lg border px-3 py-1.5 text-body font-medium',
                  block.style === 'primary'
                    ? 'border-primary/25 bg-primary/10 text-primary-text'
                    : block.style === 'danger'
                      ? 'border-error/25 bg-error/10 text-error'
                      : 'border-surface-border bg-muted/30 text-foreground',
                  block.disabled && 'opacity-50',
                )}
              >
                <span className="break-words">{block.label}</span>
                {block.disabled && (
                  <span className="shrink-0 text-micro font-normal">
                    不可用
                  </span>
                )}
              </button>
            );
          default:
            return null;
        }
      })}
    </div>
  );
}

export const FeishuCard = memo(function FeishuCard({
  card,
}: {
  card: FeishuCardAttachment;
}) {
  return (
    <article
      data-feishu-card
      data-feishu-message-id={card.messageId}
      data-feishu-card-revision={card.revision}
      aria-label={card.title || '飞书卡片'}
      className="min-w-0 overflow-hidden rounded-xl border border-surface-border bg-surface-raised text-foreground"
    >
      <header
        className={cn(
          'border-b px-4 py-3',
          HEADER_COLORS[card.color ?? ''] ??
            'border-surface-border bg-muted/30',
        )}
      >
        <div className="flex min-w-0 items-start justify-between gap-3">
          <h3 className="min-w-0 break-words text-body-lg font-semibold">
            {card.title || '飞书卡片'}
          </h3>
          <span className="mt-0.5 shrink-0 text-micro font-normal opacity-65">
            只读
          </span>
        </div>
      </header>
      <div className="space-y-3 p-4 phone:p-3">
        {card.historical && (
          <p className="rounded-md bg-warning/10 px-3 py-2 text-caption text-warning">
            初次发送快照，最新状态未知
          </p>
        )}
        <CardBlocks blocks={card.blocks} />
      </div>
    </article>
  );
});
