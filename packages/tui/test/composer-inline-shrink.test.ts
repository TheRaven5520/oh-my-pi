import { beforeAll, describe, expect, it } from "bun:test";
import { COMPOSER_DEFAULTS, Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { type Component, Container, Text } from "@oh-my-pi/pi-tui";
import { AskDialogComponent } from "@oh-my-pi/pi-tui/overlays/ask-dialog";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { VirtualTerminal } from "./virtual-terminal";
import { withoutTerminalMultiplexer } from "./terminal-multiplexer-environment";

withoutTerminalMultiplexer();

const ROWS = 40;
const COLUMNS = 100;
const TRANSCRIPT_ROWS = 60;
const TRANSCRIPT_PREFIX = "Settled transcript row ";

/** Below-transcript chrome that inflates on demand, mimicking a confirmation dialog or a tall multi-line editor swapped in above the input. */
class InlineWidget implements Component {
	rows = 0;
	retireDisplacedTranscript = false;

	render(): readonly string[] {
		return Array.from({ length: this.rows }, (_, i) => `Live widget row ${i}`);
	}
}

interface Harness {
	terminal: VirtualTerminal;
	scheduler: VirtualRenderScheduler;
	composer: Composer;
	widget: InlineWidget;
	/** Turn-scoped chrome between transcript and editor (loader, todo/subagent HUDs). */
	hud: InlineWidget;
	editor: Container;
}

function makeHarness(
	columns = COLUMNS,
	rows = ROWS,
	transcriptRows = TRANSCRIPT_ROWS,
	terminal = new VirtualTerminal(columns, rows),
): Harness {
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: { ...COMPOSER_DEFAULTS, quiet: true },
	});
	const transcript = new TranscriptContainer();
	for (let i = 0; i < transcriptRows; i++) {
		const row = i;
		transcript.addChild({ render: () => [`${TRANSCRIPT_PREFIX}${row}`] });
	}
	const hud = new InlineWidget();
	const editor = new Container();
	const widget = new InlineWidget();
	editor.addChild(widget);
	editor.addChild(new Text("EDITOR", 0, 0));
	composer.setRuntimeChildren([transcript, hud, editor], { transient: [editor], browseDock: [editor] });
	composer.start({ playWelcomeIntro: false });
	return { terminal, scheduler, composer, widget, hud, editor };
}

/** Settle, grow the inline chrome, settle, shrink it back, settle. */
async function cycleWidget(h: Harness): Promise<void> {
	await h.scheduler.settle(h.terminal);
	h.widget.rows = 24;
	h.composer.ui.requestRender();
	await h.scheduler.settle(h.terminal);
	h.widget.rows = 0;
	h.composer.ui.requestRender();
	await h.scheduler.settle(h.terminal);
}

const transcriptIndices = (rows: readonly string[]): number[] =>
	rows.filter(row => row.startsWith(TRANSCRIPT_PREFIX)).map(row => Number(row.slice(TRANSCRIPT_PREFIX.length)));

/** Plain screen rows. */
const screenRows = (h: Harness): string[] => h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());

/** Transcript rows native scrollback holds, excluding the screen. */
function storedRows(h: Harness): number[] {
	const all = h.terminal.getScrollBuffer().map(row => Bun.stripANSI(row).trimEnd());
	return transcriptIndices(all.slice(0, all.length - h.terminal.rows));
}

/** The pinned editor sits on the bottom row with the end of history straight above it, no blank band. */
function expectHistoryAbovePinnedEditor(h: Harness): void {
	const screen = screenRows(h);
	expect(screen.findIndex(row => row.includes("EDITOR"))).toBe(screen.length - 1);
	expect(screen[0]!.startsWith(TRANSCRIPT_PREFIX)).toBe(true);
	for (let row = 1; row < screen.length - 1; row++) expect(screen[row - 1] === "" && screen[row] === "").toBe(false);
	const shown = transcriptIndices(screen);
	expect(shown).toEqual(Array.from({ length: shown.length }, (_, i) => TRANSCRIPT_ROWS - shown.length + i));
}

