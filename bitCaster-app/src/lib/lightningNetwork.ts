import type { Bolt11Network } from "@bitcaster/client-sdk/lnurlPay";

const BOLT11_NETWORKS: readonly Bolt11Network[] = ["bitcoin", "testnet", "signet", "regtest"];

/**
 * The Bitcoin network of the deployment's mint. Vite reads the setting at
 * build time. An empty setting means mainnet, the network of production and of
 * the local fake wallet. A wallet pays a Lightning address invoice only for
 * this network.
 */
export function configuredLightningNetwork(
  value: unknown = import.meta.env.VITE_BITCOIN_NETWORK,
): Bolt11Network {
  if (value === undefined || value === "") return "bitcoin";
  const network = BOLT11_NETWORKS.find((candidate) => candidate === value);
  if (network === undefined) {
    throw new Error("VITE_BITCOIN_NETWORK must be bitcoin, testnet, signet, or regtest");
  }
  return network;
}
