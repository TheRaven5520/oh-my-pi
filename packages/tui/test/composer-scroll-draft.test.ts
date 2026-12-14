import { beforeAll, expect, it } from "bun:test";
import { Composer } from "@oh-my-pi/pi-tui/prompt/composer";
import { TranscriptContainer } from "@oh-my-pi/pi-tui/chrome/transcript-container";
import { Text } from "@oh-my-pi/pi-tui";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { VirtualTerminal } from "./virtual-terminal";
import { VirtualRenderScheduler } from "./virtual-render-scheduler";
import { withoutTerminalMultiplexer } from "./terminal-multiplexer-environment";

withoutTerminalMultiplexer();
beforeAll(async () => {
	await initTheme();
});

async function setup(draft = "", includeHud = false) {
	const terminal = new VirtualTerminal(80, 20);
	const scheduler = new VirtualRenderScheduler();
	const composer = new Composer({
		terminal,
		tuiOptions: { renderScheduler: scheduler },
		preferences: {
			quiet: true,
			composerShape: "pi",
			spellingAutocomplete: "off",
			spellingTypoDetection: false,
			spellingAutocorrect: false,
		},
	});
	const transcript = new TranscriptContainer();
	for (let index = 0; index < 80; index++) transcript.addChild(new Text(`Message ${index}`, 0, 0));
	const hud = { render: () => ["TODO HUD", "AGENTS HUD"] };
	composer.setRuntimeChildren([transcript, ...(includeHud ? [hud] : []), composer.editor], {
		transient: [composer.editor],
	});
	composer.editor.setText(draft);
	composer.start({ playWelcomeIntro: false });
	await scheduler.settle(terminal);
	const view = () => terminal.getViewport().map(row => Bun.stripANSI(row).trimEnd());
	const wheel = async (direction: "up" | "down", count = 1) => {
		for (let i = 0; i < count; i++) terminal.sendInput(`\x1b[<${direction === "up" ? 64 : 65};4;4M`);
		await scheduler.settle(terminal);
	};
	return { terminal, scheduler, composer, transcript, view, wheel };
}

it("keeps the empty composer docked before typing and after clearing a draft", async () => {
	const { terminal, scheduler, composer, view, wheel } = await setup();
	try {
		await wheel("up", 8);
		const before = view();
		expect(composer.isViewportBrowsing()).toBe(true);
		expect(before.slice(0, -3).some(row => row.includes("─"))).toBe(false);
		expect(before.slice(-3).some(row => row.includes("─"))).toBe(true);
		terminal.sendInput("a draft while reading");
		await scheduler.settle(terminal);
		const typed = view();
		expect(typed.slice(0, 5)).toEqual(before.slice(0, 5));
		expect(typed.join("\n")).toContain("a draft while reading");
		expect(typed.slice(-5).join("\n")).toContain("a draft while reading");
		terminal.sendInput("\x03");
		await scheduler.settle(terminal);
		expect(composer.editor.getText()).toBe("");
		expect(view().slice(0, 5)).toEqual(before.slice(0, 5));
		expect(
			view()
				.slice(-3)
				.some(row => row.includes("─")),
		).toBe(true);
	} finally {
		composer.stop();
	}
});

it("does not pin todo and agent HUDs while browsing", async () => {
	const { composer, view, wheel } = await setup("", true);
	try {
		expect(view().join("\n")).toContain("TODO HUD");
		await wheel("up", 4);
		const browsed = view();
		expect(browsed.slice(-5).join("\n")).not.toContain("TODO HUD");
		expect(browsed.slice(-5).join("\n")).not.toContain("AGENTS HUD");
	} finally {
		composer.stop();
	}
});

it("keeps an existing multiline draft pinned while wheel gestures change only the transcript", async () => {
	const { composer, view, wheel } = await setup("first line\nsecond line");
	try {
		await wheel("up", 5);
		const first = view();
		await wheel("up", 3);
		const second = view();
		expect(second[0]).not.toEqual(first[0]);
		const composerTop = first.findIndex(row => row.includes("─"));
		expect(composerTop).toBeGreaterThan(0);
		expect(second.slice(composerTop)).toEqual(first.slice(composerTop));
		expect(second.slice(composerTop).join("\n")).toContain("second line");
		await wheel("down", 100);
		expect(composer.isViewportBrowsing()).toBe(false);
		expect(view().join("\n")).toContain("Message 79");
		expect(composer.editor.getText()).toBe("first line\nsecond line");
	} finally {
		composer.stop();
	}
});

