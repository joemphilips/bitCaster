import { Keyset } from "@cashu/cashu-ts";
import { expect, vi } from "vitest";
import {
  listenForBrowserCtfRangeRecoveryWake,
  startWalletRecoveryLoop,
} from "../browserCtfRangeOrderRecoveryWake";

export async function interruptedRecovery(
  scopeId: string,
  pass: () => Promise<number>,
  interrupt: () => Promise<void>,
) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.stubGlobal("window", new EventTarget());
  const wake = vi.fn();
  const unsubscribe = listenForBrowserCtfRangeRecoveryWake(scopeId, wake);
  const run = vi.fn(async () => ((await pass()) > 0 ? 15_000 : null));
  const stop = startWalletRecoveryLoop(scopeId, run);
  try {
    await expect(run.mock.results[0]!.value).resolves.toBeNull();
    await interrupt();
    expect(wake).toHaveBeenCalledOnce();
    await expect(run.mock.results[1]!.value).resolves.toBe(15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(run.mock.results[2]!.value).resolves.toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run).toHaveBeenCalledTimes(3);
    expect(wake).toHaveBeenCalledOnce();
  } finally {
    stop();
    unsubscribe();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
}

export async function signedFirst(
  db: import("../../stores/proof-db").BitcasterDB | ((next: number) => void),
  scope?: string,
) {
  const scan = await import("@bitcaster/client-sdk/seedCounterGapScan");
  const check = scan.checkSeedCounterRange;
  vi.spyOn(scan, "checkSeedCounterRange").mockImplementationOnce(async (_, seed, range) => {
    let signed: string | undefined;
    const mint: Parameters<typeof check>[0] = {
      restore: async ({ outputs }) => {
        signed ??= outputs[0]!.B_;
        return { outputs: outputs.filter((o) => o.B_ === signed) };
      },
    };
    return check(mint, seed, range);
  });
  const cashu = await import("../cashu");
  const advance = vi.spyOn(cashu, "advanceWalletKeysetCounterPastSignedOutputs");
  advance.mockImplementationOnce(async ({ scopeId, mintUrl, keyset, nextCounter: next }) => {
    if (typeof db === "function") return db(next);
    // The real move refuses any other keyset.
    const { id, unit, keys, inputFeePpk, finalExpiry, ...rest } = keyset;
    const identity = { id, unit, keys: { ...keys }, input_fee_ppk: inputFeePpk };
    const mintKeys = finalExpiry === null ? identity : { ...identity, final_expiry: finalExpiry };
    expect(rest).toMatchObject({ canonicalMintUrl: mintUrl, active: true });
    expect(
      "conditionId" in rest
        ? Keyset.verifyConditionalKeysetId(mintKeys, rest as never)
        : Keyset.verifyKeysetId(mintKeys),
    ).toBe(true);
    await db.walletCounterCursors.put({ scopeId: scope ?? scopeId, keysetId: keyset.id, next });
  });
}
