import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const endpoint = 'https://agenttoll.app/api/stats';
const counts = ['tollsCollected', 'uniquePayers', 'externalPayers', 'externalTolls'];
const amounts = ['revenueUsdc', 'externalRevenueUsdc'];
const maxResponseBytes = 64 * 1024;

function requireValid(condition) {
  if (!condition) throw new Error('Invalid, incomplete or regressing public stats');
}

function timestamp(value) {
  requireValid(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10)));
  return Date.parse(value);
}

function totals(value) {
  requireValid(value?.network === 'base');
  for (const key of counts) requireValid(Number.isSafeInteger(value[key]) && value[key] >= 0);
  for (const key of amounts) {
    const amount = value[key];
    requireValid(Number.isFinite(amount));
    const units = Math.round(amount * 1e6);
    requireValid(Number.isSafeInteger(units) && units >= 0 && units / 1e6 === amount);
  }
  const { tollsCollected, revenueUsdc, uniquePayers, externalPayers, externalTolls,
    externalRevenueUsdc, firstTollAt, lastTollAt, at } = value;
  requireValid(uniquePayers > 0 && uniquePayers <= tollsCollected && revenueUsdc > 0 &&
    externalPayers <= uniquePayers && externalPayers <= externalTolls &&
    externalTolls <= tollsCollected && externalRevenueUsdc <= revenueUsdc &&
    uniquePayers - externalPayers <= tollsCollected - externalTolls &&
    (externalTolls === tollsCollected) === (externalPayers === uniquePayers) &&
    (externalTolls === tollsCollected) === (externalRevenueUsdc === revenueUsdc) &&
    (externalTolls === 0) === (externalPayers === 0) &&
    (externalTolls === 0) === (externalRevenueUsdc === 0) &&
    timestamp(firstTollAt) <= timestamp(lastTollAt) && timestamp(lastTollAt) <= timestamp(at));
  return { schemaVersion: 2, network: 'base', tollsCollected, revenueUsdc, uniquePayers,
    externalPayers, externalTolls, externalRevenueUsdc, firstTollAt, lastTollAt, at };
}

export function projectStats(input, previous) {
  requireValid(input?.truncated === false && (!Object.hasOwn(input, 'partial') || input.partial === false));
  const next = totals(input);
  const old = totals(previous);
  requireValid(previous.schemaVersion === 2 && Object.keys(previous).length === Object.keys(old).length);
  for (const key of [...counts, ...amounts]) requireValid(next[key] >= old[key]);
  requireValid(timestamp(next.firstTollAt) <= timestamp(old.firstTollAt) &&
    timestamp(next.lastTollAt) >= timestamp(old.lastTollAt) && timestamp(next.at) >= timestamp(old.at));
  return next;
}

function parse(bytes) {
  const json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  // Reject duplicate keys, including escaped aliases of completeness flags.
  let keys = 0;
  const result = JSON.parse(json, (_, value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) keys += Object.keys(value).length;
    return value;
  });
  for (const [token] of json.matchAll(/"(?:[^"\\]|\\.)*"\s*:?/g)) {
    if (token.endsWith(':')) keys--;
  }
  requireValid(keys === 0);
  return result;
}

export async function captureStats(file = 'data/stats.json', request = fetch) {
  try {
    const old = parse(await readFile(file));
    const response = await request(endpoint, {
      credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000),
      headers: { Accept: 'application/json' },
    });
    requireValid(response.status === 200 && !response.redirected &&
      (!response.url || response.url === endpoint) &&
      /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type')));
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      requireValid(size <= maxResponseBytes);
      chunks.push(chunk);
    }
    const input = parse(Buffer.concat(chunks));
    const snapshot = projectStats(input, old);
    const temporary = file + '.' + randomUUID();
    await writeFile(temporary, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
    try {
      await rename(temporary, file);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  } catch {
    // Neither parser diagnostics nor transport errors are safe for CI logs.
    throw new Error('Public stats capture failed');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  captureStats().catch(() => {
    console.error('Public stats capture failed');
    process.exitCode = 1;
  });
}
