/**
 * YES and NO, and Long and Short, are fixed terms. They stay in code and out of the
 * locale files, so no language translates them.
 */
export const OUTCOME_TERM = { yes: "YES", no: "NO", hi: "HI", lo: "LO" } as const;
export const FUTURES_SIDE_TERM = { hi: "Long", lo: "Short" } as const;

/** The name to show for a registered outcome: a "Yes" or "no" outcome shows the fixed term. */
export function outcomeDisplayName(name: string): string {
  const term = name.trim().toLowerCase();
  return term === "yes" || term === "no" ? OUTCOME_TERM[term] : name;
}
