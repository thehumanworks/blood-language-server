/** Limit encoded text, including JSON escaping, without splitting Unicode scalars. */
export function clipJsonText(text: string, maxBytes: number): string {
  text = text.toWellFormed();
  const bytes = (value: string) => Buffer.byteLength(JSON.stringify(value));
  if (text.length <= maxBytes && bytes(text) <= maxBytes) return text;
  let low = 0;
  let high = Math.min(text.length, maxBytes);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (bytes(`${text.slice(0, mid).toWellFormed()}…`) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low).toWellFormed()}…`;
}
