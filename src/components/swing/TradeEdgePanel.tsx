/**
 * Swing Desk → "Edge Analytics" view: expectancy, profit factor, drawdown,
 * charges drag, holding behaviour and exit-reason / style / side
 * attribution, all from computeEdgeMetrics (src/lib/tradeEdgeEngine.ts).
 *
 * Default export because swing.tsx lazy-loads it: the equity curve uses
 * Recharts, which nothing else on /swing needs.
 */

import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  Area,
  CartesianGrid,
  ComposedChart,
  Line,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import {
  ArrowRight,
  Gauge,
  Hourglass,
  Percent,
  Scale,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type { Verdict } from "@/lib/affordabilityEngine";
import { financialYearOf, financialYearsFrom } from "@/lib/financialYear";
import {
  computeEdgeMetrics,
  type BucketStats,
  type EdgeMetrics,
  type StyleFilter,
} from "@/lib/tradeEdgeEngine";
import { useStore, type Trade } from "@/lib/store";
import { inr, inrCompact, todayLocalISO } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import { Chip, ChipRow, MetricCard } from "@/components/decision/DecisionUi";

const CURVE = "oklch(0.72 0.18 155)";
const DRAWDOWN = "oklch(0.7 0.22 20)";

const DAY_FMT = new Intl.DateTimeFormat("en-IN", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});
const dayLabel = (day: string) => DAY_FMT.format(new Date(`${day}T00:00:00Z`));

const signed = (n: number) => `${n >= 0 ? "+" : "−"}${inr(Math.abs(n))}`;
const pnlTone = (n: number) =>
  n > 0 ? "text-success" : n < 0 ? "text-destructive" : "text-muted-foreground";

const STYLE_FILTERS: { value: StyleFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "delivery", label: "Delivery" },
  { value: "intraday", label: "Intraday" },
  { value: "fno", label: "F&O" },
];

export default function TradeEdgePanel({ trades }: { trades: Trade[] }) {
  const { isStealthMode } = useStore();
  const [style, setStyle] = useState<StyleFilter>("all");
  const [fy, setFy] = useState<string>("all");

  const hasFno = trades.some((t) => t.assetClass === "fno");
  const fys = useMemo(
    () =>
      financialYearsFrom(
        trades.filter((t) => t.status === "closed" && t.exitDate).map((t) => t.exitDate!),
        financialYearOf(todayLocalISO()),
      ),
    [trades],
  );
  const m = useMemo(
    () => computeEdgeMetrics(trades, { style, fy: fy === "all" ? undefined : fy }),
    [trades, style, fy],
  );

  return (
    <section className="space-y-4">
      <div className="glass rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
        <ChipRow label="Style">
          {STYLE_FILTERS.filter((f) => f.value !== "fno" || hasFno).map((f) => (
            <Chip key={f.value} active={style === f.value} onClick={() => setStyle(f.value)}>
              {f.label}
            </Chip>
          ))}
        </ChipRow>
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-[10px] uppercase tracking-wider text-muted-foreground">
            Financial year
            <select
              value={fy}
              onChange={(e) => setFy(e.target.value)}
              className="h-8 rounded-lg border border-glass-border bg-input/40 px-2 text-xs text-foreground normal-case tracking-normal"
            >
              <option value="all">All time</option>
              {fys.map((y) => (
                <option key={y} value={y}>
                  FY {y}
                </option>
              ))}
            </select>
          </label>
          <Link
            to="/analytics"
            search={{ tab: "tax" }}
            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
          >
            View FY Tax <ArrowRight className="size-3.5" />
          </Link>
        </div>
      </div>

      {m.excludedNoExit > 0 && (
        <p className="text-[11px] text-muted-foreground px-1">
          {m.excludedNoExit} closed trade{m.excludedNoExit !== 1 ? "s" : ""} without a recorded exit
          price {m.excludedNoExit !== 1 ? "aren't" : "isn't"} counted.
        </p>
      )}

      {m.totalClosed === 0 ? (
        <div className="glass rounded-2xl p-10 text-center text-sm text-muted-foreground">
          No closed trades with a recorded exit in this view yet — import a tradebook or close
          positions with an exit price to see your edge.
        </div>
      ) : (
        <>
          <KpiGrid m={m} />
          <EquityCurve m={m} isStealthMode={isStealthMode} />
          <div className="grid gap-4 lg:grid-cols-2">
            <AttributionTable
              title="Exit behaviour"
              hint="Which exits make money and which leak it"
              rows={m.byExitReason.map((b) => ({ key: b.bucket, label: b.label, stats: b.stats }))}
            />
            <AttributionTable
              title="Trade style & side"
              hint="Intraday ≠ swing ≠ positional ≠ F&O"
              rows={[
                ...m.byStyle.map((b) => ({ key: b.style, label: b.label, stats: b.stats })),
                ...m.bySide.map((b) => ({
                  key: b.side,
                  label: b.side === "LONG" ? "Long" : "Short",
                  stats: b.stats,
                })),
              ]}
            />
          </div>
        </>
      )}
    </section>
  );
}

