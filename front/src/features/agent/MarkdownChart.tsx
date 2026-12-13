import { isValidElement, type ComponentProps, type ReactNode } from "react";
import { z } from "zod";

const chartSchema = z
  .object({
    type: z.enum(["bar", "line", "area", "pie", "dot"]),
    title: z.string().max(120).optional(),
    labels: z.array(z.string().min(1).max(80)).min(1).max(40),
    series: z
      .array(
        z.object({
          name: z.string().min(1).max(60),
          values: z.array(z.number().finite().nullable()).max(40),
        }),
      )
      .min(1)
      .max(6),
    unit: z.string().max(32).optional(),
    xAxisLabel: z.string().max(80).optional(),
    yAxisLabel: z.string().max(80).optional(),
    locale: z.string().max(35).optional(),
  })
  .superRefine((chart, ctx) => {
    chart.series.forEach((series, index) => {
      if (series.values.length !== chart.labels.length) {
        ctx.addIssue({
          code: "custom",
          path: ["series", index, "values"],
          message: "Every series must contain one value per label.",
        });
      }
    });
    if (chart.type === "pie") {
      if (chart.series.length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["series"],
          message: "Pie charts accept one series.",
        });
      }
      if (chart.series[0]?.values.some((value) => value !== null && value < 0)) {
        ctx.addIssue({
          code: "custom",
          path: ["series", 0, "values"],
          message: "Pie chart values cannot be negative.",
        });
      }
      if (!chart.series[0]?.values.some((value) => value !== null && value > 0)) {
        ctx.addIssue({
          code: "custom",
          path: ["series", 0, "values"],
          message: "Pie charts need at least one positive value.",
        });
      }
    } else if (
      !chart.series.some((series) =>
        series.values.some((value) => value !== null),
      )
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["series"],
        message: "Charts need at least one numeric value.",
      });
    }
    if (chart.locale) {
      try {
        Intl.getCanonicalLocales(chart.locale);
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["locale"],
          message: "Invalid locale.",
        });
      }
    }
  });

export type MarkdownChartData = z.infer<typeof chartSchema>;

export function parseMarkdownChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  try {
    const result = chartSchema.safeParse(JSON.parse(source));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function parseChartNumber(source: string) {
  const normalized = source
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0))
    .replace(/[−﹣－]/g, "-")
    .replace(/٫/g, ".")
    .replace(/٬/g, ",")
    .replace(/[\s\u00a0\u202f]/g, "");
  const sign = normalized.startsWith("-") ? "-" : "";
  const unsigned = normalized.replace(/^[+-]/, "");
  let number = unsigned;
  const marks = [...unsigned.matchAll(/[.,]/g)];
  if (marks.length) {
    const lastMark = marks.at(-1)!.index!;
    const decimalMark = unsigned[lastMark]!;
    const integer = unsigned.slice(0, lastMark);
    const fraction = unsigned.slice(lastMark + 1);
    const groupingMark = decimalMark === "." ? "," : ".";
    const groups = integer.split(groupingMark);
    const validGroups =
      groups[0]!.length >= 1 &&
      groups[0]!.length <= 3 &&
      groups.slice(1).every((group) => group.length === 3);
    const marksAreMixed = new Set(marks.map((match) => match[0])).size > 1;
    const sameMarkGroups = unsigned.split(decimalMark);
    const validRepeatedGrouping =
      sameMarkGroups.length > 2 &&
      sameMarkGroups[0]!.length >= 1 &&
      sameMarkGroups[0]!.length <= 3 &&
      sameMarkGroups.slice(1).every((group) => group.length === 3);

    if (validRepeatedGrouping && !marksAreMixed) {
      number = sameMarkGroups.join("");
    } else if (
      marksAreMixed &&
      validGroups &&
      /^\d+$/.test(fraction)
    ) {
      number = `${groups.join("")}.${fraction}`;
    } else if (
      marks.length === 1 &&
      !integer.includes(groupingMark) &&
      integer.length > 3 &&
      /^\d+$/.test(integer) &&
      fraction.length > 0 &&
      /^\d+$/.test(fraction)
    ) {
      number = `${integer}.${fraction}`;
    } else if (
      marks.length === 1 &&
      validGroups &&
      fraction.length > 0 &&
      fraction.length <= 2 &&
      /^\d+$/.test(fraction)
    ) {
      number = `${groups.join("")}.${fraction}`;
    } else {
      return null;
    }
  }
  if (!/^\d+(?:\.\d+)?$/.test(number)) return null;
  const value = Number(`${sign}${number}`);
  return Number.isFinite(value) ? value : null;
}

function parseMermaidXyChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.shift() !== "xychart-beta") return null;

  let title: string | undefined;
  let xAxisLabel: string | undefined;
  let labels: string[] | undefined;
  let yAxisLabel: string | undefined;
  let type: "bar" | "line" | undefined;
  let values: number[] | undefined;

  for (const line of lines) {
    const titleMatch = /^title\s+"([^"\\]*(?:\\.[^"\\]*)*)"$/.exec(line);
    const xAxisMatch = /^x-axis(?:\s+"([^"]*)")?\s+\[([^\]]*)\]$/.exec(line);
    const yAxisMatch = /^y-axis(?:\s+"([^"]*)")?(?:\s+-?\d+(?:\.\d+)?\s+-->\s+-?\d+(?:\.\d+)?)?$/.exec(line);
    const seriesMatch = /^(line|bar)\s+\[([^\]]*)\]$/.exec(line);

    if (titleMatch) {
      if (title !== undefined) return null;
      title = titleMatch[1]!.replace(/\\(["\\])/g, "$1");
    } else if (xAxisMatch) {
      if (labels !== undefined) return null;
      xAxisLabel = xAxisMatch[1];
      labels = xAxisMatch[2]!
        .match(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,\s]+/g)
        ?.map((label) => label.replace(/^(["'])(.*)\1$/, "$2").trim());
    } else if (yAxisMatch) {
      if (yAxisLabel !== undefined) return null;
      yAxisLabel = yAxisMatch[1];
    } else if (seriesMatch) {
      if (values !== undefined) return null;
      type = seriesMatch[1] as "bar" | "line";
      values = seriesMatch[2]!
        .split(",")
        .map((value) => parseChartNumber(value.trim()) ?? Number.NaN);
    } else {
      return null;
    }
  }

  if (!labels?.length || !values?.length || !type || labels.length !== values.length ||
      labels.length > 40 || values.some((value) => !Number.isFinite(value))) return null;
  const chart = chartSchema.safeParse({
    type,
    ...(title ? { title } : {}),
    labels,
    series: [{ name: yAxisLabel?.trim() || "Series", values }],
    ...(xAxisLabel?.trim() ? { xAxisLabel: xAxisLabel.trim() } : {}),
    ...(yAxisLabel?.trim() ? { yAxisLabel: yAxisLabel.trim() } : {}),
  });
  return chart.success ? chart.data : null;
}

function parseMermaidPieChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = /^pie(?:\s+title\s+(.+))?$/.exec(lines.shift() ?? "");
  if (!heading || !lines.length || lines.length > 40) return null;

  const rows = lines.map((line) => {
    const match = /^"((?:\\.|[^"\\])*)"\s*:\s*(.+)$/.exec(line);
    const value = match ? parseChartNumber(match[2]!.trim()) : null;
    return match && value !== null
      ? { label: match[1]!.replace(/\\(["\\])/g, "$1"), value }
      : null;
  });
  if (rows.some((row) => !row)) return null;

  const chart = chartSchema.safeParse({
    type: "pie",
    ...(heading[1] ? { title: heading[1].trim() } : {}),
    labels: rows.map((row) => row!.label),
    series: [{ name: " ", values: rows.map((row) => row!.value) }],
  });
  return chart.success ? chart.data : null;
}

function parseInlineLineChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2 || lines.length > 3) return null;

  const title = lines[0]!.replace(/^\*\*(.+)\*\*$/, "$1").trim();
  const points = lines.slice(1).join(" ").split(/\s+─{2,}\s+/u);
  if (points.length < 2 || points.length > 40) return null;
  const rows = points.map((point) => {
    const match = /^(?<label>.+?)\s+\((?<value>[+\-−﹣－]?\p{Nd}[\p{Nd}\s.,\u00a0\u202f٫٬]*\p{Nd}|[+\-−﹣－]?\p{Nd})\)$/u.exec(point);
    const value = match?.groups?.value ? parseChartNumber(match.groups.value) : null;
    return match?.groups?.label && value !== null
      ? { label: match.groups.label.trim(), value }
      : null;
  });
  if (rows.some((row) => !row)) return null;

  const chart = chartSchema.safeParse({
    type: "line",
    title,
    labels: rows.map((row) => row!.label),
    series: [{ name: " ", values: rows.map((row) => row!.value) }],
  });
  return chart.success ? chart.data : null;
}

export function inlineLineChartMarkdown(source: string): string | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/);
  const contentLines = lines
    .map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line);

  for (let index = 0; index < contentLines.length - 1; index++) {
    const heading = contentLines[index]!;
    const points = contentLines[index + 1]!;
    const chart = parseInlineLineChart(`${heading.line}\n${points.line}`);
    if (!chart) continue;
    const block = `\`\`\`chart\n${JSON.stringify(chart)}\n\`\`\``;
    return [
      lines.slice(0, heading.index).join("\n").trim(),
      block,
      lines.slice(points.index + 1).join("\n").trim(),
    ].filter(Boolean).join("\n\n");
  }
  return null;
}

function parseAsciiComparisonChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const heading = /^(.+?)\s+⟶\s+(.+?)\s+──\s+(.+?)$/.exec(lines.shift() ?? "");
  if (!heading || !lines.length || lines.length > 40) return null;

  const numeric = String.raw`[+\-−﹣－]?\p{Nd}[\p{Nd}\s.,\u00a0\u202f٫٬]*\p{Nd}|[+\-−﹣－]?\p{Nd}`;
  const rowPattern = new RegExp(
    `^(?<label>.+?)\\s{2,}(?<first>${numeric})\\s+──\\s+(?<second>${numeric})(?:\\s+\\([^\\r\\n]*\\))?$`,
    "u",
  );
  const rows = lines.map((line) => {
    const match = rowPattern.exec(line);
    const first = match?.groups?.first ? parseChartNumber(match.groups.first.trim()) : null;
    const second = match?.groups?.second ? parseChartNumber(match.groups.second.trim()) : null;
    return match?.groups?.label && first !== null && second !== null
      ? { label: match.groups.label.trim(), first, second }
      : null;
  });
  if (rows.some((row) => !row)) return null;

  const chart = chartSchema.safeParse({
    type: "bar",
    labels: rows.map((row) => row!.label),
    xAxisLabel: heading[1].trim(),
    series: [
      { name: heading[2].trim(), values: rows.map((row) => row!.first) },
      { name: heading[3].trim(), values: rows.map((row) => row!.second) },
    ],
  });
  return chart.success ? chart.data : null;
}

function parseAsciiBarChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2 || lines.length > 40) return null;
  const rows = lines.map((line) =>
    /^\s*(?<label>.+?)\s+[\u2580-\u259f]+\s+(?<value>[+\-−﹣－]?\p{Nd}[\p{Nd}\s.,\u00a0\u202f٫٬]*\p{Nd}|[+\-−﹣－]?\p{Nd})\s*(?<unit>\S.*?)?\s*$/u.exec(
      line,
    ),
  );
  if (rows.some((row) => !row?.groups?.label || !row.groups.value)) return null;
  const units = rows.map((row) => row!.groups!.unit?.trim() ?? "");
  if (new Set(units).size > 1) return null;
  const values = rows.map((row) => parseChartNumber(row!.groups!.value!));
  if (values.some((value) => value === null)) return null;
  const chart = chartSchema.safeParse({
    type: "bar",
    labels: rows.map((row) => row!.groups!.label!.trim()),
    series: [{ name: " ", values }],
    ...(units[0] ? { unit: units[0] } : {}),
  });
  return chart.success ? chart.data : null;
}

