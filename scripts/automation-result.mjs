// What an unattended run tells the workflow and the public. The baseline job
// uses this without installing or building anything, so import nothing here.
import { appendFileSync } from 'node:fs';

/**
 * Network, rate-limit and server trouble passes without anyone acting. A
 * declined payment, an unexpected answer or a bad configuration does not.
 */
export function isTemporary({ status, error } = {}) {
  if (status !== undefined) return status === 429 || status >= 500;
  // The payment client explains a lost connection in its own words and keeps the reason as the cause.
  for (let reason = error; reason; reason = reason.cause) {
    if (reason.name === 'TimeoutError' || (reason instanceof TypeError && /^(fetch failed|terminated)$/.test(reason.message)) ||
      (reason instanceof Error && reason.message.startsWith('Payment timed out'))) return true;
  }
  return false;
}

/**
 * End the process as failed and tell schedule-alert.mjs which kind of failure it
 * was, and since when the job has gone without a success (a time, if known).
 */
export function failRun(temporary, since) {
  process.exitCode = 1;
  if (!process.env.GITHUB_OUTPUT) return;
  const known = Number.isFinite(since) ? new Date(since).toISOString() : '';
  appendFileSync(process.env.GITHUB_OUTPUT, `failure=${temporary ? 'temporary' : 'attention'}\nsince=${known}\n`);
}

/** Display text may not carry a wallet address, a hash or an e-mail address into public files. */
export const isPublicText = value => typeof value === 'string' && !/(?:[a-f0-9]{40}|@)/i.test(value);
