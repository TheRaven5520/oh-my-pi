import { beforeAll, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { initTheme } from "@oh-my-pi/pi-tui/theme";

const message = (content: AssistantMessage["content"]): AssistantMessage =>
	({
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "mock",
		model: "mock",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 0,
	}) as AssistantMessage;

const rows = (component: AssistantMessageComponent, width = 60) =>
	component.render(width).map(row => Bun.stripANSI(row).trimEnd());

describe("hidden thinking preview", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("shows the newest three lines of the streaming thought under the pulse, line by line", () => {
		const component = new AssistantMessageComponent(undefined, true);
		component.updateContent(message([{ type: "thinking", thinking: "First idea." }]), { transient: true });
		let shown = rows(component);
		const pulse = shown.findIndex(row => row.includes("Thinking"));
		expect(pulse).toBeGreaterThanOrEqual(0);
		expect(shown.slice(pulse + 1).filter(Boolean)).toEqual(["  First idea."]);

		component.updateContent(
			message([{ type: "thinking", thinking: "First idea.\nSecond idea.\nThird idea.\nFourth idea." }]),
			{ transient: true },
		);
		shown = rows(component);
		expect(shown.slice(shown.findIndex(row => row.includes("Thinking")) + 1).filter(Boolean)).toEqual([
			"  Second idea.",
			"  Third idea.",
			"  Fourth idea.",
		]);
	});

	it("wraps long lines and keeps only the last three rows", () => {
		const component = new AssistantMessageComponent(undefined, true);
		const long = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho";
		component.updateContent(message([{ type: "thinking", thinking: long }]), { transient: true });
		const shown = rows(component, 24);
		const preview = shown.slice(shown.findIndex(row => row.includes("Thinking")) + 1).filter(Boolean);
		expect(preview.length).toBe(3);
		expect(preview.at(-1)).toContain("rho");
	});

	it("goes away once the model moves on to a tool call or reply text", () => {
		const component = new AssistantMessageComponent(undefined, true);
		component.updateContent(message([{ type: "thinking", thinking: "Plan the step." }]), { transient: true });
		expect(rows(component).join("\n")).toContain("Plan the step.");

		component.updateContent(
			message([
				{ type: "thinking", thinking: "Plan the step." },
				{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
			]),
			{ transient: true },
		);
		expect(rows(component).join("\n")).not.toContain("Plan the step.");

		const reply = new AssistantMessageComponent(undefined, true);
		reply.updateContent(message([{ type: "thinking", thinking: "Plan the reply." }]), { transient: true });
		reply.updateContent(
			message([
				{ type: "thinking", thinking: "Plan the reply." },
				{ type: "text", text: "Here is the answer." },
			]),
			{ transient: true },
		);
		const shown = rows(reply).join("\n");
		expect(shown).not.toContain("Plan the reply.");
		expect(shown).toContain("Here is the answer.");
	});

	it("never shows when thinking is visible", () => {
		const component = new AssistantMessageComponent(undefined, false);
		component.updateContent(message([{ type: "thinking", thinking: "Visible thought." }]), { transient: true });
		expect(rows(component).filter(row => row.includes("Visible thought.")).length).toBe(1);
	});

	it("strips terminal controls from the thought so it cannot move the cursor or erase the screen", () => {
		const component = new AssistantMessageComponent(undefined, true);
		const hostile =
			"safe start\x1b[2J\x1b[H\x1b[3J\x1b]8;;https://evil.example\x07link\x1b]8;;\x07\x1b]52;c;cGF5bG9hZA==\x07\x9b31m mid\r\x08\x07 end";
		component.updateContent(message([{ type: "thinking", thinking: hostile }]), { transient: true });
		const raw = component.render(80).join("\n");
		const preview = raw.slice(raw.indexOf("safe start") - 40);
		// Only the theme's own SGR (ESC [ ... m) may remain; no CSI cursor/erase, OSC, BEL, CR, BS or C1.
		expect(preview.replace(/\x1b\[[0-9;:]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
		expect(Bun.stripANSI(raw)).toContain("safe startlink mid end");
	});
});
