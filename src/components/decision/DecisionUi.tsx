/**
 * Small presentational pieces shared by the decision tools
 * (AffordabilitySimulatorModal, EmergencyStressTestModal).
 */

import type { LucideIcon } from "lucide-react";
import type { Verdict } from "@/lib/affordabilityEngine";
import { cn } from "@/lib/utils";
import { VERDICT_TONE } from "./tones";

export function VerdictBanner({
  verdict,
  headline,
  summary,
  children,
}: {
  verdict: Verdict;
  headline: string;
  summary?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const tone = VERDICT_TONE[verdict];
  const Icon = tone.icon;
  return (
    <div className={cn("rounded-2xl border px-4 py-3.5 flex items-start gap-3", tone.panel)}>
      <Icon className={cn("size-5 shrink-0 mt-0.5", tone.text)} />
      <div className="min-w-0 flex-1">
        <p className={cn("font-display text-lg font-semibold tracking-tight", tone.text)}>
          {headline}
        </p>
        {summary && <p className="text-sm text-foreground/85 mt-0.5">{summary}</p>}
        {children}
      </div>
    </div>
  );
}

export function MetricCard({
  icon: Icon,
  label,
  value,
  hint,
  verdict,
}: {
  icon: LucideIcon;
  label: string;
  value: React.ReactNode;
  hint?: React.ReactNode;
  verdict?: Verdict;
}) {
  return (
    <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-3.5 min-w-0">
      <div className="flex items-start justify-between gap-2">
        {/* Wraps rather than truncates — the 3-up grid is narrow on the simulator's right column. */}
        <p className="text-[10px] uppercase tracking-wider text-muted-foreground leading-snug">
          {label}
        </p>
        <Icon
          className={cn("size-3.5 shrink-0", verdict ? VERDICT_TONE[verdict].text : "text-primary")}
        />
      </div>
      <p
        className={cn(
          "font-display text-base font-semibold tnum mt-1.5 leading-tight",
          verdict && VERDICT_TONE[verdict].text,
        )}
      >
        {value}
      </p>
      {hint && <p className="text-[10px] text-muted-foreground mt-1 leading-snug">{hint}</p>}
    </div>
  );
}

export function ChipRow({
  label,
  className,
  children,
}: {
  label?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {label && (
        <span className="text-[10px] uppercase tracking-wider text-muted-foreground mr-1">
          {label}
        </span>
      )}
      {children}
    </div>
  );
}

export function Chip({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "text-xs px-2.5 py-1 rounded-full border transition-colors tnum",
        active
          ? "border-primary/50 bg-primary/15 text-foreground"
          : "border-glass-border text-muted-foreground hover:text-foreground hover:border-primary/40",
      )}
    >
      {children}
    </button>
  );
}

export function Segmented<T extends string>({
  ariaLabel,
  value,
  onChange,
  options,
}: {
  ariaLabel: string;
  value: T;
  onChange: (v: T) => void;
  options: { value: T; label: string; hint?: string }[];
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="grid gap-1 rounded-xl border border-glass-border p-1"
      style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cn(
              "rounded-lg px-2 py-1.5 text-sm transition-colors text-center",
              active
                ? "bg-white/[0.09] text-foreground font-medium"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {o.label}
            {o.hint && (
              <span className="block text-[10px] text-muted-foreground font-normal tnum">
                {o.hint}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
