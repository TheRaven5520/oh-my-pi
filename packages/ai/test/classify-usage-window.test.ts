/**
 * `classifyUsageWindow` is the one window classifier behind the status line,
 * Central, the pooled headline and Codex auto-reset. Those copies once
 * disagreed on a limit whose window id and duration conflict (the status line
 * trusted the id, auto-reset the duration), so one limit showed as the
 * five-hour in one place and the weekly in another.
 */
import { describe, expect, it } from "bun:test";
import { classifyUsageWindow, type UsageLimit } from "@oh-my-pi/pi-ai";

function makeLimit(window: UsageLimit["window"], windowId?: string): UsageLimit {
	return {
		id: "test",
		label: "Test limit",
		scope: { provider: "openai-codex", windowId },
		window,
		amount: { usedFraction: 0.5, unit: "percent" },
	};
}

describe("classifyUsageWindow", () => {
	it("lets a canonical window id win over a conflicting duration", () => {
		const limit = makeLimit({ id: "secondary", label: "Secondary window", durationMs: 7 * 86_400_000 }, "5h");
		expect(classifyUsageWindow(limit)).toBe("5h");
	});

	it("falls back to a duration within a minute of a standard window", () => {
		expect(classifyUsageWindow(makeLimit({ id: "primary", label: "x", durationMs: 7 * 86_400_000 - 60_000 }))).toBe(
			"7d",
		);
		expect(
			classifyUsageWindow(makeLimit({ id: "primary", label: "x", durationMs: 7 * 86_400_000 - 61_000 })),
		).toBeUndefined();
	});
});
