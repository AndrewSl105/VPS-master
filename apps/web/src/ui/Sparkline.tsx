export function Sparkline({
  values,
  width = 120,
  height = 24,
  stroke = "var(--line)",
  min,
  max,
  className,
  fluid,
}: {
  values: number[];
  width?: number;
  height?: number;
  stroke?: string;
  min?: number;
  max?: number;
  className?: string;
  /** Stretch to container width. */
  fluid?: boolean;
}) {
  if (values.length < 2) return null;
  const lo = min ?? Math.min(...values);
  const hi = max ?? Math.max(...values);
  const span = hi - lo || 1;
  const pad = 1.5;
  const points = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * width;
      const y = pad + (1 - (v - lo) / span) * (height - pad * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      width={fluid ? "100%" : width}
      height={height}
      className={className}
      aria-hidden="true"
    >
      <polyline fill="none" stroke={stroke} strokeWidth={1.5} vectorEffect="non-scaling-stroke" points={points} />
    </svg>
  );
}