// ─── KPIs ────────────────────────────────────────────────────────────────────
function KpiGrid({ m }: { m: EdgeMetrics }) {
  const pfVerdict: Verdict | undefined =
    m.profitFactor === null
      ? m.winCount > 0
        ? "green"
        : undefined
      : m.profitFactor >= 1.5
        ? "green"
        : m.profitFactor >= 1
          ? "amber"
          : "red";
  const expVerdict: Verdict | undefined =
    m.expectancyPerTrade === null
      ? undefined
      : m.expectancyPerTrade > 0
        ? "green"
        : m.expectancyPerTrade < 0
          ? "red"
          : "amber";
  const holdWin = m.avgHoldingDaysWinners;
  const holdLoss = m.avgHoldingDaysLosers;
  // Holding losers longer than winners is the classic "cut winners, ride losers" leak.
  const holdVerdict: Verdict | undefined =
    holdWin !== null && holdLoss !== null ? (holdLoss > holdWin ? "amber" : "green") : undefined;
  const fmtDays = (d: number | null) => (d === null ? "—" : `${d.toFixed(1)}d`);

  return (
    <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-2.5">
      <MetricCard
        icon={TrendingUp}
        label="Expectancy / trade"
        verdict={expVerdict}
        value={
          <Sensitive>
            {m.expectancyPerTrade === null ? "—" : signed(m.expectancyPerTrade)}
          </Sensitive>
        }
        hint={`Average result over ${m.totalClosed} closed trade${m.totalClosed !== 1 ? "s" : ""}`}
      />
      <MetricCard
        icon={Scale}
        label="Profit factor"
        verdict={pfVerdict}
        value={
          m.profitFactor === null ? (m.winCount > 0 ? "No losses" : "—") : m.profitFactor.toFixed(2)
        }
        hint="Gross wins ÷ gross losses"
      />
      <MetricCard
        icon={Gauge}
        label="Win rate & payoff"
        value={`${m.winRatePct?.toFixed(0) ?? "—"}% · ${m.payoffRatio === null ? "—" : `${m.payoffRatio.toFixed(2)}×`}`}
        hint={
          <>
            {m.winCount}W · {m.lossCount}L{m.breakevenCount ? ` · ${m.breakevenCount} flat` : ""} ·
            avg win <Sensitive>{inr(m.avgWin)}</Sensitive> vs loss{" "}
            <Sensitive>{inr(m.avgLoss)}</Sensitive>
          </>
        }
      />
      <MetricCard
        icon={TrendingDown}
        label="Max drawdown"
        verdict={m.maxDrawdownRs > 0 ? "red" : "green"}
        value={<Sensitive>{m.maxDrawdownRs > 0 ? `−${inr(m.maxDrawdownRs)}` : inr(0)}</Sensitive>}
        hint={
          m.maxDrawdownPct === null
            ? "Equity never rose above ₹0"
            : `${m.maxDrawdownPct.toFixed(1)}% off peak · streaks ${m.longestWinStreak}W / ${m.longestLossStreak}L`
        }
      />
      <MetricCard
        icon={Percent}
        label="Charges drag"
        verdict={
          m.chargesDragPct === null
            ? undefined
            : m.chargesDragPct > 25
              ? "red"
              : m.chargesDragPct > 10
                ? "amber"
                : "green"
        }
        value={m.chargesDragPct === null ? "—" : `${m.chargesDragPct.toFixed(1)}%`}
        hint={
          <>
            <Sensitive>{inr(m.totalCharges)}</Sensitive> of{" "}
            <Sensitive>{inr(Math.max(0, m.totalGrossPnl + m.totalCharges))}</Sensitive> gross profit
          </>
        }
      />
      <MetricCard
        icon={Hourglass}
        label="Avg hold: win vs loss"
        verdict={holdVerdict}
        value={`${fmtDays(holdWin)} vs ${fmtDays(holdLoss)}`}
        hint={holdVerdict === "amber" ? "Losers held longer than winners" : "Holding behaviour"}
      />
    </div>
  );
}

