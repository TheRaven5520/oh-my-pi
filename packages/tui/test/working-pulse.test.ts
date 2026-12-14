import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { pulseFrameDelay, THINKING_DOTS_FRAMES } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { WorkingPulseComponent } from "@oh-my-pi/pi-tui/chat/working-pulse";
import { initTheme, theme } from "@oh-my-pi/pi-tui/theme";
import { loadTheme } from "@oh-my-pi/pi-tui/theme/loader";
import type { TUI } from "@oh-my-pi/pi-tui";

describe("WorkingPulseComponent", () => {
	beforeAll(async () => {
		await initTheme();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("draws a blank row then the running intent in the working color with the elapsed time after it, and no dot separator", () => {
		const pulse = new WorkingPulseComponent({ requestRender: vi.fn() } as unknown as TUI, "Reading model settings");
		try {
			const rows = pulse.render(80);
			// The transcript's block gap, as above the Thinking pulse.
			expect(rows[0]).toBe("");
			const raw = rows.join("\n");
			const plain = Bun.stripANSI(raw);
			expect(plain).toMatch(/^\n[✻✼❉❊✺✹✸✶] Reading model settings {2}1s\s*$/);
			expect(plain).not.toContain("·");
			// The starburst and intent carry `workingText`, the same color the theme resolves.
			expect(raw).toContain(theme.fg("workingText", `${THINKING_DOTS_FRAMES[0]} Reading model settings`));
		} finally {
			pulse.dispose();
		}
	});

	it("cycles the same starburst frames on the Thinking pulse's eased cadence and stops when disposed", () => {
		vi.useFakeTimers();
		const requestRender = vi.fn();
		const pulse = new WorkingPulseComponent({ requestRender } as unknown as TUI, "Working");
		const glyph = () => Bun.stripANSI(pulse.render(80).at(-1) ?? "").at(0);

		expect(glyph()).toBe(THINKING_DOTS_FRAMES[0]);
		vi.advanceTimersByTime(pulseFrameDelay(0));
		expect(glyph()).toBe(THINKING_DOTS_FRAMES[1]);
		expect(requestRender).toHaveBeenCalled();

		pulse.dispose();
		requestRender.mockClear();
		vi.advanceTimersByTime(5_000);
		expect(glyph()).toBe(THINKING_DOTS_FRAMES[1]);
		expect(requestRender).not.toHaveBeenCalled();
	});

	it("follows the running tool as its intent changes", () => {
		const requestRender = vi.fn();
		const pulse = new WorkingPulseComponent({ requestRender } as unknown as TUI, "Working");
		try {
			pulse.setLabel("Running tests");
			expect(Bun.stripANSI(pulse.render(80).join(""))).toContain("Running tests");
			expect(requestRender).toHaveBeenCalledTimes(1);
			pulse.setLabel("Running tests");
			expect(requestRender).toHaveBeenCalledTimes(1);
		} finally {
			pulse.dispose();
		}
	});
});
describe("workingText theme color", () => {
	it("defaults to the Claude orange when a theme leaves it out", async () => {
		await initTheme();
		expect(theme.getColorHex("workingText").toLowerCase()).toBe("#d77757");
	});

	it("is the same orange as dark-claude's accent in dark-claude", async () => {
		const claude = await loadTheme("dark-claude");
		expect(claude.getColorHex("workingText").toLowerCase()).toBe("#d77757");
		expect(claude.getColorHex("workingText")).toBe(claude.getAccentColorHex());
	});
});
