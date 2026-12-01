/**
 * "Can I Afford This?" — live purchase simulator. Every keystroke re-runs
 * evaluatePurchase (src/lib/affordabilityEngine.ts) against the user's live
 * FinancialSnapshot; this component only collects inputs and renders.
 *
 * "Track as Wealth Milestone →" stashes a pre-filled milestone draft
 * (src/lib/milestoneHandoff.ts) and opens the Wealth Hub's Add Milestone
 * dialog with it. Works in the demo sandbox too — it never writes anything.
 */

import { useMemo, useState } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { ArrowRight, Landmark, Scale, ShieldCheck, Sparkles, TrendingUp } from "lucide-react";
import {
  CATEGORY_LABEL,
  CATEGORY_TARGET_TYPE,
  DEFAULT_EMI_RATE,
  EMI_INCOME_LIMITS,
  EMI_TENURE_RANGE,
  evaluatePurchase,
  type PathToGreen,
  type PaymentMode,
  type PurchaseCategory,
} from "@/lib/affordabilityEngine";
import { MILESTONE_TARGET_TYPE_META } from "@/lib/milestoneMeta";
import { stashMilestoneDraft } from "@/lib/milestoneHandoff";
import { affordabilityMultiplier, calculateRequiredNetWorth } from "@/lib/projectionEngine";
import { useFinancialSnapshot } from "@/lib/useFinancialSnapshot";
import { useStore } from "@/lib/store";
import { inr } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Sensitive } from "@/components/Sensitive";
import {
  Chip,
  ChipRow,
  MetricCard,
  Segmented,
  VerdictBanner,
} from "@/components/decision/DecisionUi";
import { parseRupees, VERDICT_TONE } from "@/components/decision/tones";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

const PRICE_PRESETS = [
  { label: "₹25K", value: 25_000 },
  { label: "₹75K", value: 75_000 },
  { label: "₹1.5L", value: 150_000 },
  { label: "₹5L", value: 500_000 },
] as const;

const TENURE_PRESETS = [6, 12, 24, 36] as const;
const CATEGORIES: readonly PurchaseCategory[] = ["need", "major_want", "discretionary"];

const fmtMonths = (m: number | null) => (m === null ? "N/A" : `${m.toFixed(1)} mo`);
const fmtX = (x: number) => `${x >= 100 ? Math.round(x) : x.toFixed(1)}×`;

