/** POSIX single-quote `value` for a shell command line (empty string → `''`). */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}
