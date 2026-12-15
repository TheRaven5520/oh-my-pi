import { describe, expect, it } from "bun:test";
import {
	type HistoryBatch,
	type ProgressiveHistoryReplay,
	type TerminalFramePlan,
	type TerminalFrameProvider,
	TUI,
	type ViewportSize,
} from "@oh-my-pi/pi-tui";
import { withoutTerminalMultiplexer } from "./terminal-multiplexer-environment";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { VirtualTerminal } from "./virtual-terminal";

/** Ordered ledger provider with an end-first replay that renders `pieceRows` rows per call. */
class LedgerProvider implements TerminalFrameProvider {
	ledger: string[];
	viewport: string[];
	browsing = false;
	pieceRows = 3;
	/** Rows each replay handed out, in call order: the tail first, then top-down pieces. */
	calls: string[] = [];
	completed = 0;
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

	/** A presentation change: the same committed blocks render as `ledger`. */
	present(ledger: string[]): void {
		this.ledger = ledger;
		this.#accepted = ledger.length;
	}

	isViewportBrowsing(): boolean {
		return this.browsing;
	}

	beginProgressiveHistoryReplay(_width: number, tailRows: number): ProgressiveHistoryReplay | undefined {
		if (this.#offered !== undefined || this.browsing) return undefined;
		this.#replay = false;
		const ledger = this.ledger.slice();
		this.#accepted = ledger.length;
		const split = Math.max(0, ledger.length - tailRows);
		const tail = ledger.slice(split);
		this.calls.push(`tail:${tail.length}`);
		let position = 0;
		return {
			tail: { rows: tail },
			next: () => {
				const rows = ledger.slice(position, Math.min(split, position + this.pieceRows));
				position += rows.length;
				this.calls.push(`piece:${rows.length}`);
				return { rows, done: position >= split };
			},
			complete: () => {
				this.completed++;
			},
		};
	}
}

class RecordingTerminal extends VirtualTerminal {
	readonly writes: string[] = [];
	/** Bytes the terminal has yet to drain; owed scrollback waits for a shallow queue. */
	backlog = 0;

	measureOutputBacklog(): number {
		return this.backlog;
	}

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}
}

const rows = (count: number, prefix = "row") => Array.from({ length: count }, (_, index) => `${prefix} ${index}`);
const plain = (terminal: VirtualTerminal) => terminal.getScrollBuffer().map(row => row.trimEnd());
const screen = (terminal: VirtualTerminal) => terminal.getViewport().map(row => row.trimEnd());
const CLEAR_SCROLLBACK = "\x1b[3J";

async function setup(ledger: string[], synchronized = true) {
	const terminal = new RecordingTerminal(24, 10);
	const provider = new LedgerProvider(ledger, ["live", "editor"]);
	const scheduler = new VirtualRenderScheduler();
	// Owed pieces stay unseen only inside synchronized frames.
	const previous = Bun.env.PI_TUI_SYNC_OUTPUT;
	Bun.env.PI_TUI_SYNC_OUTPUT = synchronized ? "1" : "0";
	const tui = new TUI(terminal, undefined, { renderScheduler: scheduler });
	if (previous === undefined) delete Bun.env.PI_TUI_SYNC_OUTPUT;
	else Bun.env.PI_TUI_SYNC_OUTPUT = previous;
	tui.setFrameProvider(provider);
	tui.requestRender(true);
	await scheduler.settle(terminal);
	terminal.writes.length = 0;
	return { terminal, provider, tui, scheduler };
}

