import { beforeAll, describe, expect, it } from "bun:test";
import { buildParentIrcSteerCard, isParentIrcSteer } from "@oh-my-pi/pi-tui/chat/transcript-render-helpers";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { prompt } from "@oh-my-pi/pi-utils";
import parentIrcSteerTemplate from "../src/prompts/steering/parent-irc.md" with { type: "text" };

/** The text IrcBridge steers into a running turn, rendered from the real template. */
function steerText(from: string, message: string): string {
	return prompt.render(parentIrcSteerTemplate, { from, message });
}

describe("parent IRC steer rendering", () => {
	beforeAll(async () => {
		await initTheme();
	});

	it("shows the steer rendered by the real template as an IRC card with its sender and whole body", () => {
		const text = steerText("GrootAlpamayo", "first line\n\nsecond line");
		expect(isParentIrcSteer("agent", text)).toBe(true);

		const card = buildParentIrcSteerCard({ attribution: "agent", timestamp: 1 }, text, () => true);
		const rendered = Bun.stripANSI(((card?.render(80) ?? []) as readonly string[]).join("\n"));

		expect(rendered).toContain("GrootAlpamayo");
		expect(rendered).toContain("first line");
		expect(rendered).toContain("second line");
		expect(rendered).not.toContain("Wait interrupted by message");
		expect(rendered).not.toContain("<irc");
	});

	it("leaves a user-typed message with the same text as a normal user message", () => {
		const text = steerText("GrootAlpamayo", "hi");
		expect(isParentIrcSteer("user", text)).toBe(false);
		expect(isParentIrcSteer(undefined, text)).toBe(false);
		expect(buildParentIrcSteerCard({ attribution: "user" }, text, () => false)).toBeUndefined();
	});

	it("leaves other agent-attributed user messages alone", () => {
		expect(isParentIrcSteer("agent", "Session update: nothing")).toBe(false);
		expect(isParentIrcSteer("agent", `${steerText("A", "hi")}\ntrailing user text`)).toBe(false);
	});
});
