import { sanitizeDisplayText } from "../overlays/extensions/display-text";
import { wrapTextWithAnsi } from "../utils";
import type { Component } from "../tui";
import { theme } from "../theme";

/** Rows of the latest thinking shown under the hidden Thinking pulse. */
export const THINKING_PREVIEW_ROWS = 3;

const INDENT = "  ";

/**
 * Live peek at hidden thinking (`hideThinkingBlock`): the last
 * {@link THINKING_PREVIEW_ROWS} wrapped rows of the thought the model is
 * streaming now, dim and italic under the Thinking pulse. Rows scroll up as
 * new ones arrive, so the newest line is always the bottom one. The owner
 * removes it as soon as the model moves on to a tool call or reply text.
 */
export class ThinkingPreviewComponent implements Component {
	#text = "";
	#cache: { width: number; text: string; rows: readonly string[] } | undefined;

	/** True when the visible text changed. */
	setText(text: string): boolean {
		if (text === this.#text) return false;
		this.#text = text;
		this.#cache = undefined;
		return true;
	}

	invalidate(): void {
		this.#cache = undefined;
	}

	render(width: number): readonly string[] {
		if (this.#cache?.width === width && this.#cache.text === this.#text) return this.#cache.rows;
		const inner = Math.max(1, width - INDENT.length);
		const wrapped: string[] = [];
		// Provider text: strip every terminal control (CSI, OSC, C0/C1) so a hostile
		// thought can't move the cursor or erase the screen, then wrap.
		for (const line of sanitizeDisplayText(this.#text).split("\n")) {
			if (!line.trim()) continue;
			wrapped.push(...wrapTextWithAnsi(line.trimEnd(), inner));
		}
		const rows = wrapped
			.slice(-THINKING_PREVIEW_ROWS)
			.map(row => `${INDENT}${theme.italic(theme.fg("thinkingText", row))}`);
		this.#cache = { width, text: this.#text, rows };
		return rows;
	}
}
