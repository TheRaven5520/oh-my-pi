import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AssistantMessageComponent } from "@oh-my-pi/pi-tui/chat/assistant-message";
import { UserMessageComponent } from "@oh-my-pi/pi-tui/chat/user-message";
import { ToolActivityContainer } from "@oh-my-pi/pi-tui/chrome/tool-activity";
import { SkillMessageComponent } from "@oh-my-pi/pi-tui/chat/skill-message";
import { getColorBlindMode, initTheme, setColorBlindMode } from "@oh-my-pi/pi-tui/theme";
import { type Component, Container, Markdown } from "@oh-my-pi/pi-tui";

const W = 100;

function msg(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "m",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
		...extra,
	};
}

/** Render `m` on a brand-new component, which always takes the teardown path. */
function teardownRender(m: AssistantMessage): string {
	const fresh = new AssistantMessageComponent();
	fresh.updateContent(m);
	return fresh.render(W).join("\n");
}

beforeAll(async () => {
	await initTheme(false);
});

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	resetSettingsForTest();
});

// Contract: the streaming fast path (a component reused across updateContent
// calls, which reuses Markdown children via setText) MUST render byte-identical
// output to the teardown path (a fresh component that rebuilds every child) for
// the same message — at every step. If they ever diverge, the optimization
// silently corrupts the transcript.
describe("AssistantMessageComponent streaming fast path", () => {
	it("marks only resumed prose, including frozen rows after a width change", () => {
		const reply = new AssistantMessageComponent(undefined, true);
		const content: AssistantMessage["content"] = [
			{ type: "thinking", thinking: "Before the first output" },
			{ type: "text", text: "Checking." },
			{ type: "text", text: "Still continuous." },
			{ type: "thinking", thinking: "" },
			{ type: "text", text: "No work yet." },
			{ type: "thinking", thinking: "Inspecting the result" },
			{ type: "redactedThinking", data: "opaque" },
			{ type: "text", text: "The **check** passed.\n\nAnother paragraph.\n\nPending" },
		];
		reply.updateContent(msg(content), { transient: true });
		const rows = reply.render(W);
		const marked = (rows: readonly string[]) =>
			rows.map(row => Bun.stripANSI(row).trimEnd()).filter(row => row.startsWith("↳"));
		expect(marked(rows)).toEqual(["↳ The check passed."]);
		const count = reply.getTranscriptStableRows().length;
		expect(marked(reply.renderTranscriptStableRows(count, 36))).toEqual(["↳ The check passed."]);
		reply.markTranscriptBlockFinalized();
		expect(marked(reply.render(36))).toEqual(["↳ The check passed."]);
	});

	it("carries an interruption across hidden tools but not across a new prompt", () => {
		const intro = new AssistantMessageComponent(msg([{ type: "text", text: "Checking." }]));
		const tool = new ToolActivityContainer(new Container());
		tool.setToolActivityVisible(false);
		const silent = new AssistantMessageComponent(msg([]));
		silent.bindTranscript([intro, tool]);
		const reply = new AssistantMessageComponent(msg([{ type: "text", text: "Done." }]));
		reply.bindTranscript([intro, tool, silent]);
		expect(Bun.stripANSI(reply.render(W)[0]!).trimEnd()).toBe("↳ Done.");
		reply.bindTranscript([intro, tool, new UserMessageComponent("Another check"), tool]);
		expect(Bun.stripANSI(reply.render(W)[0]!).trimEnd()).toBe("  Done.");
		const skill = new SkillMessageComponent({
			role: "custom",
			customType: "skill-prompt",
			content: "Use the check workflow.",
			display: true,
			attribution: "user",
			details: { name: "check", path: "/tmp/check/SKILL.md", lineCount: 1 },
			timestamp: 0,
		});
		reply.bindTranscript([intro, tool, skill, tool]);
		expect(Bun.stripANSI(reply.render(W)[0]!).trimEnd()).toBe("  Done.");
	});

	it("replays retired prose prefixes after cache eviction, reflow, and finalization", () => {
		const component = new AssistantMessageComponent();
		const widths = [36, W];
		const prefixes: Array<{ count: number; rows: readonly string[][] }> = [];
		let text = "";
		for (let step = 0; step < 80; step++) {
			text += `Paragraph ${step} has **emphasis** and enough words to wrap at narrow widths.\n\n`;
			component.updateContent(msg([{ type: "text", text: `${text}Pending paragraph` }]), {
				transient: true,
			});
			component.render(W);
			const count = component.getTranscriptStableRows().length;
			if (count > (prefixes.at(-1)?.count ?? 0)) {
				prefixes.push({
					count,
					rows: widths.map(width => [...component.renderTranscriptStableRows(count, width)]),
				});
			}
		}
		expect(prefixes.length).toBeGreaterThan(64);
		const keys = component.getTranscriptStableRows().map(row => row.key);
		expect(keys.reduce((length, key) => length + key.length, 0)).toBeLessThan(keys.length * 32);
		component.updateContent(
			msg([
				{ type: "text", text },
				{ type: "text", text: "Final answer" },
			]),
		);
		component.markTranscriptBlockFinalized();
		for (const prefix of prefixes) {
			for (const [index, width] of widths.entries()) {
				expect(component.renderTranscriptStableRows(prefix.count, width)).toEqual(prefix.rows[index]);
			}
		}
		expect(component.getTranscriptStableRows().map(row => row.key)).toEqual(keys);
	});

	it("keeps earlier block boundaries immutable when later prose blocks grow or revise", () => {
		const component = new AssistantMessageComponent();
		const first = "First answer paragraph.\n\nSecond paragraph.\n\nStill writing";
		component.updateContent(msg([{ type: "text", text: first }]), { transient: true });
		component.render(W);
		const firstCount = component.getTranscriptStableRows().length;
		expect(firstCount).toBeGreaterThan(0);
		const firstRows = [...component.renderTranscriptStableRows(firstCount, 40)];
		const content: AssistantMessage["content"] = [
			{ type: "text", text: first },
			{ type: "text", text: "Another block.\n\nMore prose.\n\nPending" },
		];
		component.updateContent(msg(content), { transient: true });
		component.render(W);
		const count = component.getTranscriptStableRows().length;
		expect(count).toBeGreaterThan(firstCount);
		const rows = [...component.renderTranscriptStableRows(count, 40)];
		component.updateContent(msg([{ type: "text", text: `Rewritten ${first}` }]), { transient: true });
		component.render(W);
		expect(component.getTranscriptStableRows()).toHaveLength(count);
		component.renderTranscriptStableRows(count, 60);
		component.renderTranscriptStableRows(count, 80);
		expect(component.renderTranscriptStableRows(firstCount, 40)).toEqual(firstRows);
		expect(component.renderTranscriptStableRows(count, 40)).toEqual(rows);
		component.resetTranscriptStableRows();
		expect(component.getTranscriptStableRows()).toEqual([]);
		expect(component.renderTranscriptStableRows(count, 40)).toEqual([]);
		component.markTranscriptBlockFinalized();
	});

	it("matches teardown output across a growing thinking + text stream", () => {
		const reused = new AssistantMessageComponent();
		const thinking = "Reasoning about the **problem** with `code` and a list:\n- a\n- b";
		const steps = [
			"He",
			"Hello, ",
			"Hello, world.",
			"Hello, world.\n\n## Heading\n\nSome `inline` and **bold** text.",
			"Hello, world.\n\n## Heading\n\nSome `inline` and **bold** text.\n\n```ts\nconst x = 1;\n```",
		];
		for (const text of steps) {
			const m = msg([
				{ type: "thinking", thinking },
				{ type: "text", text },
			]);
			reused.updateContent(m);
			expect(reused.render(W).join("\n")).toBe(teardownRender(m));
		}
	});

	it("does not render dot-only reasoning placeholders", () => {
		const rendered = teardownRender(
			msg([
				{ type: "thinking", thinking: ". . .", thinkingSignature: "reasoning_content" },
				{ type: "text", text: "answer" },
			]),
		);

		expect(rendered).toContain("answer");
		expect(rendered).not.toContain(". . .");
	});

	it("repairs Gemini's lone closing fence when the streamed turn becomes final", () => {
		const text = `=== PACED IP ROTATION SOAK RESULTS ===
Average Latency: 1,240 ms
\`\`\`

---

### Production Deployment Status

| Workload | Pod Status |
| :--- | :--- |
| google-scraper | **1/1 Running** |`;
		const message = msg([{ type: "text", text }]);
		const component = new AssistantMessageComponent();

		component.updateContent(message, { transient: true });
		expect(Bun.stripANSI(component.render(W).join("\n"))).toContain("| :--- | :--- |");

		component.updateContent(message);
		const finalized = Bun.stripANSI(component.render(W).join("\n"));
		expect(finalized).not.toContain("| :--- | :--- |");
		expect(finalized).toContain("google-scraper");
		expect(finalized).toContain("1/1 Running");
	});

	// Regression: theme/symbol changes reach the component via invalidate()
	// (InteractiveMode clears the markdown render cache and invalidates the
	// tree). Reused fast-path children captured getMarkdownTheme() at
	// construction, so invalidate() after a theme change MUST drop them and
	// rebuild — otherwise a theme switch keeps rendering stale symbols until
	// the message shape changes. Child identity is the load-bearing mechanism
	// here: a kept instance is exactly a kept stale theme. An invalidate with
	// the same theme keeps the children (a display reset must not rebuild
	// every message of the session).
	it("invalidate() rebuilds Markdown children after a theme change instead of reusing fast-path state", async () => {
		const collectMarkdown = (component: Container): Markdown[] => {
			const found: Markdown[] = [];
			const walk = (node: Component): void => {
				if (node instanceof Markdown) found.push(node);
				if (node instanceof Container) for (const child of node.children) walk(child);
			};
			walk(component);
			return found;
		};

		const reused = new AssistantMessageComponent();
		reused.updateContent(msg([{ type: "text", text: "Hello **world**, part one." }]));
		reused.updateContent(msg([{ type: "text", text: "Hello **world**, part one and two." }]));
		const before = collectMarkdown(reused);
		expect(before.length).toBeGreaterThan(0);

		// Sanity: a same-shape streaming update reuses the children (fast path on).
		reused.updateContent(msg([{ type: "text", text: "Hello **world**, part one, two, three." }]));
		const streamed = collectMarkdown(reused);
		expect(streamed.length).toBe(before.length);
		for (let i = 0; i < streamed.length; i++) {
			expect(streamed[i]).toBe(before[i]);
		}

		reused.invalidate();
		const kept = collectMarkdown(reused);
		for (let i = 0; i < kept.length; i++) {
			expect(kept[i]).toBe(before[i]);
		}

		const colorBlind = getColorBlindMode();
		try {
			await setColorBlindMode(!colorBlind);
			reused.invalidate();
			const rebuilt = collectMarkdown(reused);
			expect(rebuilt.length).toBe(before.length);
			for (let i = 0; i < rebuilt.length; i++) {
				expect(rebuilt[i]).not.toBe(before[i]);
			}
		} finally {
			await setColorBlindMode(colorBlind);
		}
	});

	// Regression: #fastPathItems are keyed by raw content index, but a
	// `redactedThinking` block is not rendered. If one appears mid-stream it
	// shifts the indices of the visible blocks; the shape key must reflect that
	// (or the fast path must fail closed) so children are not mis-targeted.
	it("matches teardown when a redactedThinking block shifts indices mid-stream", () => {
		const reused = new AssistantMessageComponent();
		const a = msg([
			{ type: "thinking", thinking: "step one details here" },
			{ type: "text", text: "answer one" },
		]);
		reused.updateContent(a);
		expect(reused.render(W).join("\n")).toBe(teardownRender(a));

		// A redactedThinking block appears at index 0, pushing thinking->1, text->2.
		const b = msg([
			{ type: "redactedThinking", data: "opaque-blob" },
			{ type: "thinking", thinking: "step two with more detail" },
			{ type: "text", text: "answer two is longer now" },
		]);
		reused.updateContent(b);
		expect(reused.render(W).join("\n")).toBe(teardownRender(b));
	});

	it("matches teardown when an error trailer appears after streamed text", () => {
		const reused = new AssistantMessageComponent();
		const ok = msg([{ type: "text", text: "partial answer in progress" }]);
		reused.updateContent(ok);
		expect(reused.render(W).join("\n")).toBe(teardownRender(ok));

		const errored = msg([{ type: "text", text: "partial answer in progress" }], {
			stopReason: "error",
			errorMessage: "upstream 502",
		});
		reused.updateContent(errored);
		expect(reused.render(W).join("\n")).toBe(teardownRender(errored));
	});

	it("matches teardown when a block visibility toggles (empty -> non-empty)", () => {
		const reused = new AssistantMessageComponent();
		// First an empty trailing text block (not rendered), then it gains content.
		const empty = msg([
			{ type: "thinking", thinking: "thinking out loud" },
			{ type: "text", text: "" },
		]);
		reused.updateContent(empty);
		expect(reused.render(W).join("\n")).toBe(teardownRender(empty));

		const filled = msg([
			{ type: "thinking", thinking: "thinking out loud" },
			{ type: "text", text: "now there is an answer" },
		]);
		reused.updateContent(filled);
		expect(reused.render(W).join("\n")).toBe(teardownRender(filled));
	});

	it("matches fresh live output across hidden thinking emptiness transitions and reveal", () => {
		const reused = new AssistantMessageComponent(undefined, true);
		const latestReasoning = "Latest canonical reasoning";
		try {
			// A comment is raw-nonempty but display-empty; whitespace is canonically empty.
			// Neither transition may leave the live pulse missing or stale.
			for (const thinking of ["", "<!-- -->", " \n", latestReasoning]) {
				const message = msg([
					{ type: "text", text: "Visible answer" },
					{ type: "thinking", thinking },
				]);
				const fresh = new AssistantMessageComponent(undefined, true);
				try {
					reused.updateContent(message, { transient: true });
					fresh.updateContent(message, { transient: true });
					expect(reused.render(W).join("\n")).toBe(fresh.render(W).join("\n"));
				} finally {
					fresh.dispose();
				}
			}

			reused.setHideThinkingBlock(false);
			reused.invalidate();
			const revealed = Bun.stripANSI(reused.render(W).join("\n"));
			expect(revealed).toContain(latestReasoning);
			expect(revealed).toContain("Visible answer");
		} finally {
			reused.dispose();
		}
	});

	it("reveals reasoning retained before a tool call in ANSI output", () => {
		const reasoning = "Retained reasoning before a tool call.";
		const component = new AssistantMessageComponent(
			msg([
				{ type: "thinking", thinking: reasoning },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "example.ts" } },
				{ type: "text", text: "Result after the tool." },
			]),
			true,
		);
		expect(Bun.stripANSI(component.render(W).join("\n"))).not.toContain(reasoning);
		component.setHideThinkingBlock(false);
		component.invalidate();
		const revealed = Bun.stripANSI(component.render(W).join("\n"));
		expect(revealed.split(reasoning)).toHaveLength(2);
		expect(revealed).toContain("Result after the tool.");
		component.setHideThinkingBlock(true);
		component.invalidate();
		expect(Bun.stripANSI(component.render(W).join("\n"))).not.toContain(reasoning);
	});

	it("does not re-format an already-display thinking block (rawThinking set)", () => {
		// buildDisplayMessage emits a thinking block whose `thinking` is already the
		// formatted display text and stamps the original under `rawThinking`.
		// resolveThinkingDisplay must treat `thinking` as display-ready and NOT
		// re-run the fence-stripping formatter — otherwise the fenced content
		// ("keep me") is stripped a second time.
		const m = msg([
			{
				type: "thinking",
				thinking: "Visible\n```\nkeep me\n```",
				rawThinking: "raw",
			},
		] as unknown as AssistantMessage["content"]);
		const component = new AssistantMessageComponent();
		component.updateContent(m);
		const rendered = Bun.stripANSI(component.render(W).join("\n"));
		expect(rendered).toContain("keep me");
	});
});