describe("TUI.refreshHistoryProgressive", () => {
	withoutTerminalMultiplexer();

	it("repaints the screen from the ledger end, then writes scrollback equal to a full replay", async () => {
		const { terminal, provider, tui, scheduler } = await setup(rows(40));
		provider.present(rows(60, "expanded"));
		tui.refreshHistoryProgressive();

		// The same frame shows the new end of history; scrollback is untouched.
		expect(screen(terminal)).toEqual([...provider.ledger.slice(-8), "live", "editor"]);
		expect(terminal.writes.join("")).not.toContain(CLEAR_SCROLLBACK);
		expect(plain(terminal).slice(0, 3)).toEqual(rows(3));
		expect(provider.calls).toEqual(["tail:10"]);

		await scheduler.settle(terminal, 1000);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		expect(screen(terminal)).toEqual([...provider.ledger.slice(-8), "live", "editor"]);
		expect(provider.completed).toBe(1);
		// One piece per step: input runs between them.
		expect(provider.calls.filter(call => call.startsWith("piece")).length).toBeGreaterThan(5);
		tui.stop();
	});

	it("cancels owed steps when called again and finishes in the newest presentation", async () => {
		const { terminal, provider, tui, scheduler } = await setup(rows(40));
		terminal.backlog = 1 << 20;
		provider.present(rows(60, "verbose"));
		tui.refreshHistoryProgressive();
		// A deep output queue holds the rendered piece back.
		await scheduler.advance(terminal, 20);
		expect(terminal.writes.join("")).not.toContain(CLEAR_SCROLLBACK);
		expect(provider.calls[0]).toBe("tail:10");
		expect(provider.calls.length).toBeGreaterThan(1);
		provider.calls = [];
		provider.present(rows(30, "hidden"));
		tui.refreshHistoryProgressive();
		expect(screen(terminal)).toEqual([...provider.ledger.slice(-8), "live", "editor"]);
		terminal.backlog = 0;
		await scheduler.settle(terminal, 1000);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		// Nothing more was asked of the cancelled replay.
		expect(provider.calls[0]).toBe("tail:10");
		expect(provider.calls.length).toBe(1 + Math.ceil(20 / 3));
		expect(provider.completed).toBe(1);
		tui.stop();
	});

	it("restarts from the ledger end when a history append lands, instead of writing everything owed at once", async () => {
		const { terminal, provider, tui, scheduler } = await setup(rows(40));
		terminal.backlog = 1 << 20;
		provider.present(rows(60, "expanded"));
		tui.refreshHistoryProgressive();
		await scheduler.advance(terminal, 20);
		provider.calls = [];
		provider.ledger = [...provider.ledger, "appended 0", "appended 1"];
		tui.requestRender();
		await scheduler.advance(terminal, 20);
		// No piece of the dropped replay ran to catch up; a new one began at the end.
		expect(provider.calls[0]).toBe("tail:10");
		expect(screen(terminal)).toEqual([...provider.ledger.slice(-8), "live", "editor"]);
		terminal.backlog = 0;
		await scheduler.settle(terminal, 1000);
		expect(provider.completed).toBe(1);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		tui.stop();
	});

	it("finishes owed scrollback on stop", async () => {
		const { terminal, provider, tui } = await setup(rows(40));
		provider.present(rows(60, "expanded"));
		tui.refreshHistoryProgressive();
		tui.stop();
		expect(provider.completed).toBe(1);
		expect(plain(terminal).slice(0, provider.ledger.length)).toEqual(provider.ledger);
	});

	it("keeps the atomic replay when the whole ledger fits on the screen", async () => {
		const { terminal, provider, tui } = await setup(rows(4));
		provider.present(rows(5, "expanded"));
		tui.refreshHistoryProgressive();
		expect(provider.completed).toBe(0);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor", "", "", ""]);
		tui.stop();
	});

	it("keeps the atomic replay without synchronized output", async () => {
		const { terminal, provider, tui } = await setup(rows(40), false);
		provider.present(rows(60, "expanded"));
		tui.refreshHistoryProgressive();
		expect(provider.calls).toEqual([]);
		expect(terminal.writes.join("")).toContain(CLEAR_SCROLLBACK);
		expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
		tui.stop();
	});

	it("leaves a browsing provider to replay the change when browsing ends", async () => {
		const { terminal, provider, tui } = await setup(rows(40));
		provider.browsing = true;
		provider.present(rows(60, "expanded"));
		tui.refreshHistoryProgressive();
		expect(terminal.writes.join("")).not.toContain(CLEAR_SCROLLBACK);
		expect(plain(terminal).slice(0, 3)).toEqual(rows(3));
		tui.stop();
	});

	it("under tmux, writes a piece only after the output queue stayed empty for a step", async () => {
		const { terminal, provider, tui, scheduler } = await setup(rows(40));
		Bun.env.TMUX = "/tmp/tmux-test/default,1,0";
		try {
			const backlog: number[] = [];
			terminal.measureOutputBacklog = () => {
				backlog.push(terminal.writes.length);
				return terminal.backlog;
			};
			provider.present(rows(60, "expanded"));
			tui.refreshHistoryProgressive();
			const screenWrites = terminal.writes.length;
			await scheduler.settle(terminal, 1000);
			// The first step only sees an empty queue; tmux must read and redraw before
			// the next piece, so nothing is written until the following empty step.
			expect(backlog[0]).toBe(screenWrites);
			expect(backlog[1]).toBe(screenWrites);
			expect(terminal.writes.length).toBeGreaterThan(screenWrites);
			// A reading after a write is never itself followed by a write.
			for (let index = 1; index + 1 < backlog.length; index++) {
				if (backlog[index]! > backlog[index - 1]!) expect(backlog[index + 1]).toBe(backlog[index]);
			}
			expect(plain(terminal)).toEqual([...provider.ledger, "live", "editor"]);
			expect(provider.completed).toBe(1);
		} finally {
			delete Bun.env.TMUX;
			tui.stop();
		}
	});
});
