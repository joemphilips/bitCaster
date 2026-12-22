import { describe, expect, it } from "vitest";

const locales = import.meta.glob<Record<string, Record<string, string>>>("../locales/*.json", {
  eager: true,
  import: "default",
});

// YES and NO are fixed terms: see src/lib/outcomeTerms.ts.
describe.each(Object.entries(locales))("fixed terms in %s", (_path, locale) => {
  it("does not translate YES and NO", () => {
    expect(locale.common).not.toHaveProperty("yes");
    expect(locale.common).not.toHaveProperty("no");
    expect(locale.filter.yesNo).toBe("YES / NO");
    expect(locale.marketCreation.yesNo).toBe("YES / NO");
    expect(locale.marketCreation.yesNoSummaryLabel).toBe("YES / NO");
    expect(locale.trade.sellSide).toContain("{{side}}");
    expect(locale.trade.buySide).toContain("{{side}}");
  });
});
