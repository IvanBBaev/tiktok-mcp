/**
 * Like Date.parse, but reject days that roll into the next month. Compare the
 * written day independently of its offset, which may change the UTC date.
 * Callers can impose stricter time and zone syntax.
 */
export function parseCalendarInstant(value: string): number {
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return Number.NaN;
  const midnight = new Date(day + 'T00:00:00Z');
  if (Number.isNaN(midnight.getTime()) || midnight.toISOString().slice(0, 10) !== day)
    return Number.NaN;
  return Date.parse(value);
}
