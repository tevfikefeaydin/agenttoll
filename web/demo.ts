/** Browser wallet demo. app.ts passes the quote the visitor inspected. */
import { createWalletClient, custom, type EIP1193Provider } from "viem";
import { base, baseSepolia } from "viem/chains";
import { toClientEvmSigner } from "@x402/evm";
import { decodePaymentResponseHeader } from "@x402/fetch";
import { createPaymentClient, createPaymentDeadline, getNetworkConfig, registeredEndpoint } from "../src/payment-policy.js";
import { requestProblem } from "./request-problem.js";

type Show = (html: string, tone?: "quote" | "ok" | "err" | "wait") => void;
interface BrowserPaymentOptions { quote?: unknown; recipient?: string; timeoutMs?: number; client?: string; showRaw?: boolean; }
export type BrowserPaymentOutcome =
  | { status: "delivered"; data: unknown; transaction: string | null; network: "base" | "base-sepolia"; signed: boolean }
  | { status: "failed"; authorizationPossible: boolean };
const esc = (value: unknown) => String(value).replace(/[&<>"']/g, character =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character] as string,
);

const ether = { name: "Ether", symbol: "ETH", decimals: 18 };
/** Fixed public settings. A quote or server response never chooses what a wallet is asked to add. */
const WALLET_NETWORKS = {
  base: { chainId: "0x2105", chainName: "Base", nativeCurrency: ether, rpcUrls: ["https://mainnet.base.org"], blockExplorerUrls: ["https://basescan.org"] },
  "base-sepolia": { chainId: "0x14a34", chainName: "Base Sepolia", nativeCurrency: ether, rpcUrls: ["https://sepolia.base.org"], blockExplorerUrls: ["https://sepolia.basescan.org"] },
};
/** Code 4902: the wallet does not know this network. Some mobile wallets nest the code. */
const networkMissing = (error: any) => error?.code === 4902 || error?.data?.originalError?.code === 4902;

/** Phones have no wallet extensions, so hand over an address that opens in the wallet app. */
function showWalletHelp(show: Show) {
  const page = window.location.href;
  show('<span class="bad">No browser wallet found.</span><p class="dim">On a phone, open this page in your wallet app’s browser:</p>' +
    '<p><code>' + esc(page) + '</code></p><p class="dim"><button id="copy-page-address" type="button" class="button secondary btn btn-ghost">Copy page address</button></p>' +
    '<p class="dim">On a computer, install a Base-compatible wallet and reload, or call the API from your own code. Nothing was charged.</p>', "err");
  const copy = globalThis.document?.getElementById("copy-page-address");
  copy?.addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(page); copy.textContent = "Address copied"; }
    catch { copy.textContent = "Select the address above to copy it"; }
  });
}

