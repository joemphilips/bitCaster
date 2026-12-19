import { hasPendingWalletWork } from "@/lib/browserRecoveryIndex";
import type { BitcasterDB } from "@/stores/proof-db";
export async function removalWorkCheck(database: BitcasterDB, scopeId: string) {
  return (await hasPendingWalletWork(database, scopeId)) ? "active-wallet-work" : "passed";
}
