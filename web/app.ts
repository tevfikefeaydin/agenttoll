import type { pay } from "./demo.js";
import { requestProblem } from "./request-problem.js";

// Live toll counter, read straight from the chain via /api/stats.
fetch("/api/stats")
  .then((r) => r.json())
  .then((s) => {
    const el = document.getElementById("toll-counter");
    if (!el) return;
    // An error body (upstream indexer hiccup) has no tollsCollected — fall
    // back to the static line instead of leaving "reading the chain…" stuck.
    const count = (value: number) => Number.isSafeInteger(value) && value >= 0;
    if (!count(s.tollsCollected)) {
      el.textContent = "Onchain statistics temporarily unavailable";
      return;
    }
    const n = (v: number) => "<strong>" + v.toLocaleString("en-US") + "</strong>";
    // Both figures use the same scope. Transfers alone do not prove API sales.
    const external = count(s.externalPayers) && count(s.externalTolls);
    el.innerHTML = external
      ? n(s.externalPayers) + (s.externalPayers === 1 ? " external wallet · " : " external wallets · ") +
        n(s.externalTolls) + " qualifying transfers"
      : n(s.tollsCollected) + " qualifying USDC transfers";
    if (s.partial || s.truncated) el.innerHTML += " (partial)";
    el.title = external
      ? "Excludes known operator test wallets. Small USDC transfers are not authenticated API sales or unique people."
      : "Includes operator activity. Small USDC transfers are not authenticated API sales or unique people.";
  })
  .catch(() => {
    const el = document.getElementById("toll-counter");
    if (el) el.textContent = "Onchain statistics temporarily unavailable";
  });

// The price list is folded; open it for the links that promise prices.
const prices = document.getElementById("endpoint-prices") as HTMLDetailsElement | null;
if (prices) {
  if (location.hash === "#endpoints") prices.open = true;
  document.querySelectorAll('a[href="#endpoints"]').forEach((link) => link.addEventListener("click", () => { prices.open = true; }));
}

// ---- live demo ----------------------------------------------------------
// Stage 1 (the quote) is a plain fetch, so it costs no extra bytes and works
// for every visitor. Stage 2 pulls the wallet bundle only when asked.
const ENDPOINT = "/api/base/fresh";
let displayedQuote: unknown;
let displayedRecipient: string | undefined;
let quoting = false;
let paying = false;
let authorizationPossible = false;
const demoOut = document.getElementById("demo-out");
const quoteBtn = document.getElementById("demo-quote") as HTMLButtonElement | null;
const payBtn = document.getElementById("demo-pay") as HTMLButtonElement | null;
const acknowledgeBtn = document.getElementById("demo-acknowledge") as HTMLButtonElement | null;

const esc = (s: unknown) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c] as string);

function show(html: string, tone = "quote") {
  if (!demoOut) return;
  demoOut.dataset.tone = tone;
  demoOut.innerHTML = html;
  demoOut.hidden = false;
}

function invalidateQuote() {
  displayedQuote = undefined;
  displayedRecipient = undefined;
  if (payBtn) payBtn.hidden = true;
}

function syncDemoControls() {
  if (quoteBtn) quoteBtn.disabled = quoting || paying || authorizationPossible;
  if (payBtn) payBtn.disabled = quoting || paying || authorizationPossible || !displayedQuote;
  if (acknowledgeBtn) {
    acknowledgeBtn.hidden = !authorizationPossible;
    acknowledgeBtn.disabled = quoting || paying;
  }
}

if (quoteBtn) {
  quoteBtn.addEventListener("click", async () => {
    if (quoting || paying || authorizationPossible) return;
    quoting = true;
    invalidateQuote();
    syncDemoControls();
    show('<span class="dim">Requesting ' + ENDPOINT + " …</span>", "wait");
    try {
      const res = await fetch(ENDPOINT, { signal: AbortSignal.timeout(10000), redirect: "error" });
      // x402 v2 puts the quote in the PAYMENT-REQUIRED header (base64 JSON);
      // the body is deliberately empty. Reading the body here is the v1 shape
      // and shows every visitor an error.
      let quote = null;
      try {
        const header = res.headers.get("payment-required");
        quote = header ? JSON.parse(atob(header)) : null;
      } catch {
        /* fall through to the error below */
      }
      const accept = quote?.accepts?.[0];
      if (res.status !== 402 || !accept) throw new Error(`Expected a payment quote, received HTTP ${res.status}.`);
      const identityResponse = await fetch("/.well-known/agent-card.json", { signal: AbortSignal.timeout(10000), redirect: "error" });
      if (!identityResponse.ok) throw new Error("Could not read the deployment payment configuration.");
      const identity = await identityResponse.json();
      const recipient = identity.identity?.payTo;
      if (typeof recipient !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(recipient) ||
          recipient.toLowerCase() !== String(accept.payTo).toLowerCase() ||
          identity.interfaces?.http?.payment?.network !== accept.network) {
        throw new Error("The quote recipient or network differs from the deployment configuration.");
      }
      displayedQuote = quote;
      displayedRecipient = recipient;
      const to = String(accept.payTo);
      const network =
        accept.network === "eip155:8453"
          ? "Base mainnet"
          : accept.network === "eip155:84532"
            ? "Base Sepolia"
            : accept.network;
      show(
        '<div class="line"><span class="tag warn">HTTP 402</span> Payment Required</div>' +
          '<div class="kv"><span>price</span><b>$' +
          (Number(accept.amount) / 1e6).toFixed(3) +
          " USDC</b></div>" +
          '<div class="kv"><span>network</span><b>' + esc(network) + "</b></div>" +
          '<div class="kv"><span>pay to</span><b>' +
          esc(to.slice(0, 10)) + "…" + esc(to.slice(-6)) +
          "</b></div>" +
          '<p class="dim">That is the whole protocol — a price your agent can read and pay on ' +
          "its own. Pay it below to get the data.</p>",
        "quote",
      );
      if (payBtn) payBtn.hidden = false;
    } catch (err) {
      show('<span class="bad">' + esc(requestProblem(err)) + "</span>" +
        '<p class="dim">No payment was requested. Press “Check fresh-pool price” to try again.</p>', "err");
    } finally {
      quoting = false;
      syncDemoControls();
    }
  });
}

