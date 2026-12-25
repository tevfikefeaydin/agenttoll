/** One plain wording for failed price checks, shared by every page and the payment step. */
export function requestProblem(error: unknown, timedOut = false): string {
  const { name = '', message = '' } = (error ?? {}) as Partial<Error>;
  if (timedOut || /^(?:Timeout|Abort)Error$/.test(name) || /timed out/i.test(message)) return 'The request timed out.';
  // fetch reports a lost connection as a bare TypeError.
  if (name === 'TypeError') return 'The server could not be reached. Check your internet connection.';
  const status = Number(/received HTTP (\d{3})/.exec(message)?.[1]);
  if (status === 429) return 'Too many requests from this connection. Wait a minute, then try again.';
  if (status >= 500) return `The service is temporarily unavailable (HTTP ${status}). Try again in a few minutes.`;
  if (status) return `The server did not return a price (HTTP ${status}).`;
  return message || 'The request did not complete.';
}