// ─── Equity curve ────────────────────────────────────────────────────────────
function EquityCurve({ m, isStealthMode }: { m: EdgeMetrics; isStealthMode: boolean }) {
  const data = [
    { index: -1, label: "Start", cumulativeNet: 0, drawdown: 0 },
    ...m.series.map((p) => ({ ...p, label: dayLabel(p.exitDay) })),
  ];
  const tick = (v: number) => (isStealthMode ? "₹•••" : inrCompact(v));
  return (
    <div className="glass rounded-2xl p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <h3 className="font-display font-semibold tracking-tight">Equity curve & drawdown</h3>
        <p className="text-xs text-muted-foreground">
          Net realized{" "}
          <Sensitive>
            <span className={cn("tnum font-medium", pnlTone(m.totalNetPnl))}>
              {signed(m.totalNetPnl)}
            </span>
          </Sensitive>{" "}
          over {m.totalClosed} trade{m.totalClosed !== 1 ? "s" : ""}
        </p>
      </div>
      <div
        className="h-[260px] -ml-2"
        role="img"
        aria-label="Cumulative realized P&L and drawdown, trade by trade"
      >
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="oklch(0.5 0 0 / 0.12)" vertical={false} />
            <XAxis
              dataKey="label"
              tick={{
                fontSize: 10,
                fill: "oklch(1 0 0 / 0.65)",
                fontFamily: "var(--font-mono-nums)",
              }}
              axisLine={{ stroke: "oklch(1 0 0 / 0.1)" }}
              tickLine={false}
              interval="preserveStartEnd"
              minTickGap={24}
            />
            <YAxis
              tickFormatter={tick}
              tick={{
                fontSize: 10,
                fill: "oklch(1 0 0 / 0.65)",
                fontFamily: "var(--font-mono-nums)",
              }}
              axisLine={false}
              tickLine={false}
              width={56}
            />
            <Tooltip content={<CurveTooltip isStealthMode={isStealthMode} />} />
            <ReferenceLine y={0} stroke="oklch(1 0 0 / 0.25)" />
            <Area
              type="stepAfter"
              dataKey="drawdown"
              stroke={DRAWDOWN}
              fill={DRAWDOWN}
              fillOpacity={0.25}
              isAnimationActive={false}
            />
            <Line
              type="monotone"
              dataKey="cumulativeNet"
              stroke={CURVE}
              strokeWidth={2.5}
              dot={false}
              isAnimationActive={false}
            />
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      <div className="flex gap-4 text-[10px] text-muted-foreground mt-1">
        <span className="flex items-center gap-1.5">
          <span className="h-0.5 w-3 rounded" style={{ background: CURVE }} /> Cumulative net P&L
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2 rounded-sm" style={{ background: DRAWDOWN }} /> Drawdown from peak
        </span>
      </div>
    </div>
  );
}

type CurvePayload = {
  payload?: {
    label: string;
    ticker?: string;
    net?: number;
    cumulativeNet: number;
    drawdown: number;
  };
};

function CurveTooltip({
  active,
  payload,
  isStealthMode,
}: {
  active?: boolean;
  payload?: CurvePayload[];
  isStealthMode: boolean;
}) {
  const p = payload?.[0]?.payload;
  if (!active || !p) return null;
  const fmt = (v: number) => (isStealthMode ? "₹•••" : signed(v));
  return (
    <div className="glass-strong border border-glass-border rounded-xl px-3 py-2 text-xs space-y-0.5">
      <p className="font-medium">
        {p.label}
        {p.ticker ? ` · ${p.ticker}` : ""}
      </p>
      {p.net !== undefined && <p className={pnlTone(p.net)}>Trade {fmt(p.net)}</p>}
      <p style={{ color: CURVE }}>Cumulative {fmt(p.cumulativeNet)}</p>
      {p.drawdown < 0 && <p style={{ color: DRAWDOWN }}>Drawdown {fmt(p.drawdown)}</p>}
    </div>
  );
}

// ─── Attribution ─────────────────────────────────────────────────────────────
function AttributionTable({
  title,
  hint,
  rows,
}: {
  title: string;
  hint: string;
  rows: { key: string; label: string; stats: BucketStats }[];
}) {
  return (
    <div className="glass rounded-2xl p-5 min-w-0">
      <h3 className="font-display font-semibold tracking-tight">{title}</h3>
      <p className="text-[11px] text-muted-foreground mb-3">{hint}</p>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="text-[10px] uppercase tracking-wider text-muted-foreground text-left">
              <th className="font-normal pb-2 pr-2">Bucket</th>
              <th className="font-normal pb-2 pr-2 text-right">Trades</th>
              <th className="font-normal pb-2 pr-2 text-right">Win %</th>
              <th className="font-normal pb-2 pr-2 text-right">Net P&L</th>
              <th className="font-normal pb-2 text-right">Avg</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-glass-border">
            {rows.map((r) => (
              <tr key={r.key}>
                <td className="py-2 pr-2">
                  {r.label}
                  {r.stats.netPnl < 0 && (
                    <span className="ml-1.5 text-[9px] uppercase tracking-wider text-destructive">
                      leak
                    </span>
                  )}
                </td>
                <td className="py-2 pr-2 text-right tnum">{r.stats.count}</td>
                <td className="py-2 pr-2 text-right tnum">
                  {r.stats.winRatePct?.toFixed(0) ?? "—"}%
                </td>
                <td
                  className={cn("py-2 pr-2 text-right tnum font-medium", pnlTone(r.stats.netPnl))}
                >
                  <Sensitive>{signed(r.stats.netPnl)}</Sensitive>
                </td>
                <td className={cn("py-2 text-right tnum", pnlTone(r.stats.avgPnl ?? 0))}>
                  <Sensitive>{r.stats.avgPnl === null ? "—" : signed(r.stats.avgPnl)}</Sensitive>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
