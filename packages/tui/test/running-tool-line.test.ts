import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import type { TUI } from "@oh-my-pi/pi-tui";
import { ReadToolGroupComponent } from "@oh-my-pi/pi-tui/chat/read-tool-group";
import { RunningToolLineComponent } from "@oh-my-pi/pi-tui/chat/running-tool-line";
import {
	stopSharedSpinnerTicker,
	ToolExecutionComponent,
	type ToolExecutionUi,
} from "@oh-my-pi/pi-tui/chat/tool-execution";
import { applyToolDisplayState, isShownToolCard } from "@oh-my-pi/pi-tui/chrome/tool-activity";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";

const ui: ToolExecutionUi = {
	requestRender() {},
	requestComponentRender() {},
	resetDisplay() {},
};

function plain(rows: readonly string[]): string[] {
	return rows.map(row => Bun.stripANSI(row).trimEnd());
}

function runningBash(): ToolExecutionComponent {
	const card = new ToolExecutionComponent("bash", { command: "sleep 3; echo done" }, {}, undefined, ui, "/tmp");
	card.setArgsComplete();
	card.setExecutionStarted();
	return card;
}

describe("running tool line", () => {
	beforeAll(async () => {
		await initTheme();
	});
	afterEach(() => {
		vi.useRealTimers();
		stopSharedSpinnerTicker();
	});

	it("draws a hidden running card exactly as the claude state shows it", () => {
		const card = runningBash();
		card.updateResult({ content: [{ type: "text", text: "start" }] }, true);
		applyToolDisplayState(card, "claude");
		const claude = plain(card.render(80));
		applyToolDisplayState(card, "hidden");

		expect(card.render(80)).toEqual([]);
		expect(isShownToolCard(card)).toBe(true);
		expect(card.isToolActivityShown()).toBe(false);
		expect(plain(card.renderShown(80))).toEqual(claude);
		expect(claude[0]).toContain("Bash  $ sleep 3; echo done");
		expect(claude[1]).toStartWith(`   ${theme.tree.last} start`);
	});

	it("draws the transcript's block gap above the card and repaints until disposed", () => {
		vi.useFakeTimers();
		const card = runningBash();
		applyToolDisplayState(card, "hidden");
		const requestRender = vi.fn();
		const line = new RunningToolLineComponent({ requestRender } as unknown as TUI, card);
		try {
			const rows = line.render(80);
			expect(rows[0]).toBe("");
			expect(plain(rows.slice(1))).toEqual(plain(card.renderShown(80)));
			vi.advanceTimersByTime(200);
			expect(requestRender).toHaveBeenCalled();
		} finally {
			line.dispose();
		}
		requestRender.mockClear();
		vi.advanceTimersByTime(1_000);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("switches to a later card and redraws once", () => {
		const first = runningBash();
		const second = new ToolExecutionComponent("bash", { command: "echo second" }, {}, undefined, ui, "/tmp");
		second.setExecutionStarted();
		const requestRender = vi.fn();
		const line = new RunningToolLineComponent({ requestRender } as unknown as TUI, first);
		try {
			line.setCard(second);
			line.setCard(second);
			expect(requestRender).toHaveBeenCalledTimes(1);
			expect(plain(line.render(80))[1]).toContain("$ echo second");
		} finally {
			line.dispose();
		}
	});

	it("draws a hidden read group as the claude state shows it", () => {
		const read = new ReadToolGroupComponent();
		read.updateArgs({ path: "example.txt" }, "read");
		const claude = plain(read.render(80));
		applyToolDisplayState(read, "hidden");
		expect(read.render(80)).toEqual([]);
		expect(read.isToolActivityShown()).toBe(false);
		expect(plain(read.renderShown(80))).toEqual(claude);
		expect(claude[0]).toContain("Read");
	});
});