export async function pay(endpoint: string, show: Show, options: BrowserPaymentOptions = {}): Promise<BrowserPaymentOutcome> {
  const provider = (window as unknown as { ethereum?: EIP1193Provider }).ethereum;
  if (!provider) {
    showWalletHelp(show);
    return { status: "failed", authorizationPossible: false };
  }

  let address: `0x${string}` | undefined;
  let networkName = "the quoted network";
  let signed = false;
  let signing = false;
  function unknownPayment(status?: number, transaction?: unknown): BrowserPaymentOutcome {
    const tx = typeof transaction === "string" && /^0x[0-9a-fA-F]{64}$/.test(transaction) ? transaction : undefined;
    show('<span class="bad">Payment outcome unknown.</span>' +
      (status ? ' <code>HTTP ' + status + '</code>' : '') +
      '<p class="dim">The authorization may still be valid and the payment may still settle. Do not pay again. ' +
      'Check your wallet and receipt on ' + esc(networkName) + '.</p>' +
      (tx ? '<p>Settlement transaction <code>' + tx + '</code></p>' : ''), "err");
    return { status: "failed", authorizationPossible: true };
  }

  let deadline: ReturnType<typeof createPaymentDeadline> | undefined;
  try {
    deadline = createPaymentDeadline(options.timeoutMs ?? 120_000);
    const operation = deadline;
    const url = new URL(endpoint, window.location.origin);
    if (url.origin !== window.location.origin) throw new Error("The demo only pays its own API origin.");
    registeredEndpoint(url.pathname);
    const headers = options.client ? { "X-AgentToll-Client": options.client } : undefined;
    let displayedQuote = options.quote;
    if (displayedQuote === undefined) {
      const response = await operation.run(() => fetch(url, { signal: operation.signal, redirect: "error", headers }));
      if (response.status !== 402) throw new Error(`Expected a payment quote, received HTTP ${response.status}.`);
      const header = response.headers.get("payment-required");
      if (!header || header.length > 32_768) throw new Error("Missing or oversized payment quote.");
      try { displayedQuote = JSON.parse(atob(header)); } catch { throw new Error("Unrecognized payment quote."); }
    }
    const quotedNetwork = (displayedQuote as { accepts?: { network?: string }[] } | null)?.accepts?.[0]?.network;
    const network = quotedNetwork === "eip155:8453" ? "base" : quotedNetwork === "eip155:84532" ? "base-sepolia" : undefined;
    if (!network) throw new Error("Unrecognized payment network; only Base and Base Sepolia are supported.");
    const config = getNetworkConfig(network);
    networkName = config.name;
    const policyOptions = { baseUrl: url.origin, recipient: options.recipient, timeoutMs: options.timeoutMs ?? 120_000 };
    // Validate and copy the displayed terms before the first wallet prompt.
    const pinnedQuote = createPaymentClient(network, undefined, policyOptions).validateQuote(displayedQuote, url.href).quote;

    show('<span class="dim">Waiting for your wallet…</span>', "wait");
    const accounts = await operation.run(() => provider.request({ method: "eth_requestAccounts" }));
    if (!Array.isArray(accounts) || !/^0x[0-9a-fA-F]{40}$/.test(String(accounts[0]))) throw new Error("The wallet did not return an account.");
    address = accounts[0] as `0x${string}`;
    const expectedChainId = `0x${config.chainId.toString(16)}`;
    let chainId = await operation.run(() => provider.request({ method: "eth_chainId" }));
    if (String(chainId).toLowerCase() !== expectedChainId) {
      show('<span class="dim">Switching your wallet to ' + esc(config.name) + '…</span>', "wait");
      const switchNetwork = () => operation.run(() => provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId: expectedChainId }] }));
      try { await switchNetwork(); } catch (error) {
        if (!networkMissing(error)) throw error;
        show('<span class="dim">Your wallet does not have ' + esc(config.name) + ' yet. Approve adding it in your wallet…</span>', "wait");
        await operation.run(() => provider.request({ method: "wallet_addEthereumChain", params: [WALLET_NETWORKS[network]] }));
        await switchNetwork();
      }
      chainId = await operation.run(() => provider.request({ method: "eth_chainId" }));
    }
    if (String(chainId).toLowerCase() !== expectedChainId) throw new Error(`Your wallet is still not on ${config.name}. Switch the network manually and try again.`);

    const payer = address;
    const wallet = createWalletClient({ account: payer, chain: network === "base" ? base : baseSepolia, transport: custom(provider, { retryCount: 0 }) });
    const signer = toClientEvmSigner({
      address: payer,
      async signTypedData(message) {
        operation.check();
        // A wallet can change networks while the live quote is being fetched.
        const currentChain = await operation.run(() => provider.request({ method: "eth_chainId" }));
        if (String(currentChain).toLowerCase() !== expectedChainId) throw new Error(`Your wallet changed network; switch back to ${config.name}.`);
        operation.check();
        show('<span class="dim">Sign the USDC authorization in your wallet…</span>', "wait");
        signing = true;
        try {
          const signature = await wallet.signTypedData({ account: payer, ...message } as Parameters<typeof wallet.signTypedData>[0]);
          signed = true;
          return signature;
        } finally { signing = false; }
      },
    });
    const client = createPaymentClient(network, signer, policyOptions);
    const response = await operation.run(() => client.fetchWithPayment(url, { signal: operation.signal, headers }, pinnedQuote));
    if (!response.ok) {
      // The server refused before the wallet was asked to sign.
      if (!signed) throw new Error(`Expected a payment quote, received HTTP ${response.status}.`);
      const body = await operation.run(() => response.json()).catch(() => null);
      // A validated x402 quote can carry a verification refusal before settlement.
      if (response.status === 402 && body?.x402Version === 2 && body.paymentOutcome === undefined) {
        const funds = /insufficient|exceeds balance/i.test(body.error);
        show('<span class="bad">Payment verification refused.</span><p class="dim">' +
          (funds ? `This wallet needs USDC on ${esc(config.name)}. ` : "") +
          'Check your wallet before authorizing another payment.</p>', "err");
        return { status: "failed", authorizationPossible: true };
      }
      if (response.status !== 402 || body?.paymentOutcome !== "declined") {
        return unknownPayment(response.status, body?.settlementTransaction);
      }
      const detail = body.reason === "insufficient_funds"
        ? `This wallet needs USDC on ${esc(config.name)}. USDC on another network cannot pay this quote.`
        : body.reason === "invalid_transaction_state"
          ? "The server reported <code>invalid_transaction_state</code>. Check your wallet and receipt."
          : "Check your wallet and receipt.";
      show('<span class="bad">Payment declined at settlement.</span><p class="dim">' + detail +
        ' Do not pay again while the authorization may still be valid.</p>', "err");
      return { status: "failed", authorizationPossible: true };
    }
    const data = await operation.run(() => response.json());
    if (signed && data?.paymentOutcome === "unknown") return unknownPayment(response.status, data.settlementTransaction);
    let tx: string | undefined;
    try {
      const header = response.headers.get("payment-response");
      const candidate = header ? (decodePaymentResponseHeader(header) as { transaction?: string }).transaction : undefined;
      if (candidate && /^0x[0-9a-fA-F]{64}$/.test(candidate)) tx = candidate;
    } catch { /* Delivered data remains usable if settlement metadata is malformed. */ }
    show((options.showRaw === false ? '<p>Your report is ready.</p>' :
      '<div class="line"><span class="tag good">HTTP ' + response.status + '</span> ' + (signed ? 'paid &amp; delivered' : 'delivered') + '</div>' +
      '<pre class="mini">' + esc(JSON.stringify(data, null, 2)) + '</pre>') +
      (tx ? '<div class="kv"><span>settled</span><b><a href="' + config.explorer + '/tx/' + tx + '" target="_blank" rel="noopener">view on BaseScan ↗</a></b></div>' : ''), "ok");
    return { status: "delivered", data, transaction: tx ?? null, network, signed };
  } catch (error) {
    // Transport and decoding errors cannot establish whether an authorization settled.
    if (signed || signing) return unknownPayment();
    const message = (error as Error)?.message ?? String(error);
    let friendly = requestProblem(error);
    let hint = "";
    if (((error as { code?: unknown } | null)?.code === 4001 || /rejected|denied|4001/i.test(message)) && !/invalid_signature/i.test(message)) {
      friendly = "You rejected the wallet request; no payment was submitted.";
    } else if (/insufficient|balance|transfer amount exceeds/i.test(message)) {
      friendly = `That wallet needs USDC on ${networkName}.`;
    } else if (/invalid_payload|invalid_signature|verify/i.test(message)) {
      friendly = "The facilitator rejected the signature.";
      // The selected address lives outside try so diagnostics cannot mask the original error.
      let isContract = false;
      if (address && deadline && !deadline.signal.aborted) {
        try {
          const code = await deadline.run(() => provider.request({ method: "eth_getCode", params: [address!, "latest"] }));
          isContract = typeof code === "string" && code !== "0x";
        } catch { /* Diagnostics are optional. */ }
      }
      hint = isContract
        ? '<p class="dim">This is a smart contract wallet. The facilitator may not support its signature format; try a regular EOA wallet.</p>'
        : '<p class="dim">Check the wallet and the server error before retrying. If this persists, report it on <a href="https://github.com/tevfikefeaydin/agenttoll/issues">GitHub</a>.</p>';
    }
    hint += '<p class="dim">Nothing was charged.</p>';
    show('<span class="bad">' + esc(friendly) + '</span>' + hint, "err");
    return { status: "failed", authorizationPossible: false };
  } finally { deadline?.close(); }
}

(window as unknown as { agentTollPay?: typeof pay }).agentTollPay = pay;
