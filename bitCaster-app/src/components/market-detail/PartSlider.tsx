const STOPS = [25, 50, 75];

/** A part of a whole, from 0 to 100 percent. The marks show each quarter. */
export function PartSlider({
  part,
  steps = 100,
  tone,
  label,
  testId,
  disabled = false,
  onChange,
}: {
  part: number;
  /** The number of places of the handle after the start. A part of few things has few places. */
  steps?: number;
  /** The colour of the chosen part. */
  tone: string;
  label: string;
  testId: string;
  disabled?: boolean;
  onChange: (part: number) => void;
}) {
  return (
    <div className="relative">
      <input
        type="range"
        min={0}
        max={steps}
        step={1}
        value={Math.round((part * steps) / 100)}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={`${Math.round(part)}%`}
        data-testid={testId}
        onChange={(event) => onChange((Number(event.target.value) / steps) * 100)}
        className="trade-slider"
        style={{
          background: `linear-gradient(to right, ${tone} calc(1.125rem + (100% - 2.25rem) * ${part / 100}), transparent 0)`,
        }}
      />
      {STOPS.map((stop) => (
        <span
          key={stop}
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-slate-400/70"
          style={{ left: `calc(1.125rem + (100% - 2.25rem) * ${stop / 100})` }}
        />
      ))}
    </div>
  );
}
