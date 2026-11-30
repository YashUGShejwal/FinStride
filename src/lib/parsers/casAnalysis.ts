/**
 * Routes a decrypted statement's text to the right heuristics — the pdf.js-free
 * half of parseEcasPdf, so the routing itself is unit-testable.
 *
 *   - CDSL/NSDL eCAS        → broker holdings (BROKER_ALIASES) + one MF total.
 *   - CAMS/KFintech MF CAS  → per-scheme rows (camsCasText). BROKER_ALIASES is
 *     never run here: fund and AMC names ("Dhanlaxmi", "Groww Mutual Fund")
 *     would otherwise surface as phantom broker holdings.
 */

import { parseMfCasLines, type MfCasLayout, type MfScheme } from "./camsCasText";
import {
  detectStatementDate,
  detectStatementKind,
  extractBrokerHoldings,
  extractMutualFundTotal,
  type EcasHolding,
  type StatementKind,
} from "./ecasText";

export type CasAnalysis = {
  statementKind: StatementKind;
  statementDate: string;
  /** eCAS: one row per detected broker + an MF total. Empty for an MF CAS. */
  holdings: EcasHolding[];
  /** MF CAS: one row per live scheme. Empty for an eCAS. */
  schemes: MfScheme[];
  /** MF CAS only — which layout was read. */
  mfLayout?: MfCasLayout;
  /** MF CAS only — closed / zero-balance folios left out. */
  skippedZeroBalance: number;
};

export function analyzeCasLines(lines: string[]): CasAnalysis {
  const statementKind = detectStatementKind(lines);
  if (statementKind === "cams_kfintech_cas") {
    const mf = parseMfCasLines(lines);
    return {
      statementKind,
      statementDate: mf.statementDate,
      holdings: [],
      schemes: mf.schemes,
      mfLayout: mf.layout,
      skippedZeroBalance: mf.skippedZeroBalance,
    };
  }
  const holdings = extractBrokerHoldings(lines);
  const mfTotal = extractMutualFundTotal(lines);
  if (mfTotal) holdings.push(mfTotal);
  return {
    statementKind,
    statementDate: detectStatementDate(lines),
    holdings,
    schemes: [],
    skippedZeroBalance: 0,
  };
}
