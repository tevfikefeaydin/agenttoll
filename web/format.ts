const UNKNOWN = 'Not available';
const usd = (value: number, options: Intl.NumberFormatOptions) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD', ...options });

/** Amounts too small for their format say so; a reported value never reads as zero. */
export const formatNumber = (value: number | null) => value === null ? UNKNOWN :
  value > 0 && value < 0.000001 ? 'Under 0.000001' : value.toLocaleString('en-US', { maximumFractionDigits: 6 });
export const formatUsd = (value: number | null) => value === null ? UNKNOWN :
  value > 0 && value < 0.01 ? 'Under $0.01' : usd(value, { maximumFractionDigits: 2 });
/** Most new tokens cost far less than a cent, so keep four significant digits below one dollar. */
export function formatPrice(value: number | null): string {
  if (value === null) return UNKNOWN;
  return value > 0 && value < 0.99995 ? usd(value, { minimumSignificantDigits: value < 0.1 ? 1 : 2, maximumSignificantDigits: 4 }) : formatUsd(value);
}