beforeAll(async () => {
	await initTheme();
});

describe("composer inline shrink (#11007)", () => {
	it("preserves response rows while reading and answering an ask at the reported 54x112 geometry", async () => {
		const h = makeHarness(112, 54);
		await h.scheduler.settle(h.terminal);
		let submitted = false;
		const dialog = new AskDialogComponent(
			[
				{
					id: "approve",
					question: "Approve this section and the complete design for writing the spec?",
					options: [{ label: "Approve" }, { label: "Revise" }],
				},
			],
			{
				onSubmit: () => {
					submitted = true;
					h.editor.clear();
					h.editor.addChild(new Text("EDITOR", 0, 0));
					h.composer.ui.requestRender();
				},
				onCancel: () => {},
				onPrompt: () => Promise.resolve(undefined),
			},
		);
		h.editor.clear();
		h.editor.addChild(dialog);
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		const visibleRows = (): number[] =>
			h.terminal
				.getScrollBuffer()
				.map(row => Bun.stripANSI(row).trimEnd())
				.filter(row => row.startsWith(TRANSCRIPT_PREFIX))
				.map(row => Number(row.slice(TRANSCRIPT_PREFIX.length)));
		expect(visibleRows()).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));
		dialog.handleInput("\r");
		await h.scheduler.settle(h.terminal);
		expect(submitted).toBe(true);
		// Every response row stays reachable: scrollback holds a prefix, and the
		// screen shows the rest above the pinned editor (copies, never stored twice).
		expectHistoryAbovePinnedEditor(h);
		const stored = storedRows(h);
		expect(stored).toEqual(Array.from({ length: stored.length }, (_, i) => i));
		expect(transcriptIndices(screenRows(h))[0]!).toBeLessThanOrEqual(stored.length);
		dialog.dispose();
		h.composer.stop();
	});

	it("leaves a short transcript top-anchored when an ask panel retires nothing", async () => {
		const h = makeHarness(COLUMNS, ROWS, 3);
		await h.scheduler.settle(h.terminal);
		h.widget.retireDisplacedTranscript = true;
		h.widget.rows = 6;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		const row = (needle: string): number =>
			h.terminal.getViewport().findIndex(line => Bun.stripANSI(line).trimEnd().startsWith(needle));
		expect(row(`${TRANSCRIPT_PREFIX}0`)).toBe(0);
		h.widget.rows = 0;
		h.widget.retireDisplacedTranscript = false;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		expect(row(`${TRANSCRIPT_PREFIX}0`)).toBe(0);
		expect(row("EDITOR")).toBeLessThan(ROWS - 1);
		h.composer.stop();
	});

	it("keeps settled transcript rows reachable while an inline ask panel is expanded (#12398)", async () => {
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);
		h.widget.retireDisplacedTranscript = true;
		h.widget.rows = 24;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);

		const indices = h.terminal
			.getScrollBuffer()
			.map(row => Bun.stripANSI(row).trimEnd())
			.filter(row => row.startsWith(TRANSCRIPT_PREFIX))
			.map(row => Number(row.slice(TRANSCRIPT_PREFIX.length)));
		// The ask panel can remain open indefinitely. Its growth must not hide
		// settled response rows from both the live screen and native scrollback.
		expect(indices).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));
		h.widget.rows = 0;
		h.widget.retireDisplacedTranscript = false;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		expectHistoryAbovePinnedEditor(h);
		const stored = storedRows(h);
		expect(stored).toEqual(Array.from({ length: stored.length }, (_, i) => i));
		// Later output pushes the screen's copies away instead of storing them twice.
		h.hud.rows = ROWS;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		expect(storedRows(h)).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));
		h.composer.stop();
	});

	it("keeps the editor pinned to the bottom after transient below-transcript chrome shrinks", async () => {
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);
		const before = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		expect(before.findIndex(row => row.includes("EDITOR"))).toBe(ROWS - 1);

		await cycleWidget(h);

		const after = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		// Regression: the editor used to strand ~24 blank rows below it after the
		// shrink because retired transcript rows never returned to the live tail.
		expect(after.findIndex(row => row.includes("EDITOR"))).toBe(ROWS - 1);
		const lastContent = after.reduce((last, row, i) => (row.length > 0 ? i : last), -1);
		expect(lastContent).toBe(ROWS - 1);

		h.composer.stop();
	});

	it("fills the screen with history when turn chrome shrinks after pushing rows into scrollback", async () => {
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);
		// Turn chrome between transcript and editor (agent list, jobs, todo) grows
		// and pushes the screen's history rows up, then the turn ends and it goes.
		h.hud.rows = 30;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		h.hud.rows = 0;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		expectHistoryAbovePinnedEditor(h);
		expect(transcriptIndices(screenRows(h)).at(-1)).toBe(TRANSCRIPT_ROWS - 1);
		// The copies on screen are deleted, not pushed, when output follows.
		h.hud.rows = ROWS;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		expect(storedRows(h)).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));
		h.composer.stop();
	});

	// A height-only grow under tmux keeps scrollback but forgets its record of
	// how the screen lines up with it; without synchronized output a direct
	// terminal's grow does the same. The gap left by a closing ask panel fills
	// from the transcript under every resize policy, without a replay that
	// would erase the shell's scrollback.
	for (const mux of ["tmux", "direct"] as const) {
		for (const mode of ["rebuild", "preserve", "append"] as const) {
			it(`after a ${mux} height grow, fills the gap from the transcript and keeps the shell's scrollback (${mode})`, async () => {
				const previousTmux = Bun.env.TMUX;
				const previousSync = Bun.env.PI_TUI_SYNC_OUTPUT;
				if (mux === "tmux") Bun.env.TMUX = "/tmp/tmux-1000/default,1,0";
				Bun.env.PI_TUI_SYNC_OUTPUT = mux === "tmux" ? "1" : "0";
				try {
					const terminal = new VirtualTerminal(COLUMNS, ROWS - 10);
					// Shell output from before omp started, already scrolled into history.
					terminal.write(`SHELL SENTINEL\r\n${"\r\n".repeat(ROWS)}`);
					const h = makeHarness(COLUMNS, ROWS - 10, TRANSCRIPT_ROWS, terminal);
					h.composer.ui.setResizeScrollback(mode);
					await h.scheduler.settle(h.terminal);
					h.terminal.resize(COLUMNS, ROWS);
					await h.scheduler.advance(h.terminal, 1000);
					h.widget.retireDisplacedTranscript = true;
					h.widget.rows = 24;
					h.composer.ui.requestRender();
					await h.scheduler.settle(h.terminal);
					h.widget.rows = 0;
					h.widget.retireDisplacedTranscript = false;
					h.composer.ui.requestRender();
					await h.scheduler.settle(h.terminal, 2000);
					expectHistoryAbovePinnedEditor(h);
					expect(h.terminal.getScrollBuffer().some(row => row.includes("SHELL SENTINEL"))).toBe(true);
					const stored = storedRows(h);
					expect(stored).toEqual(Array.from({ length: stored.length }, (_, i) => i));
					// An ordinary repaint afterwards keeps it filled.
					h.composer.ui.requestRender();
					await h.scheduler.settle(h.terminal);
					expectHistoryAbovePinnedEditor(h);
					// Later output deletes the screen's copies instead of storing them twice.
					h.hud.rows = ROWS;
					h.composer.ui.requestRender();
					await h.scheduler.settle(h.terminal);
					const after = storedRows(h);
					expect(after).toEqual(Array.from({ length: after.length }, (_, i) => i));
					h.composer.stop();
				} finally {
					if (previousTmux === undefined) delete Bun.env.TMUX;
					else Bun.env.TMUX = previousTmux;
					if (previousSync === undefined) delete Bun.env.PI_TUI_SYNC_OUTPUT;
					else Bun.env.PI_TUI_SYNC_OUTPUT = previousSync;
				}
			});
		}
	}

	// The screen is a function of the transcript, the display state and the
	// geometry: resizing away and back lands on the same screen, with history
	// stored once.
	for (const [label, other] of [
		["height", [COLUMNS, ROWS - 12]],
		["width and height", [COLUMNS - 20, ROWS - 12]],
	] as const) {
		it(`returns to the same screen after a ${label} resize away and back`, async () => {
			const h = makeHarness();
			await h.scheduler.settle(h.terminal);
			h.widget.retireDisplacedTranscript = true;
			h.widget.rows = 24;
			h.composer.ui.requestRender();
			await h.scheduler.settle(h.terminal);
			h.widget.rows = 0;
			h.widget.retireDisplacedTranscript = false;
			h.composer.ui.requestRender();
			await h.scheduler.settle(h.terminal);
			const before = screenRows(h);
			expectHistoryAbovePinnedEditor(h);
			h.terminal.resize(other[0], other[1]);
			await h.scheduler.advance(h.terminal, 1000);
			await h.scheduler.settle(h.terminal);
			h.terminal.resize(COLUMNS, ROWS);
			await h.scheduler.advance(h.terminal, 1000);
			await h.scheduler.settle(h.terminal);
			expect(screenRows(h)).toEqual(before);
			const stored = storedRows(h);
			expect(stored).toEqual(Array.from({ length: stored.length }, (_, i) => i));
			h.composer.stop();
		});
	}

	// Direct Kitty, default policy: a resize while an ask panel is open rebuilds
	// the whole ledger onto the screen, and the panel re-pins the input with
	// padding taller than the history left to show. The padding must give way
	// to the history already on screen, never paint a blank band over it.
	it("never paints pin padding over history when a replay shows the whole ledger while an ask panel is open", async () => {
		const transcriptRows = 12;
		const h = makeHarness(COLUMNS, 30, transcriptRows);
		await h.scheduler.settle(h.terminal);
		h.widget.retireDisplacedTranscript = true;
		h.widget.rows = 24;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		// Taller again; direct Kitty rebuilds on a height grow, which resetDisplay stands in for.
		h.terminal.resize(COLUMNS, 60);
		await h.scheduler.advance(h.terminal, 1000);
		// Every row is reachable; scrollback stores each once (the screen may
		// show copies of its last rows).
		const reachable = (): number[] => {
			const stored = storedRows(h);
			expect(stored).toEqual(Array.from({ length: stored.length }, (_, i) => i));
			return [...new Set([...stored, ...transcriptIndices(screenRows(h))])].sort((a, b) => a - b);
		};
		const noBand = (): void => {
			const screen = screenRows(h);
			// History in scrollback means the screen's top row continues it.
			const first = storedRows(h).length > 0 ? 0 : screen.findIndex(row => row !== "");
			const last = screen.findLastIndex(row => row !== "");
			for (let row = first + 1; row <= last; row++) expect(screen[row - 1] === "" && screen[row] === "").toBe(false);
		};
		h.composer.ui.resetDisplay();
		await h.scheduler.settle(h.terminal);
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		noBand();
		expect(reachable()).toEqual(Array.from({ length: transcriptRows }, (_, i) => i));
		h.widget.rows = 0;
		h.widget.retireDisplacedTranscript = false;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		noBand();
		expect(reachable()).toEqual(Array.from({ length: transcriptRows }, (_, i) => i));
		h.composer.stop();
	});

	it("retires transcript rows contiguously with no duplication or gaps across the grow/shrink cycle", async () => {
		const h = makeHarness();
		await cycleWidget(h);

		// Every transcript row appears exactly once (native scrollback + live grid),
		// in order — the shrink must not drop rows into a gap or duplicate them.
		const indices = h.terminal
			.getScrollBuffer()
			.map(row => Bun.stripANSI(row).trimEnd())
			.filter(row => row.startsWith(TRANSCRIPT_PREFIX))
			.map(row => Number(row.slice(TRANSCRIPT_PREFIX.length)));
		expect(indices).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));

		h.composer.stop();
	});

	it("keeps the below-chrome baseline across a height resize while inline chrome is expanded", async () => {
		const shorter = ROWS - 10;
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);

		// Expand, resize the terminal height *while still expanded*, then keep
		// rendering before shrinking. The retirement baseline must not adopt the
		// expanded peak at the resize, or the frames before the shrink retire
		// rows the shrink cannot reclaim and the editor is stranded again.
		h.widget.rows = 24;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		h.terminal.resize(COLUMNS, shorter);
		await h.scheduler.advance(h.terminal, 300);
		for (let frame = 0; frame < 5; frame++) {
			h.composer.ui.requestRender();
			await h.scheduler.settle(h.terminal);
		}
		h.widget.rows = 0;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);

		const after = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		expect(after.findIndex(row => row.includes("EDITOR"))).toBe(shorter - 1);
		const lastContent = after.reduce((last, row, i) => (row.length > 0 ? i : last), -1);
		expect(lastContent).toBe(shorter - 1);

		h.composer.stop();
	});

	it("clips the live tail from the top instead of compacting it when the chrome grows a few rows", async () => {
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);

		// A persistent few-row growth (multi-line prompt, todo HUD, subagent badge)
		// lifts the chrome above the retirement baseline. The tail must scroll
		// off the top like native history would — not collapse into the
		// one-row-per-block emergency layout that drops every inter-block blank
		// and strands the freed rows below the editor.
		h.widget.rows = 3;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);

		const view = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		const editorRow = view.findIndex(row => row.includes("EDITOR"));
		expect(editorRow).toBe(ROWS - 1);
		const transcriptRows = view.slice(0, editorRow - 3);
		const separators = transcriptRows.filter(
			(row, i) => row === "" && transcriptRows[i - 1]?.startsWith(TRANSCRIPT_PREFIX),
		);
		expect(separators.length).toBeGreaterThan(0);
		expect(transcriptRows.at(-1)).toBe(`${TRANSCRIPT_PREFIX}${TRANSCRIPT_ROWS - 1}`);

		h.composer.stop();
	});

	it("keeps the input dock at the bottom while browsing through expand, collapse, and resize", async () => {
		const h = makeHarness();
		expect(h.composer.scrollViewport(-6)).toBe(true);
		await h.scheduler.settle(h.terminal);

		h.widget.rows = 12;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);
		h.terminal.resize(COLUMNS - 10, ROWS - 5);
		await h.scheduler.advance(h.terminal, 300);
		h.widget.rows = 0;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);

		const collapsed = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		expect(collapsed.at(-1)).toBe("EDITOR");
		h.composer.ui.resetDisplay();
		await h.scheduler.settle(h.terminal);
		expect(h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd())).toEqual(collapsed);
		h.composer.stop();
	});

	it("retires settled rows displaced by persistent chrome instead of hiding them until it shrinks", async () => {
		const h = makeHarness();
		await h.scheduler.settle(h.terminal);

		// A working loader + todo HUD stay up for a whole turn. Settled rows they
		// displace must reach native scrollback, not vanish between history and
		// the viewport until the turn ends.
		h.hud.rows = 4;
		h.composer.ui.requestRender();
		await h.scheduler.settle(h.terminal);

		const indices = h.terminal
			.getScrollBuffer()
			.map(row => Bun.stripANSI(row).trimEnd())
			.filter(row => row.startsWith(TRANSCRIPT_PREFIX))
			.map(row => Number(row.slice(TRANSCRIPT_PREFIX.length)));
		expect(indices).toEqual(Array.from({ length: TRANSCRIPT_ROWS }, (_, i) => i));
		const view = h.terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
		expect(view.findIndex(row => row.includes("EDITOR"))).toBe(ROWS - 1);

		h.composer.stop();
	});
});
