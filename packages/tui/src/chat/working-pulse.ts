import { formatDuration } from "@oh-my-pi/pi-utils";
import { Text } from "../components/text";
import { elapsed, node, span, text } from "../native/describe";
import type { DescribeContext, NativeNode } from "../native/node";
import { isNativeRendering } from "../native/state";
import { theme } from "../theme";
import type { TUI } from "../tui";
import { pulseFrameDelay, THINKING_DOTS_FRAMES } from "./assistant-message";

/**
 * The hidden-activity pulse under the transcript during a turn with tool
 * activity hidden (Ctrl+O `hidden`) while no tool card takes its place (see
 * `RunningToolLineComponent`): a hidden turn always reads as thinking or a
 * tool. It looks exactly like the hidden-thinking "Thinking" pulse (same
 * starburst, cadence and colors); the label names a running tool whose card
 * can't be shown, else "Thinking". The dim clock keeps running across label
 * changes. The owner disposes it when the work ends, so nothing is left in the
 * transcript.
 */
export class WorkingPulseComponent extends Text {
	#ui: TUI;
	#label: string;
	readonly #startedAt: number;
	#frame = 0;
	#timer: NodeJS.Timeout | undefined;
	#native: { label: string; node: NativeNode } | undefined;
	#rows: { line: readonly string[]; rows: readonly string[] } | undefined;

	constructor(ui: TUI, label: string, startedAt = Date.now()) {
		super("", 0, 0);
		this.#ui = ui;
		this.#label = label;
		this.#startedAt = startedAt;
		this.setText(this.#line());
		this.#schedule();
	}

	/** Unchanged labels leave the frame alone. */
	setLabel(label: string): void {
		if (label === this.#label) return;
		this.#label = label;
		if (this.setText(this.#line())) this.#ui.requestRender();
	}

	dispose(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	/**
	 * The pulse sits under the transcript rather than inside it, so it draws the
	 * blank row the transcript puts between blocks itself, the gap above the
	 * Thinking pulse.
	 */
	override render(width: number): readonly string[] {
		const line = super.render(width);
		if (this.#rows?.line !== line) this.#rows = { line, rows: ["", ...line] };
		return this.#rows.rows;
	}

	/** The terminal clocks the starburst and elapsed counter itself. */
	override describe(_cx: DescribeContext): NativeNode {
		if (this.#native?.label !== this.#label) {
			this.#native = {
				label: this.#label,
				node: node(
					"row",
					{ gap: "sm", role: "omp.working.live" },
					[
						node("spinner", { style: "starburst", tone: "accent", role: "omp.working.spin" }),
						text([span(this.#label, "muted")]),
						elapsed(Date.now() - this.#startedAt),
					],
					"working",
				),
			};
		}
		return this.#native.node;
	}

	#line(): string {
		const glyph = THINKING_DOTS_FRAMES[this.#frame % THINKING_DOTS_FRAMES.length] ?? "…";
		const took = formatDuration(Math.max(1000, Date.now() - this.#startedAt)).replace(/\.\ds$/, "s");
		return `${theme.fg("thinkingText", glyph)}${theme.fg("muted", ` ${this.#label}`)}  ${theme.fg("dim", took)}`;
	}

	#schedule(): void {
		if (isNativeRendering()) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#frame = (this.#frame + 1) % THINKING_DOTS_FRAMES.length;
			if (this.setText(this.#line())) this.#ui.requestRender();
			this.#schedule();
		}, pulseFrameDelay(this.#frame));
		this.#timer.unref?.();
	}
}