it("holds the transcript anchor through paste, new output and draft deletion without clearing history per frame", async () => {
	const { terminal, scheduler, composer, transcript, view, wheel } = await setup();
	try {
		await wheel("up", 10);
		const anchor = view().slice(0, 4);
		const writes: string[] = [];
		const original = terminal.write.bind(terminal);
		terminal.write = data => {
			writes.push(data);
			original(data);
		};
		terminal.sendInput("\x1b[200~pasted\nnotes\x1b[201~");
		await scheduler.settle(terminal);
		expect(view().slice(0, 4)).toEqual(anchor);
		transcript.addChild(new Text("New output while reading history", 0, 0));
		composer.ui.requestRender();
		await scheduler.settle(terminal);
		expect(view().slice(0, 4)).toEqual(anchor);
		expect(composer.editor.getText()).toBe("pasted\nnotes");
		await wheel("up");
		expect(writes.join("")).not.toContain("\x1b[3J");
		expect(writes.join("")).not.toContain("\x1b[?1049h");
	} finally {
		composer.stop();
	}
});

it("moves only the transcript by the wheel distance while the empty composer stays docked", async () => {
	const { composer, view, wheel } = await setup();
	try {
		const before = view();
		await wheel("up");
		expect(view().slice(3, 9)).toEqual(before.slice(0, 6));
		expect(view().slice(-3)).toEqual(before.slice(-3));
	} finally {
		composer.stop();
	}
});

it("keeps the caret hidden through wheel redraws and restores it at rest or on typing", async () => {
	const { composer, terminal, scheduler, wheel, view } = await setup("draft");
	try {
		composer.ui.setShowHardwareCursor(true);
		await scheduler.settle(terminal);
		const caret = () => composer.ui.getDebugPaint()?.cursor;
		const initial = caret()!;
		expect(initial.visible).toBe(true);
		await wheel("up");
		expect(caret()?.visible).toBe(false);
		await scheduler.advance(terminal, 60);
		await wheel("up");
		await scheduler.advance(terminal, 60);
		expect(caret()?.visible).toBe(false);
		const scrolled = view();
		await scheduler.advance(terminal, 300);
		expect(caret()).toEqual(initial);
		expect(view()).toEqual(scrolled);
		await wheel("down");
		expect(caret()?.visible).toBe(false);
		terminal.sendInput("!");
		await scheduler.settle(terminal);
		expect(caret()).toEqual({ ...initial, x: initial.x + 1 });
		expect(composer.isViewportBrowsing()).toBe(true);
		composer.ui.setShowHardwareCursor(false);
		await wheel("up");
		await scheduler.advance(terminal, 300);
		expect(caret()?.visible).not.toBe(true);
	} finally {
		composer.stop();
	}
});

it("returns from a wheel scroll without replaying history or losing rows received while browsing", async () => {
	const h = await setup();
	const live = await setup();
	try {
		const ledger = Array.from({ length: 360 }, (_, index) => `Ledger row ${index}`).join("\n");
		for (const rig of [h, live]) {
			rig.transcript.addChild(new Text(ledger, 0, 0));
			rig.transcript.addChild(new Text("Live tail", 0, 0));
			rig.composer.ui.requestRender();
			await rig.scheduler.settle(rig.terminal);
		}
		// The browse window must borrow some visible *retired* rows, not just
		// replace a full-height mutable viewport. They must not be pushed twice.
		expect(h.composer.ui.getMutableViewport().top).toBeGreaterThan(0);
		const before = h.terminal.getScrollBuffer();
		expect(before.some(row => row.includes("Ledger row 0"))).toBe(true);
		await h.wheel("up");
		expect(h.composer.isViewportBrowsing()).toBe(true);
		const writes: string[] = [];
		const write = h.terminal.write.bind(h.terminal);
		h.terminal.write = data => {
			writes.push(data);
			write(data);
		};
		await h.wheel("down");
		const repaint = writes.join("");
		expect(Buffer.byteLength(repaint)).toBeLessThan(h.terminal.rows * 256);
		expect(repaint).not.toContain("\x1b[3J");
		expect(h.terminal.getScrollBuffer()).toEqual(before);

		await h.wheel("up");
		for (const rig of [h, live]) {
			rig.transcript.addChild(new Text("Arrived while browsing\nSecond new row", 0, 0));
			rig.composer.ui.requestRender();
			await rig.scheduler.settle(rig.terminal);
		}
		await h.wheel("down", 3);
		expect(h.composer.isViewportBrowsing()).toBe(false);
		expect(h.view().join("\n")).toContain("Second new row");
		expect(h.terminal.getScrollBuffer()).toEqual(live.terminal.getScrollBuffer());
	} finally {
		h.composer.stop();
		live.composer.stop();
	}
});

it("keeps the same historical message and draft through a height resize", async () => {
	const { terminal, scheduler, composer, view, wheel } = await setup("kept draft");
	try {
		await wheel("up", 8);
		const top = view().slice(0, 3);
		terminal.resize(80, 15);
		await scheduler.advance(terminal, 500);
		expect(view().slice(0, 3)).toEqual(top);
		expect(view().slice(-5).join("\n")).toContain("kept draft");
		terminal.resize(80, 25);
		await scheduler.advance(terminal, 500);
		expect(view().slice(0, 3)).toEqual(top);
		expect(view().slice(-5).join("\n")).toContain("kept draft");
	} finally {
		composer.stop();
	}
});