export function AffordabilitySimulatorModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const fin = useFinancialSnapshot();
  const { isSandboxMode } = useStore();
  const nav = useNavigate();
  const path = useRouterState({ select: (s) => s.location.pathname });

  const [itemName, setItemName] = useState("");
  const [priceText, setPriceText] = useState("");
  const [category, setCategory] = useState<PurchaseCategory>("major_want");
  const [paymentMode, setPaymentMode] = useState<PaymentMode>("cash");
  const [downPaymentText, setDownPaymentText] = useState("");
  const [tenure, setTenure] = useState(12);
  const [rateText, setRateText] = useState(String(DEFAULT_EMI_RATE));

  const price = parseRupees(priceText);
  const downPayment = parseRupees(downPaymentText);
  const rate = rateText.trim() === "" ? DEFAULT_EMI_RATE : parseRupees(rateText);

  const result = useMemo(
    () =>
      evaluatePurchase(
        {
          itemName,
          price,
          category,
          paymentMode,
          downPayment,
          tenureMonths: tenure,
          annualInterestRate: rate,
        },
        fin,
      ),
    [itemName, price, category, paymentMode, downPayment, tenure, rate, fin],
  );

  const reset = () => {
    setItemName("");
    setPriceText("");
    setCategory("major_want");
    setPaymentMode("cash");
    setDownPaymentText("");
    setTenure(12);
    setRateText(String(DEFAULT_EMI_RATE));
  };

  const trackAsMilestone = () => {
    if (!(price > 0)) return;
    const targetType = CATEGORY_TARGET_TYPE[category];
    const allocationPercent = MILESTONE_TARGET_TYPE_META[targetType].defaultAllocationPercent;
    const financed = paymentMode === "emi" && downPayment > 0 && downPayment < price;
    // Same rule as MilestoneModal: when financed, the multiplier evaluates
    // the real out-of-pocket down payment, not the full asset price.
    const cost = financed ? downPayment : price;
    stashMilestoneDraft({
      name: itemName.trim() || "Planned purchase",
      targetType,
      itemCost: cost,
      allocationPercent,
      targetAmount: calculateRequiredNetWorth(cost, allocationPercent),
      isFinanced: financed,
      totalAssetCost: financed ? price : undefined,
      downpaymentAmount: financed ? downPayment : undefined,
    });
    onOpenChange(false);
    void nav({
      to: "/wealth",
      search: { action: "add-milestone" },
      replace: path.startsWith("/wealth"),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        onOpenChange(v);
        if (!v) reset();
      }}
    >
      <DialogContent className="glass-strong border-glass-border sm:max-w-3xl w-[calc(100vw-2rem)] max-h-[90vh] flex flex-col gap-0 p-0 overflow-hidden">
        <DialogHeader className="px-6 pt-6 pb-4 border-b border-glass-border shrink-0">
          <DialogTitle className="font-display tracking-tight flex items-center gap-2 flex-wrap">
            <Scale className="size-4 text-primary" /> Can I afford this?
            {isSandboxMode && (
              <span className="inline-flex items-center gap-1 text-[10px] font-sans font-medium px-2 py-0.5 rounded-full border border-primary/30 bg-primary/10 text-primary">
                <Sparkles className="size-3" /> Simulating against demo numbers
              </span>
            )}
          </DialogTitle>
          <DialogDescription>
            Test a purchase against your runway, net worth and cashflow — nothing is saved.
          </DialogDescription>
        </DialogHeader>

        <div className="overflow-y-auto grid md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          {/* ── Inputs ─────────────────────────────────────────────────────── */}
          <div className="px-6 py-5 space-y-5 md:border-r border-glass-border">
            <div className="grid grid-cols-2 gap-3">
              <div className="col-span-2 sm:col-span-1">
                <Label
                  htmlFor="afford-name"
                  className="text-[10px] uppercase tracking-wider text-muted-foreground"
                >
                  Item
                </Label>
                <Input
                  id="afford-name"
                  value={itemName}
                  onChange={(e) => setItemName(e.target.value)}
                  placeholder="e.g. New laptop"
                  className="mt-1.5 bg-input/40 border-glass-border"
                  autoComplete="off"
                />
              </div>
              <div className="col-span-2 sm:col-span-1">
                <Label
                  htmlFor="afford-price"
                  className="text-[10px] uppercase tracking-wider text-muted-foreground"
                >
                  Price (₹)
                </Label>
                <Input
                  id="afford-price"
                  inputMode="decimal"
                  value={priceText}
                  onChange={(e) => setPriceText(e.target.value)}
                  placeholder="0"
                  className="mt-1.5 bg-input/40 border-glass-border tnum"
                  autoComplete="off"
                />
              </div>
            </div>
            <ChipRow label="Quick price">
              {PRICE_PRESETS.map((p) => (
                <Chip
                  key={p.value}
                  active={price === p.value}
                  onClick={() => setPriceText(String(p.value))}
                >
                  {p.label}
                </Chip>
              ))}
            </ChipRow>

            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">
                Category
              </p>
              <Segmented
                ariaLabel="Purchase category"
                value={category}
                onChange={setCategory}
                options={CATEGORIES.map((c) => ({
                  value: c,
                  label: CATEGORY_LABEL[c],
                  hint: `${affordabilityMultiplier(
                    MILESTONE_TARGET_TYPE_META[CATEGORY_TARGET_TYPE[c]].defaultAllocationPercent,
                  ).toFixed(0)}× NW`,
                }))}
              />
            </div>

            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground mb-1.5">
                Payment
              </p>
              <Segmented
                ariaLabel="Payment mode"
                value={paymentMode}
                onChange={setPaymentMode}
                options={[
                  { value: "cash", label: "Pay in Cash" },
                  { value: "emi", label: "EMI / Loan" },
                ]}
              />
            </div>

            {paymentMode === "emi" && (
              <div className="rounded-2xl border border-glass-border bg-white/[0.03] p-4 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <Label
                      htmlFor="afford-dp"
                      className="text-[10px] uppercase tracking-wider text-muted-foreground"
                    >
                      Down payment (₹)
                    </Label>
                    <Input
                      id="afford-dp"
                      inputMode="decimal"
                      value={downPaymentText}
                      onChange={(e) => setDownPaymentText(e.target.value)}
                      placeholder="0"
                      className="mt-1.5 bg-input/40 border-glass-border tnum"
                      autoComplete="off"
                    />
                  </div>
                  <div>
                    <Label
                      htmlFor="afford-rate"
                      className="text-[10px] uppercase tracking-wider text-muted-foreground"
                    >
                      Interest (% p.a.)
                    </Label>
                    <Input
                      id="afford-rate"
                      inputMode="decimal"
                      value={rateText}
                      onChange={(e) => setRateText(e.target.value)}
                      className="mt-1.5 bg-input/40 border-glass-border tnum"
                      autoComplete="off"
                    />
                  </div>
                </div>
                <ChipRow label="Rate">
                  <Chip active={rate === 0} onClick={() => setRateText("0")}>
                    0% No-Cost
                  </Chip>
                  <Chip
                    active={rate === DEFAULT_EMI_RATE}
                    onClick={() => setRateText(String(DEFAULT_EMI_RATE))}
                  >
                    {DEFAULT_EMI_RATE}%
                  </Chip>
                </ChipRow>
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <Label className="text-[10px] uppercase tracking-wider text-muted-foreground">
                      Tenure
                    </Label>
                    <span className="text-sm font-semibold tnum">{tenure} months</span>
                  </div>
                  <Slider
                    aria-label="EMI tenure in months"
                    value={[tenure]}
                    min={EMI_TENURE_RANGE.min}
                    max={EMI_TENURE_RANGE.max}
                    step={1}
                    onValueChange={([v]) => setTenure(v)}
                  />
                  <ChipRow className="mt-2.5">
                    {TENURE_PRESETS.map((m) => (
                      <Chip key={m} active={tenure === m} onClick={() => setTenure(m)}>
                        {m}m
                      </Chip>
                    ))}
                  </ChipRow>
                </div>
              </div>
            )}
          </div>

          {/* ── Verdict ────────────────────────────────────────────────────── */}
          <div className="px-6 py-5 space-y-4" aria-live="polite">
            {!result.ok ? (
              <div className="rounded-2xl border border-dashed border-glass-border p-6 text-center text-sm text-muted-foreground">
                {result.reason}
              </div>
            ) : (
              <>
                <VerdictBanner
                  verdict={result.verdict}
                  headline={result.headline}
                  summary={result.summary}
                />

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  <MetricCard
                    icon={ShieldCheck}
                    label="Runway impact"
                    verdict={result.runway.status}
                    value={`${fmtMonths(result.runway.beforeMonths)} → ${fmtMonths(result.runway.afterMonths)}`}
                    hint={
                      result.runway.afterMonths === null
                        ? "No monthly obligations set"
                        : `Floor ${result.runway.thresholds.amber} mo · ideal ${result.runway.thresholds.green} mo`
                    }
                  />
                  <MetricCard
                    icon={Scale}
                    label="Safety multiplier"
                    verdict={result.multiplier.status}
                    value={`${fmtX(result.multiplier.multiple)} vs ${fmtX(result.multiplier.targetMultiple)}`}
                    hint={`Net worth ÷ price · ${CATEGORY_LABEL[category]} target`}
                  />
                  <MetricCard
                    icon={TrendingUp}
                    label="10Y opportunity cost"
                    value={<Sensitive>{inr(result.opportunityCost.nominal)}</Sensitive>}
                    hint={
                      <>
                        <Sensitive>{inr(result.opportunityCost.real)}</Sensitive> in today's ₹ at{" "}
                        {fin.expectedCagr}% CAGR
                      </>
                    }
                  />
                </div>

                {result.emi && (
                  <div
                    className={cn(
                      "rounded-2xl border px-4 py-3 grid grid-cols-3 gap-3 text-center",
                      VERDICT_TONE[result.emi.status].panel,
                    )}
                  >
                    <EmiStat label={result.emi.noCost ? "Monthly EMI · No-Cost" : "Monthly EMI"}>
                      <Sensitive>{inr(result.emi.monthlyEmi)}</Sensitive>
                    </EmiStat>
                    <EmiStat label="Total interest">
                      <Sensitive>{inr(result.emi.totalInterest)}</Sensitive>
                    </EmiStat>
                    <EmiStat label="All EMIs ÷ income">
                      {result.emi.emiToIncome === null
                        ? "N/A"
                        : `${(result.emi.emiToIncome * 100).toFixed(1)}%`}
                    </EmiStat>
                    <p className="col-span-3 text-[11px] text-muted-foreground">
                      {result.emi.coveredByDownPayment
                        ? "The down payment covers the whole price — nothing to finance."
                        : `Above ${EMI_INCOME_LIMITS.amber * 100}% is a stretch, above ${EMI_INCOME_LIMITS.red * 100}% (or a negative surplus) is a hard no.`}
                    </p>
                  </div>
                )}

                {result.pathToGreen && <PathToGreenCallout path={result.pathToGreen} />}
              </>
            )}
          </div>
        </div>

        <div className="px-6 py-4 border-t border-glass-border flex items-center justify-between gap-3 shrink-0">
          <p className="text-[11px] text-muted-foreground hidden sm:flex items-center gap-1.5">
            <Landmark className="size-3.5" />
            Liquid <Sensitive>{inr(fin.liquidCash)}</Sensitive> · net worth{" "}
            <Sensitive>{inr(fin.totalNetWorth)}</Sensitive>
          </p>
          <Button
            type="button"
            onClick={trackAsMilestone}
            disabled={!(price > 0)}
            className="gradient-primary text-primary-foreground border-0 gap-2 ml-auto"
          >
            Track as Wealth Milestone <ArrowRight className="size-4" />
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// ─── Pieces ──────────────────────────────────────────────────────────────────
function EmiStat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-[10px] uppercase tracking-wider text-muted-foreground truncate">{label}</p>
      <p className="font-display text-sm font-semibold tnum mt-0.5">{children}</p>
    </div>
  );
}

