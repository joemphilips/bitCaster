import { describe, expect, it } from "vitest";
import { configuredLightningNetwork } from "../lightningNetwork";

describe("configuredLightningNetwork", () => {
  it("reads mainnet for an empty setting and each named network as itself", () => {
    expect(configuredLightningNetwork(undefined)).toBe("bitcoin");
    expect(configuredLightningNetwork("")).toBe("bitcoin");
    for (const network of ["bitcoin", "testnet", "signet", "regtest"]) {
      expect(configuredLightningNetwork(network)).toBe(network);
    }
  });

  it("refuses an unknown setting instead of choosing a network", () => {
    for (const value of ["mainnet", "Signet", " signet", 1]) {
      expect(() => configuredLightningNetwork(value)).toThrow(/VITE_BITCOIN_NETWORK/);
    }
  });
});
