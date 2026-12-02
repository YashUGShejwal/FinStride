/**
 * Global tools the authenticated shell owns (their dialogs are mounted once
 * in src/routes/_authenticated.tsx) and pages can open from their own
 * buttons — e.g. the Dashboard runway card opening the stress tester.
 */

import { createContext, useContext } from "react";

export type ImportHubTab = "import" | "history";

export type ShellActions = {
  openAffordability: () => void;
  openStressTest: () => void;
  openImportHub: (tab?: ImportHubTab) => void;
  openMonthlyReview: () => void;
};

const noop = () => {};

const ShellActionsContext = createContext<ShellActions>({
  openAffordability: noop,
  openStressTest: noop,
  openImportHub: noop,
  openMonthlyReview: noop,
});

export const ShellActionsProvider = ShellActionsContext.Provider;

export function useShellActions(): ShellActions {
  return useContext(ShellActionsContext);
}
