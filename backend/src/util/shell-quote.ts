/** Quote a value using the POSIX sh single-quote form. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
