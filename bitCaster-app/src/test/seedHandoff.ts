import { BrowserSeedHandoffRefusal, handoffBrowserSeed } from "@/lib/browserSeedHandoff";
import type { BitcasterDB } from "@/stores/proof-db";

/**
 * Run the seed handoff up to its order check, which comes after every wallet
 * work check. Returns `passed`, or the refusal code. The handoff never reaches
 * its commit point.
 */
export async function seedHandoffWorkCheck(
  database: BitcasterDB,
  scopeId: string,
): Promise<string> {
  const passed = new Error("passed-wallet-work-checks");
  try {
    await handoffBrowserSeed({
      database,
      scopeId,
      isCurrentProfile: () => true,
      currentSeedBackupConfirmed: true,
      acceptPartialBackup: true,
      acceptCounterGap: true,
      prepareRecoveryIndex: async () => ({ kind: "growing-write-refused" }),
      assertNoPendingOrders: () => {
        throw passed;
      },
      lockManager: {
        request: async (_name: string, _options: unknown, callback: () => Promise<unknown>) =>
          callback(),
      } as never,
      invalidateOldProfile: () => undefined,
      activateNewProfile: async () => undefined,
      restoreOldProfile: async () => undefined,
    });
  } catch (error) {
    if (error === passed) return "passed";
    if (error instanceof BrowserSeedHandoffRefusal) return error.code;
    throw error;
  }
  throw new Error("seed handoff passed its commit point");
}
