/**
 * Replace `line.slice(start, cursorCol)` with `insert` and park the cursor after
 * it. `start` follows `String.prototype.slice` semantics, so callers keep their
 * own clamping.
 */
export function replaceTokenBeforeCursor(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	start: number,
	insert: string,
): { lines: string[]; cursorLine: number; cursorCol: number } {
	const currentLine = lines[cursorLine] ?? "";
	const before = currentLine.slice(0, start);
	const newLines = [...lines];
	newLines[cursorLine] = before + insert + currentLine.slice(cursorCol);
	return { lines: newLines, cursorLine, cursorCol: before.length + insert.length };
}
