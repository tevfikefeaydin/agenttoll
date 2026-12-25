import assert from 'node:assert/strict';
import test from 'node:test';
import { requestProblem } from '../web/request-problem.js';

test('failed price checks use plain wording that says what to do next', () => {
  for (const [error, expected, timedOut] of [
    [new TypeError('Failed to fetch'), 'The server could not be reached. Check your internet connection.'],
    [new TypeError('Load failed'), 'The server could not be reached. Check your internet connection.'],
    [new DOMException('signal timed out', 'TimeoutError'), 'The request timed out.'],
    [new DOMException('This operation was aborted', 'AbortError'), 'The request timed out.'],
    [new Error('Payment timed out; inspect the payment budget before retrying.'), 'The request timed out.'],
    [new TypeError('Failed to fetch'), 'The request timed out.', true],
    [new Error('Expected a payment quote, received HTTP 429.'), 'Too many requests from this connection. Wait a minute, then try again.'],
    [new Error('Expected a payment quote, received HTTP 502.'), 'The service is temporarily unavailable (HTTP 502). Try again in a few minutes.'],
    [new Error('Expected a payment quote, received HTTP 404.'), 'The server did not return a price (HTTP 404).'],
    [new Error('The displayed price has changed.'), 'The displayed price has changed.'],
    [undefined, 'The request did not complete.'],
  ] as [unknown, string, boolean?][]) assert.equal(requestProblem(error, timedOut), expected);
});
