/**
 * Contracts: streamed `tool_execution_update` frames are coalesced per tool
 * call at the subscription boundary, without reordering them against the
 * call's lifecycle.
 *
 * 1. Only the newest partial frame per call in a window reaches the card, and
 *    a pending frame is applied BEFORE a later `tool_execution_end` — a stale
 *    partial must never overwrite the final result.
 * 2. A final async snapshot (`completed`/`failed`) is never superseded: it
 *    dispatches in order, after the frames queued ahead of it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolExecutionComponent } from "@oh-my-pi/pi-tui/chat/tool-execution";
import { initTheme } from "@oh-my-pi/pi-tui/theme";
import { createInteractiveModeContext } from "./helpers/interactive-mode-context";

const CALL_ID = "tc-bash";

function update(text: string, asyncState?: "running" | "completed" | "failed"): AgentSessionEvent {
	return {
		type: "tool_execution_update",
		toolCallId: CALL_ID,
		toolName: "bash",
		args: { command: "make" },
		partialResult: {
			content: [{ type: "text", text }],
			details: asyncState ? { async: { state: asyncState, jobId: "bash-1", type: "bash" } } : {},
		},
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 12; i++) await Promise.resolve();
}

describe("EventController tool_execution_update coalescing", () => {
	const sealed: ToolExecutionComponent[] = [];

	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		await initTheme();
		vi.useFakeTimers();
	});

	afterEach(() => {
		for (const component of sealed.splice(0)) component.seal();
		vi.useRealTimers();
		vi.restoreAllMocks();
		resetSettingsForTest();
	});

	async function startBash() {
		const listeners: Array<(event: AgentSessionEvent) => void> = [];
		const pendingTools = new Map<string, ToolExecutionComponent>();
		const ctx = createInteractiveModeContext({
			pendingTools,
			session: {
				isStreaming: true,
				subscribe: listener => {
					listeners.push(listener);
					return () => {};
				},
			},
		});
		new EventController(ctx).subscribeToAgent();
		const emit = (event: AgentSessionEvent) => {
			for (const listener of listeners) void listener(event);
		};
		emit({ type: "tool_execution_start", toolCallId: CALL_ID, toolName: "bash", args: { command: "make" } });
		await flushMicrotasks();
		const component = pendingTools.get(CALL_ID)!;
		sealed.push(component);
		const updateResult = vi.spyOn(component, "updateResult");
		const applied = () =>
			updateResult.mock.calls.map(([result, isPartial]) => [result.content[0]?.text, isPartial] as const);
		return { emit, applied };
	}

	it("applies the newest partial frame once per window and flushes it before tool_execution_end", async () => {
		const { emit, applied } = await startBash();

		emit(update("a"));
		emit(update("ab"));
		emit(update("abc"));
		expect(applied()).toEqual([]);
		vi.advanceTimersByTime(33);
		await flushMicrotasks();
		expect(applied()).toEqual([["abc", true]]);

		emit(update("abcd"));
		emit({
			type: "tool_execution_end",
			toolCallId: CALL_ID,
			toolName: "bash",
			result: { content: [{ type: "text", text: "final" }], details: {} },
			isError: false,
		});
		await flushMicrotasks();
		expect(applied().slice(0, 3)).toEqual([
			["abc", true],
			["abcd", true],
			["final", false],
		]);

		// Nothing pending is left to overwrite the final result later.
		vi.advanceTimersByTime(33);
		await flushMicrotasks();
		expect(applied().at(-1)).toEqual(["final", false]);
	});

	it("never supersedes a final async snapshot", async () => {
		const { emit, applied } = await startBash();

		emit(update("p1"));
		emit(update("done", "completed"));
		emit(update("p2"));
		await flushMicrotasks();
		expect(applied()).toEqual([
			["p1", true],
			["done", true],
		]);

		vi.advanceTimersByTime(33);
		await flushMicrotasks();
		expect(applied().at(-1)).toEqual(["p2", true]);
	});
});
