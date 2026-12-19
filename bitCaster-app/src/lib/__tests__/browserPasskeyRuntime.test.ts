import { afterEach, describe, expect, it, vi } from "vitest";
import { browserPasskeyRuntime } from "../browserPasskeyRuntime";

/** A passkey writer holds the secret writer lock across each engine request. This bounds it. */
const ENGINE_REQUEST_TIMEOUT_MS = 10_000;
const URL = "https://engine.test/api/recovery-index/document";

/** A fetch that never answers. It fails only when its signal aborts. */
function silentFetch() {
  return vi.fn(
    (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      }),
  );
}

function engineFetch(): typeof fetch {
  const fetchImpl = browserPasskeyRuntime()?.store.fetchImpl;
  if (fetchImpl === undefined) throw new Error("the test build has no passkey runtime");
  return fetchImpl;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the engine fetch of the passkey runtime", () => {
  it("aborts a request after 10 s in a browser without AbortSignal.timeout", async () => {
    vi.useFakeTimers();
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Object.defineProperty(AbortSignal, "timeout", { value: undefined, configurable: true });
    try {
      vi.stubGlobal("fetch", silentFetch());
      const settled = vi.fn();
      void engineFetch()(URL, { method: "GET" }).then(settled, settled);

      await vi.advanceTimersByTimeAsync(ENGINE_REQUEST_TIMEOUT_MS - 1);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(settled).toHaveBeenCalledOnce();
      expect(settled.mock.calls[0]![0]).toMatchObject({ name: "TimeoutError" });
    } finally {
      if (timeout !== undefined) Object.defineProperty(AbortSignal, "timeout", timeout);
    }
  });

  it("uses AbortSignal.timeout of 10 s where the browser has it", async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
    const fetch = silentFetch();
    vi.stubGlobal("fetch", fetch);

    const request = engineFetch()(URL, { method: "PUT" });

    expect(timeout).toHaveBeenCalledWith(ENGINE_REQUEST_TIMEOUT_MS);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "PUT", signal: controller.signal });
    controller.abort(new DOMException("The request timed out.", "TimeoutError"));
    await expect(request).rejects.toMatchObject({ name: "TimeoutError" });
  });
});
