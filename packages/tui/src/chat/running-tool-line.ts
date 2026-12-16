import type { ShownToolCard } from "../chrome/tool-activity";
import { SPINNER_ADVANCE_MS } from "../components/loader";
import type { DescribeContext, NativeNode } from "../native/node";
import { isNativeRendering } from "../native/state";
import type { Component, TUI } from "../tui";

/**
 * Takes the hidden-activity pulse's place while a turn runs with tool activity hidden
 * (Ctrl+O `hidden`): the running call, or between calls the run's newest
 * call, drawn exactly as the `claude` state draws its card, head row plus
 * `└─` output rows. The card's spinner and clock move on their own, so it
 * repaints at the spinner's cadence. The owner disposes it when the run ends
 * or the model streams visible thinking, so nothing is left in the transcript.
 */
export class RunningToolLineComponent implements Component {
	#ui: TUI;
	#card: ShownToolCard;
	#timer: NodeJS.Timeout | undefined;
	#rows: { card: readonly string[]; rows: readonly string[] } | undefined;

	constructor(ui: TUI, card: ShownToolCard) {
		this.#ui = ui;
		this.#card = card;
		if (!isNativeRendering()) {
			this.#timer = setInterval(() => this.#ui.requestRender(), SPINNER_ADVANCE_MS);
			this.#timer.unref?.();
		}
	}

	setCard(card: ShownToolCard): void {
		if (card === this.#card) return;
		this.#card = card;
		this.#ui.requestRender();
	}

	dispose(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** Like the pulse it replaces, it draws the transcript's block gap above itself. */
	render(width: number): readonly string[] {
		const card = this.#card.renderShown(width);
		if (card.length === 0) return card;
		if (this.#rows?.card !== card) this.#rows = { card, rows: ["", ...card] };
		return this.#rows.rows;
	}

	describe(cx: DescribeContext): NativeNode {
		return this.#card.describeShown(cx);
	}
}
