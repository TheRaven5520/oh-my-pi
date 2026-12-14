import { describe, expect, it } from "bun:test";
import {
	type HistoryBatch,
	type TerminalFramePlan,
	type TerminalFrameProvider,
	TUI,
	type ViewportSize,
} from "@oh-my-pi/pi-tui";
import { withoutTerminalMultiplexer } from "./terminal-multiplexer-environment";
import { VirtualTerminal } from "./virtual-terminal";

/** Ordered ledger provider: appends unaccepted rows, or offers the whole ledger after beginHistoryReplay. */
class LedgerProvider implements TerminalFrameProvider {
	ledger: string[];
	viewport: string[];
	#accepted = 0;
	#nextId = 1;
	#offered: { batch: HistoryBatch; end: number } | undefined;
	#replay = false;

	constructor(ledger: string[], viewport: string[]) {
		this.ledger = ledger;
		this.viewport = viewport;
	}

	renderFrame(_size: ViewportSize): TerminalFramePlan {
		if (this.#offered === undefined) {
			if (this.#replay) {
				this.#replay = false;
				const batch: HistoryBatch = { id: this.#nextId++, rows: this.ledger.slice(), kind: "replay" };
				this.#offered = { batch, end: this.ledger.length };
			} else if (this.#accepted < this.ledger.length) {
				const batch: HistoryBatch = { id: this.#nextId++, rows: this.ledger.slice(this.#accepted) };
				this.#offered = { batch, end: this.ledger.length };
			}
		}
		return { history: this.#offered?.batch, viewport: this.viewport };
	}

	renderResizeFrame(): readonly string[] {
		return this.viewport;
	}

	acknowledgeHistory(id: number): void {
		if (this.#offered?.batch.id !== id) return;
		this.#accepted = this.#offered.end;
		this.#offered = undefined;
	}

	beginHistoryReplay(): void {
		this.#replay = true;
	}
}

class RecordingTerminal extends VirtualTerminal {
	readonly writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

const scheduler = {
	now: () => 0,
	scheduleImmediate(callback: () => void) {
		callback();
		return { cancel() {} };
	},
	scheduleRender(callback: () => void) {
		callback();
		return { cancel() {} };
	},
};

const rows = (count: number, from = 0) => Array.from({ length: count }, (_, index) => `row ${from + index}`);
const plain = (terminal: VirtualTerminal) => terminal.getScrollBuffer().map(row => row.trimEnd());
const CLEAR_SCROLLBACK = "\x1b[3J";

function setup(ledger: string[]) {
	const terminal = new RecordingTerminal(24, 10);
	const provider = new LedgerProvider(ledger, ["live", "editor"]);
	const tui = new TUI(terminal, undefined, { renderScheduler: scheduler });
	tui.setFrameProvider(provider);
	tui.requestRender(true);
	terminal.writes.length = 0;
	return { terminal, provider, tui };
}

describe("TUI.refreshHistory", () => {
	withoutTerminalMultiplexer();

	it("rewrites only the screen when an on-screen block grows", () => {
		const { terminal, provider, tui } = setup(rows(30));
		// Expand "row 27" (on screen) into six rows.
		provider.ledger = [...rows(27), "open 0", "open 1", "open 2", "open 3", "open 4", "open 5", ...rows(2, 28)];
		tui.refreshHistory();

		expect(terminal.writes.join("")).not.toContain(CLEAR_SCROLLBACK);
		expect(terminal.writes.join("")).not.toContain("editor");
		expect(terminal.writes.join("")).not.toContain("row 28");
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		tui.stop();
	});

	it("refills a shortened screen from the ledger and never pushes the refill into scrollback", () => {
		const { terminal, provider, tui } = setup(rows(30));
		// Collapse rows 25-28 (on screen) into one summary row.
		provider.ledger = [...rows(25), "summary", "row 29"];
		tui.refreshHistory();

		const written = terminal.writes.join("");
		expect(written).not.toContain(CLEAR_SCROLLBACK);
		expect(written).not.toContain("editor");
		expect(written).not.toContain("row 24");
		// The input stays docked at the bottom with ledger rows above it, no gap.
		expect(terminal.getViewport().map(row => row.trimEnd())).toEqual([
			...provider.ledger.slice(-8),
			"live",
			"editor",
		]);

		// Later history pushes must delete the refilled copies rather than
		// scroll them into native scrollback a second time.
		provider.ledger = [...provider.ledger, ...rows(5, 100)];
		tui.requestRender();
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		tui.stop();
	});

	it("deletes refilled rows on stop so shell output never scrolls them into scrollback", () => {
		const { terminal, provider, tui } = setup(rows(30));
		provider.ledger = [...rows(25), "summary", "row 29"];
		tui.refreshHistory();
		tui.stop();
		// The shell prompt and its output scroll whatever stays on screen.
		terminal.write("\r\n".repeat(12));
		const stored = plain(terminal).filter(row => row !== "");
		expect(stored.slice(0, provider.ledger.length)).toEqual(provider.ledger);
		expect(new Set(stored).size).toBe(stored.length);
	});

	it("falls back to a destructive replay when a changed row is already in scrollback", () => {
		const { terminal, provider, tui } = setup(rows(30));
		provider.ledger = [...rows(3), "changed", ...rows(26, 4)];
		tui.refreshHistory();

		expect(terminal.writes.join("")).toContain(CLEAR_SCROLLBACK);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		tui.stop();
	});

	it("falls back after a width change made the scrollback correspondence unknown", () => {
		const { terminal, provider, tui } = setup(rows(30));
		terminal.resize(30, 10);
		tui.requestRender();
		terminal.writes.length = 0;
		provider.ledger = [...rows(29), "changed"];
		tui.refreshHistory();

		expect(terminal.writes.join("")).toContain(CLEAR_SCROLLBACK);
		tui.stop();
	});
});
