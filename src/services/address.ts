import { BASENAME_UNREAD, primaryName } from "./basename.js";
import { cached } from "./cache.js";
import { badRequest } from "./errors.js";
import { baseRpc } from "./sources.js";

/**
 * The contract an EIP-7702 wallet has delegated to. Such a wallet has code on
 * chain, but a person still holds its key: it is not a contract.
 */
export const delegateOf = (code: string): string | null =>
  /^0xef0100[0-9a-f]{40}$/i.test(code) ? `0x${code.slice(8).toLowerCase()}` : null;

// Snapshot of a Base address: ETH balance, tx count, contract or EOA.
export async function getAddressInfo(address: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    badRequest("Invalid address — expected 0x + 40 hex chars");
  }
  const addr = address.toLowerCase();
  return cached(`address:${addr}`, 15_000, async () => {
    const [balanceHex, nonceHex, code, basename] = await Promise.all([
      baseRpc<string>("eth_getBalance", [addr, "latest"]),
      baseRpc<string>("eth_getTransactionCount", [addr, "latest"]),
      baseRpc<string>("eth_getCode", [addr, "latest"]),
      // Best-effort: the rest of the answer does not depend on it.
      primaryName(addr),
    ]);
    const delegatedTo = delegateOf(code);
    return {
      chain: "base",
      address: addr,
      basename: basename ?? null,
      ethBalance: Number(BigInt(balanceHex)) / 1e18,
      txCount: Number(BigInt(nonceHex)),
      isContract: code !== "0x" && !delegatedTo,
      ...(delegatedTo ? { delegatedTo } : {}),
      ...(basename === undefined ? { partial: true, note: BASENAME_UNREAD } : {}),
      at: new Date().toISOString(),
    };
  });
}
