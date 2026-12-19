import { NDKEvent, type NostrEvent } from "@nostr-dev-kit/ndk";
import { withTemporaryRelayNdk } from "./nostr";

const RELAY_OPERATION_LIMIT_MS = 8_000;

export async function boundedOracleRelay<T>(
  relays: readonly string[],
  action: Parameters<typeof withTemporaryRelayNdk<T>>[2],
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RELAY_OPERATION_LIMIT_MS);
  try {
    return await withTemporaryRelayNdk({ relays, signal: controller.signal }, undefined, action);
  } finally {
    clearTimeout(timer);
  }
}

/** Transport for an exact public artifact already validated by its owning coordinator. */
export async function publishRetainedOracleEvent(
  relays: readonly string[],
  eventJson: string,
): Promise<string> {
  const signed = JSON.parse(eventJson) as NostrEvent;
  const deadline = performance.now() + RELAY_OPERATION_LIMIT_MS;
  const acknowledged = await boundedOracleRelay(relays, async (ndk) => {
    const event = new NDKEvent(ndk, signed);
    const remainingMs = deadline - performance.now();
    if (remainingMs <= 0) throw new Error("Oracle relay delivery is unconfirmed.");
    // NDK waits for all relays. A silent relay must not hide another relay's acceptance.
    const firstAck = new Promise<boolean>((resolve) => {
      event.once("relay:published", () => resolve(true));
    });
    const accepted = await Promise.race([
      firstAck,
      event.publish(undefined, remainingMs).then((published) => published.size > 0),
    ]);
    if (event.id !== signed.id || !accepted)
      throw new Error("Oracle relay delivery is unconfirmed.");
    return signed.id;
  });
  if (!acknowledged) throw new Error("Oracle relay delivery is unavailable.");
  return acknowledged;
}
