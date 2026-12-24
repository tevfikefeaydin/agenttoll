/**
 * Decides whether a failed scheduled run turns red. GitHub mails the owner for
 * every red run, so a failure that repairs itself tomorrow should not be red,
 * and one long outage should not be red every day.
 *
 *   attention  someone has to act (declined payment, bad configuration, an
 *              unexpected answer): red at once
 *   temporary  network, rate-limit or server trouble: red when the job has gone
 *              TOLERATE_DAYS without a success
 *
 * A problem that was already reported is repeated weekly, not daily. A run that
 * stays green still shows the failed step, a warning and a summary. Whatever this
 * script cannot establish counts in favour of turning red.
 *
 * The failed step provides FAILURE and SINCE (see automation-result.mjs).
 */
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DAY = 86_400_000;
const REPEAT_DAYS = 7;
const daysBetween = (from, to) => Math.floor(to / DAY) - Math.floor(from / DAY);
const day = time => new Date(time).toISOString().slice(0, 10);

/** Times are milliseconds. An unknown one is NaN and fails every comparison, which ends in an alert. */
export function decide({ failure, tolerateDays, now, lastSuccess, lastAlert }) {
  if (failure === 'temporary' && daysBetween(lastSuccess, now) < tolerateDays) return 'wait';
  if (lastAlert > lastSuccess && daysBetween(lastAlert, now) < REPEAT_DAYS) return 'reported';
  return 'alert';
}

/** When a scheduled run of this workflow last turned red; that is when the last mail went out. */
async function lastRedRun() {
  const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_WORKFLOW_REF: ref, GITHUB_TOKEN: token } = process.env;
  const workflow = path.basename(ref.split('@')[0]);
  const response = await fetch(`${api}/repos/${repository}/actions/workflows/${workflow}/runs?event=schedule&status=failure&per_page=1`, {
    headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}` },
    redirect: 'error', signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return Date.parse((await response.json()).workflow_runs[0]?.created_at);
}

async function main() {
  const failure = process.env.FAILURE === 'temporary' ? 'temporary' : 'attention';
  const tolerateDays = Number(process.env.TOLERATE_DAYS);
  const lastSuccess = Date.parse(process.env.SINCE);
  const lastAlert = await lastRedRun().catch(error => {
    console.log(`Earlier alerts are unknown (${error.message}).`);
    return NaN;
  });
  const decision = decide({ failure, tolerateDays, now: Date.now(), lastSuccess, lastAlert });

  const message = [
    Number.isFinite(lastSuccess) ? `Last success: ${day(lastSuccess)}.` : 'The last success is unknown.',
    failure === 'temporary' ? 'This looks temporary: network, rate limit or server.' : 'Someone needs to look at the failed step above.',
    { wait: `The next scheduled run tries again; ${tolerateDays} days without a success turn this red.`,
      reported: `Already reported on ${day(lastAlert || 0)}; repeated after ${REPEAT_DAYS} days.`,
      alert: `If it continues, the next reminder follows in ${REPEAT_DAYS} days.` }[decision],
  ].join(' ');
  console.log(`::${decision === 'alert' ? 'error' : 'warning'} title=${process.env.GITHUB_WORKFLOW} failed::${message}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  if (decision === 'alert') process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