if (payBtn) {
  const page = window as unknown as { agentTollPay?: typeof pay };
  let loading: Promise<void> | undefined;
  payBtn.addEventListener("click", async () => {
    if (quoting || paying || authorizationPossible || !displayedQuote || !displayedRecipient) return;
    const terms = { quote: displayedQuote, recipient: displayedRecipient };
    paying = true;
    invalidateQuote();
    syncDemoControls();
    let paymentInvoked = false;
    try {
      if (!page.agentTollPay) {
        show('<span class="dim">Loading the payment library…</span>', "wait");
        loading ??= new Promise<void>((resolve, reject) => {
          const s = document.createElement("script");
          s.src = "/demo.js";
          s.onload = () => resolve();
          s.onerror = () => { loading = undefined; s.remove(); reject(new Error("Could not load the payment library.")); };
          document.head.appendChild(s);
        });
        await loading;
      }
      if (typeof page.agentTollPay !== "function") throw new Error("The payment library could not be loaded. Get a new quote to try again.");
      paymentInvoked = true;
      const outcome = await page.agentTollPay(ENDPOINT, show, terms);
      if (outcome?.status === "failed") authorizationPossible = outcome.authorizationPossible !== false;
      else if (outcome?.status !== "delivered") throw new Error("The payment outcome could not be confirmed. Check your wallet and receipt before paying again.");
    } catch (err) {
      authorizationPossible = paymentInvoked;
      show('<span class="bad">' + esc((err as Error)?.message ?? "The payment did not complete.") + "</span>" +
        (paymentInvoked ? "" : '<p class="dim">Nothing was charged. Press “Check fresh-pool price” to try again.</p>'), "err");
    } finally {
      paying = false;
      syncDemoControls();
    }
  });
}

if (acknowledgeBtn) {
  acknowledgeBtn.addEventListener("click", () => {
    if (quoting || paying || !authorizationPossible) return;
    authorizationPossible = false;
    invalidateQuote();
    syncDemoControls();
    show('<p class="dim">Get a new quote when you are ready. A previous payment authorization may still be valid.</p>');
  });
}

syncDemoControls();

// The hero video is opt-in: the still is always painted first, and the 200 KB
// clip only loads on a wide screen, with motion allowed and a decent connection.
// Everyone else keeps the poster and downloads nothing extra.
const video = document.getElementById("hero-video") as HTMLVideoElement | null;
const still = document.getElementById("hero-still");
const { connection } = navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } };
const slow = /2g/.test(connection?.effectiveType ?? "");
const motionButton = document.getElementById("hero-motion");

if (
  video &&
  innerWidth >= 900 &&
  !connection?.saveData &&
  !slow &&
  !matchMedia("(prefers-reduced-motion: reduce)").matches
) {
  video.hidden = false;
  video.preload = "auto";
  video.addEventListener(
    "playing",
    () => {
      video.classList.add("ready");
      if (motionButton) { motionButton.hidden = false; motionButton.textContent = "Pause animation"; }
      // Drop the still once the clip is actually painting, to save memory.
      setTimeout(() => still && still.remove(), 900);
    },
    { once: true },
  );
  video.play().catch(() => {
    video.hidden = true; // autoplay refused — the poster stays
  });
}

if (video && motionButton) {
  motionButton.addEventListener("click", () => {
    if (!video.paused) { video.pause(); motionButton.textContent = "Play animation"; }
    else video.play().then(() => { motionButton.textContent = "Pause animation"; }).catch(() => { motionButton.textContent = "Play animation"; });
  });
  // Respect a preference change after the page has loaded, too.
  matchMedia("(prefers-reduced-motion: reduce)").addEventListener?.("change", event => {
    if (event.matches) { video.pause(); motionButton.textContent = "Play animation"; }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { video.pause(); motionButton.textContent = "Play animation"; }
  });
}