function PathToGreenCallout({ path }: { path: PathToGreen }) {
  return (
    <div className="rounded-2xl border border-success/25 bg-success/[0.06] p-4 space-y-2">
      <p className="text-xs font-semibold text-success uppercase tracking-wider">Path to green</p>
      <ul className="text-sm space-y-1.5">
        {path.switchToCash && <li>Skip the EMI — save up and pay in full.</li>}
        {path.extraDownPayment !== undefined && path.extraDownPayment > 0 && (
          <li>
            Raise the down payment to <Sensitive>{inr(path.requiredDownPayment ?? 0)}</Sensitive> (
            <Sensitive>+{inr(path.extraDownPayment)}</Sensitive>) to keep EMIs within{" "}
            {EMI_INCOME_LIMITS.amber * 100}% of income.
          </li>
        )}
        {path.liquidGap > 0 && (
          <li>
            Build <Sensitive>{inr(path.liquidGap)}</Sensitive> more liquid cash for a safe runway.
          </li>
        )}
        {path.netWorthGap > 0 && (
          <li>
            Grow net worth by <Sensitive>{inr(path.netWorthGap)}</Sensitive> to hit the safety
            multiplier.
          </li>
        )}
        {path.monthsToGreen !== null && path.monthsToGreen > 0 && (
          <li className="text-muted-foreground">
            ≈ <span className="font-semibold text-foreground tnum">{path.monthsToGreen}</span> month
            {path.monthsToGreen !== 1 ? "s" : ""} of your current surplus.
          </li>
        )}
        {path.blockers.map((b) => (
          <li key={b} className="text-warning">
            {b}
          </li>
        ))}
      </ul>
    </div>
  );
}