function parseLabelValue(source: string) {
  const match = /^\s*(?<label>.+?)\s{2,}(?<value>[+\-−﹣－]?\p{Nd}[\p{Nd}\s.,\u00a0\u202f٫٬]*\p{Nd}|[+\-−﹣－]?\p{Nd})\s*(?<unit>\S.*?)?\s*$/u.exec(
    source,
  );
  if (!match?.groups?.label || !match.groups.value) return null;
  const value = parseChartNumber(match.groups.value.trim());
  return value === null
    ? null
    : {
        label: match.groups.label.trim(),
        value,
        unit: match.groups.unit?.trim() ?? "",
      };
}

function parseAsciiDotChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3 || lines.length > 21) return null;
  const headings = /^(.+?)\s{2,}(.+?)$/.exec(lines[0]!);
  if (!headings?.[1]?.trim() || !headings[2]?.trim()) return null;
  const left: NonNullable<ReturnType<typeof parseLabelValue>>[] = [];
  const right: NonNullable<ReturnType<typeof parseLabelValue>>[] = [];
  for (const line of lines.slice(1)) {
    const dots = [...line.matchAll(/[●•]/gu)];
    if (dots.length !== 2) return null;
    const first = parseLabelValue(line.slice(0, dots[0]!.index));
    const second = parseLabelValue(
      line.slice(dots[0]!.index! + dots[0]![0].length, dots[1]!.index),
    );
    if (!first || !second) return null;
    left.push(first);
    right.push(second);
  }
  const units = new Set([...left, ...right].map(({ unit }) => unit));
  if (units.size > 1) return null;
  const labels = [...left, ...right].map(({ label }) => label);
  const chart = chartSchema.safeParse({
    type: "dot",
    labels,
    series: [
      {
        name: headings[1].trim(),
        values: [...left.map(({ value }) => value), ...right.map(() => null)],
      },
      {
        name: headings[2].trim(),
        values: [...left.map(() => null), ...right.map(({ value }) => value)],
      },
    ],
    ...(units.values().next().value ? { unit: units.values().next().value } : {}),
  });
  return chart.success ? chart.data : null;
}

function parseAsciiSingleDotChart(source: string): MarkdownChartData | null {
  if (source.length > 20_000) return null;
  const lines = source.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 3 || lines.length > 41) return null;
  const heading = /^(.+?)\s{2,}(.+?)$/.exec(lines[0]!);
  if (!heading?.[1]?.trim() || !heading[2]?.trim()) return null;
  const rows = lines.slice(1).map((line) => {
    const dots = [...line.matchAll(/[●•]/gu)];
    if (dots.length !== 1) return null;
    return parseLabelValue(
      `${line.slice(0, dots[0]!.index)}  ${line.slice(dots[0]!.index! + dots[0]![0].length)}`,
    );
  });
  if (rows.some((row) => !row)) return null;
  const units = new Set(rows.map((row) => row!.unit));
  if (units.size > 1) return null;
  const chart = chartSchema.safeParse({
    type: "dot",
    labels: rows.map((row) => row!.label),
    series: [{ name: heading[2].trim(), values: rows.map((row) => row!.value) }],
    ...(units.values().next().value ? { unit: units.values().next().value } : {}),
  });
  return chart.success ? chart.data : null;
}

const colors = [
  "var(--agent-chart-1)",
  "var(--agent-chart-2)",
  "var(--agent-chart-3)",
  "var(--agent-chart-4)",
  "var(--agent-chart-5)",
  "var(--agent-chart-6)",
];

function numberFormatter(locale?: string) {
  const browserLocale =
    typeof navigator === "undefined" ? "en" : navigator.language;
  return new Intl.NumberFormat(locale ?? browserLocale, {
    maximumSignificantDigits: 15,
  });
}

function valueLabel(
  value: number,
  label: string,
  series: string,
  unit: string | undefined,
  format: Intl.NumberFormat,
) {
  return `${label}${series.trim() ? ` — ${series}` : ""}: ${format.format(value)}${unit ? ` ${unit}` : ""}`;
}

function PolarPoint({
  angle,
  radius,
  center,
}: {
  angle: number;
  radius: number;
  center: number;
}) {
  return {
    x: center + radius * Math.cos(angle),
    y: center + radius * Math.sin(angle),
  };
}

