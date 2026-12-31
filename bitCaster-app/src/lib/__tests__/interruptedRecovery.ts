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