function PieChart({ chart }: { chart: MarkdownChartData }) {
  const format = numberFormatter(chart.locale);
  const series = chart.series[0]!;
  const slices = chart.labels.flatMap((label, index) => {
    const value = series.values[index];
    return value !== null && value !== undefined && value > 0
      ? [{ label, value, index }]
      : [];
  });
  const largest = Math.max(...slices.map((slice) => slice.value));
  const total = slices.reduce((sum, slice) => sum + slice.value / largest, 0);
  let angle = -Math.PI / 2;

  return (
    <div className="agent-markdown-chart" dir="auto">
      {chart.title && <h3>{chart.title}</h3>}
      {series.name.trim() && <p className="agent-chart-series-name">{series.name}</p>}
      <div className="agent-chart-pie-layout">
        <svg
          aria-label={chart.title ?? "pie"}
          className="agent-chart-pie"
          role="img"
          viewBox="0 0 320 320"
        >
          {slices.length === 1 ? (
            <circle
              cx="160"
              cy="160"
              r="132"
              fill={colors[slices[0]!.index % colors.length]}
              tabIndex={0}
            >
              <title>
                {valueLabel(
                  slices[0]!.value,
                  slices[0]!.label,
                  series.name,
                  chart.unit,
                  format,
                )}
              </title>
            </circle>
          ) : (
            slices.map((slice) => {
              const start = angle;
              angle += (slice.value / largest / total) * Math.PI * 2;
              const end = angle;
              const from = PolarPoint({ angle: start, radius: 132, center: 160 });
              const to = PolarPoint({ angle: end, radius: 132, center: 160 });
              const largeArc = end - start > Math.PI ? 1 : 0;
              const path = [
                "M 160 160",
                `L ${from.x} ${from.y}`,
                `A 132 132 0 ${largeArc} 1 ${to.x} ${to.y}`,
                "Z",
              ].join(" ");
              return (
                <path
                  d={path}
                  fill={colors[slice.index % colors.length]}
                  key={slice.index}
                  tabIndex={0}
                >
                  <title>
                    {valueLabel(
                      slice.value,
                      slice.label,
                      series.name,
                      chart.unit,
                      format,
                    )}
                  </title>
                </path>
              );
            })
          )}
        </svg>
        <ul className="agent-chart-legend">
          {chart.labels.map((label, index) => {
            const value = series.values[index];
            return (
              <li key={`${label}-${index}`}>
                <i style={{ backgroundColor: colors[index % colors.length] }} />
                <span>{label}</span>
                <b>
                  {value === null || value === undefined
                    ? "—"
                    : `${format.format(value)}${chart.unit ? ` ${chart.unit}` : ""}`}
                </b>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}

function HorizontalDotChart({ chart }: { chart: MarkdownChartData }) {
  const format = numberFormatter(chart.locale);
  const values = chart.series.flatMap((series) =>
    series.values.filter((value): value is number => value !== null),
  );
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values);
  const padding = (dataMax - dataMin || Math.abs(dataMax) * 0.02 || 1) * 0.1;
  const min = dataMin - padding;
  const max = dataMax + padding;
  const range = max - min;
  const longestLabel = Math.min(
    40,
    Math.max(...chart.labels.map((label) => Array.from(label).length)),
  );
  const left = Math.min(300, Math.max(150, longestLabel * 7));
  const width = Math.max(620, left + 500);
  const top = 20;
  const rowHeight = 32;
  const bottom = chart.xAxisLabel || chart.yAxisLabel || chart.unit ? 52 : 36;
  const height = top + chart.labels.length * rowHeight + bottom;
  const right = 20;
  const plotWidth = width - left - right;
  const x = (value: number) => left + ((value - min) / range) * plotWidth;

  return (
    <div className="agent-markdown-chart" dir="auto">
      {chart.title && <h3>{chart.title}</h3>}
      <div className="agent-chart-scroll agent-chart-scroll-vertical">
        <svg
          aria-label={chart.title ?? chart.type}
          height={height}
          role="img"
          viewBox={`0 0 ${width} ${height}`}
          width={width}
        >
          {[0, 1, 2, 3, 4].map((step) => {
            const tick = min + (range * step) / 4;
            const tickX = x(tick);
            return (
              <g key={step}>
                <line
                  className="agent-chart-gridline"
                  x1={tickX}
                  x2={tickX}
                  y1={top}
                  y2={height - bottom}
                />
                <text
                  className="agent-chart-tick"
                  textAnchor="middle"
                  x={tickX}
                  y={height - bottom + 18}
                >
                  {format.format(tick)}
                </text>
              </g>
            );
          })}
          {chart.labels.map((label, index) => {
            const centerY = top + index * rowHeight + rowHeight / 2;
            const characters = Array.from(label);
            const shownLabel = characters.length > 40
              ? `${characters.slice(0, 39).join("")}…`
              : label;
            return (
              <g key={`${label}-${index}`}>
                <text
                  className="agent-chart-label"
                  textAnchor="end"
                  x={left - 12}
                  y={centerY + 4}
                >
                  <title>{label}</title>
                  {shownLabel}
                </text>
                {chart.series.map((series, seriesIndex) => {
                  const value = series.values[index];
                  if (value === null || value === undefined) return null;
                  return (
                    <circle
                      aria-label={valueLabel(value, label, series.name, chart.unit, format)}
                      className="agent-chart-dot"
                      cx={x(value)}
                      cy={centerY}
                      fill={colors[seriesIndex % colors.length]}
                      key={`${series.name}-${seriesIndex}`}
                      r={6}
                      role="graphics-symbol"
                      tabIndex={0}
                    >
                      <title>{valueLabel(value, label, series.name, chart.unit, format)}</title>
                    </circle>
                  );
                })}
              </g>
            );
          })}
          {(chart.xAxisLabel || chart.yAxisLabel || chart.unit) && (
            <text
              className="agent-chart-axis-label"
              textAnchor="middle"
              x={left + plotWidth / 2}
              y={height - 6}
            >
              {chart.xAxisLabel ?? chart.yAxisLabel ?? chart.unit}
            </text>
          )}
        </svg>
      </div>
      <ul className="agent-chart-series-legend">
        {chart.series.map((series, index) => (
          <li key={`${series.name}-${index}`}>
            <i style={{ backgroundColor: colors[index % colors.length] }} />
            {series.name}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CartesianChart({ chart }: { chart: MarkdownChartData }) {
  const format = numberFormatter(chart.locale);
  const values = chart.series.flatMap((series) =>
    series.values.filter((value): value is number => value !== null),
  );
  const dataMin = Math.min(...values);
  const dataMax = Math.max(...values);
  const dataRange = dataMax - dataMin;
  const zoomedScale =
    (chart.type === "bar" || chart.type === "line") &&
    dataMin > 0 && dataRange > 0 && dataRange / dataMax < 0.2;
  const rawTickStep = dataRange / 4;
  const tickMagnitude = 10 ** Math.floor(Math.log10(rawTickStep || 1));
  const tickStep =
    [1, 2, 5, 10].find((step) => step * tickMagnitude >= rawTickStep)!
    * tickMagnitude;
  const min = zoomedScale
    ? Math.max(0, Math.floor(dataMin / tickStep) * tickStep)
    : Math.min(0, dataMin);
  const max = zoomedScale
    ? Math.ceil(dataMax / tickStep) * tickStep
    : Math.max(0, dataMax);
  const range = max - min || 1;
  const longestLabel = Math.min(
    32,
    Math.max(...chart.labels.map((label) => Array.from(label).length)),
  );
  const categorySpacing = Math.max(52, longestLabel / 2);
  const width = Math.max(560, chart.labels.length * categorySpacing + 88);
  const height = 340;
  const yAxisText = chart.yAxisLabel ?? chart.unit;
  const left = yAxisText ? 82 : 64;
  const right = 18;
  const top = 24;
  const horizontalNumericLabels =
    chart.type === "line" && chart.labels.every((label) => /^[-+]?\d+(?:[.,]\d+)?$/.test(label));
  const bottom = horizontalNumericLabels
    ? 64
    : Math.min(220, Math.max(100, longestLabel * 4.6 + 50 + (chart.xAxisLabel ? 20 : 0)));
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const categoryWidth = plotWidth / chart.labels.length;
  const y = (value: number) => top + ((max - value) / range) * plotHeight;
  const zero = zoomedScale ? y(min) : y(0);
  const chartRows = chart.labels.map((label, index) => ({ label, index }));

  return (
    <div className="agent-markdown-chart" dir="auto">
      {chart.title && <h3>{chart.title}</h3>}
      <div className="agent-chart-scroll">
        <svg
          aria-label={chart.title ?? chart.type}
          height={height}
          role="img"
          viewBox={`0 0 ${width} ${height}`}
          width={width}
        >
          {[0, 1, 2, 3, 4].map((step) => {
            const tick = max - (range * step) / 4;
            const tickY = y(tick);
            return (
              <g key={step}>
                <line
                  className="agent-chart-gridline"
                  x1={left}
                  x2={width - right}
                  y1={tickY}
                  y2={tickY}
                />
                <text
                  className="agent-chart-tick"
                  textAnchor="end"
                  x={left - 12}
                  y={tickY + 4}
                >
                  {format.format(tick)}
                </text>
              </g>
            );
          })}
          <line
            className="agent-chart-axis"
            x1={left}
            x2={width - right}
            y1={zero}
            y2={zero}
          />
          {chart.type === "bar"
            ? chartRows.flatMap(({ label, index }) => {
                const groupWidth = categoryWidth * 0.74;
                const barWidth = Math.min(
                  32,
                  groupWidth / chart.series.length,
                );
                const start =
                  left + index * categoryWidth + (categoryWidth - groupWidth) / 2;
                return chart.series.flatMap((series, seriesIndex) => {
                  const value = series.values[index];
                  if (value === null || value === undefined) return [];
                  const topY = y(value);
                  return (
                    <rect
                      aria-label={valueLabel(value, label, series.name, chart.unit, format)}
                      className="agent-chart-mark"
                      fill={colors[seriesIndex % colors.length]}
                      height={Math.max(1, Math.abs(zero - topY))}
                      key={`${series.name}-${index}`}
                      role="graphics-symbol"
                      tabIndex={0}
                      width={barWidth}
                      x={start + seriesIndex * barWidth}
                      y={Math.min(topY, zero)}
                    >
                      <title>{valueLabel(value, label, series.name, chart.unit, format)}</title>
                    </rect>
                  );
                });
              })
            : chart.series.flatMap((series, seriesIndex) => {
                const points: Array<{ x: number; y: number; index: number; value: number }> = [];
                const segments: typeof points[] = [];
                series.values.forEach((value, index) => {
                  if (value === null) {
                    if (points.length) segments.push(points.splice(0));
                    return;
                  }
                  points.push({
                    x: left + index * categoryWidth + categoryWidth / 2,
                    y: y(value),
                    index,
                    value,
                  });
                });
                if (points.length) segments.push(points);
                return segments.flatMap((segment, segmentIndex) => {
                  const line = segment
                    .map((point, index) => `${index ? "L" : "M"} ${point.x} ${point.y}`)
                    .join(" ");
                  const area = `${line} L ${segment.at(-1)!.x} ${zero} L ${segment[0]!.x} ${zero} Z`;
                  return [
                    ...(chart.type === "area"
                      ? [
                          <path
                            className="agent-chart-area"
                            d={area}
                            fill={colors[seriesIndex % colors.length]}
                            key={`area-${seriesIndex}-${segmentIndex}`}
                          />,
                        ]
                      : []),
                    ...(chart.type === "area" || chart.type === "line"
                      ? [
                          <path
                            className="agent-chart-line"
                            d={line}
                            key={`line-${seriesIndex}-${segmentIndex}`}
                            stroke={colors[seriesIndex % colors.length]}
                          />,
                        ]
                      : []),
                    ...segment.map((point) => (
                      <circle
                        aria-label={valueLabel(point.value, chart.labels[point.index]!, series.name, chart.unit, format)}
                        className="agent-chart-dot"
                        cx={point.x}
                        cy={point.y}
                        fill={colors[seriesIndex % colors.length]}
                        key={`point-${seriesIndex}-${point.index}`}
                        r={4}
                        role="graphics-symbol"
                        tabIndex={0}
                      >
                        <title>
                          {valueLabel(point.value, chart.labels[point.index]!, series.name, chart.unit, format)}
                        </title>
                      </circle>
                    )),
                  ];
                });
              })}
          {chart.labels.map((label, index) => {
            const labelX = left + index * categoryWidth + categoryWidth / 2 + 8;
            const labelY = height - bottom + 16;
            const characters = Array.from(label);
            const shownLabel = characters.length > 32
              ? `${characters.slice(0, 31).join("")}…`
              : label;
            return (
              <text
                className="agent-chart-label"
                key={`${label}-${index}`}
                textAnchor={horizontalNumericLabels ? "middle" : "end"}
                {...(!horizontalNumericLabels ? { transform: `rotate(-45 ${labelX} ${labelY})` } : {})}
                x={labelX}
                y={labelY}
              >
                <title>{label}</title>
                {shownLabel}
              </text>
            );
          })}
          {chart.xAxisLabel && (
            <text
              className="agent-chart-axis-label"
              textAnchor="middle"
              x={left + plotWidth / 2}
              y={height - 8}
            >
              {chart.xAxisLabel}
            </text>
          )}
          {yAxisText && (
            <text
              className="agent-chart-axis-label"
              textAnchor="middle"
              transform={`translate(16 ${top + plotHeight / 2}) rotate(-90)`}
            >
              {yAxisText}
            </text>
          )}
        </svg>
      </div>
      {chart.series.some((series) => series.name.trim()) && (
        <ul className="agent-chart-series-legend">
          {chart.series.map((series, index) => (
            <li key={`${series.name}-${index}`}>
              <i style={{ backgroundColor: colors[index % colors.length] }} />
              {series.name}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function MarkdownChart({ chart }: { chart: MarkdownChartData }) {
  if (chart.type === "pie") return <PieChart chart={chart} />;
  if (chart.type === "dot") return <HorizontalDotChart chart={chart} />;
  return <CartesianChart chart={chart} />;
}

function childText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(childText).join("");
  return isValidElement<{ children?: ReactNode }>(node)
    ? childText(node.props.children)
    : "";
}

function findCodeFences(node: ReactNode): Array<{ language: string; source: string }> {
  if (Array.isArray(node)) {
    return node.flatMap(findCodeFences);
  }
  if (!isValidElement<{ className?: string; children?: ReactNode }>(node)) {
    return [];
  }
  const language = node.props.className
    ?.split(/\s+/)
    .find((name) => name.startsWith("language-"))
    ?.slice("language-".length);
  return [
    ...(language ? [{ language, source: childText(node.props.children) }] : []),
    ...findCodeFences(node.props.children),
  ];
}

export function MarkdownChartPre({
  children,
  ...props
}: ComponentProps<"pre"> & { node?: unknown }) {
  const codeFences = findCodeFences(children);
  for (const code of codeFences) {
    const source = code.source.trim();
    const chart = code.language === "chart"
      ? parseMarkdownChart(source)
      : code.language === "mermaid"
        ? parseMermaidPieChart(source) ?? parseMermaidXyChart(source)
      : ["text", "txt", "plaintext"].includes(code.language)
        ? parseAsciiComparisonChart(source) ??
          parseAsciiDotChart(source) ??
          parseAsciiSingleDotChart(source) ??
          parseAsciiBarChart(source)
        : null;
    if (chart) return <MarkdownChart chart={chart} />;
  }
  const chart = codeFences.length
    ? null
    : parseAsciiComparisonChart(childText(children).trim()) ??
      parseAsciiDotChart(childText(children).trim()) ??
      parseAsciiSingleDotChart(childText(children).trim()) ??
      parseAsciiBarChart(childText(children).trim());
  return chart ? (
    <MarkdownChart chart={chart} />
  ) : (
    <pre {...props}>{children}</pre>
  );
}
