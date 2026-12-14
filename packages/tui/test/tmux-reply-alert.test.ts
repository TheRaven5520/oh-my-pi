import { afterEach, describe, expect, it, vi } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { resolveReplyAlert } from "../src/tmux-reply-alert";
import type { TmuxRunner } from "../src/tmux";

function recordingRunner(commands: string[][]): TmuxRunner {
	return {
		runSync: args => {
			commands.push([...args]);
			return "";
		},
		run: async args => {
			commands.push([...args]);
			return "";
		},
	};
}

afterEach(() => vi.useRealTimers());

describe("tmux question reply alerts", () => {
	it("renews the same SSH question owner and stops renewing immediately on close", () => {
		vi.useFakeTimers();
		const emitted: string[] = [];
		const commands: string[][] = [];
		const alert = resolveReplyAlert(
			bytes => emitted.push(bytes),
			{ TERM: "tmux-256color" },
			recordingRunner(commands),
		)!;
		alert.set();
		vi.advanceTimersByTime(4_000);
		alert.ack();
		vi.advanceTimersByTime(10_000);
		expect(commands).toEqual([]);
		const tokens = emitted.map((frame, index) => {
			const key = index === 3 ? "omp_reply_ack" : "omp_reply_alert";
			const match = new RegExp(`^\\x1b\\]1337;SetUserVar=${key}=([A-Za-z0-9+/=]+)\\x07$`).exec(frame);
			expect(match).not.toBeNull();
			return Buffer.from(match![1]!, "base64").toString();
		});
		expect(tokens).toHaveLength(4);
		for (const token of tokens) expect(token).toMatch(new RegExp(`^${process.pid}-[0-9a-f-]{36}$`));
		expect(new Set(tokens).size).toBe(1);
		const next = resolveReplyAlert(bytes => emitted.push(bytes), { TERM: "tmux-256color" })!;
		next.set();
		next.ack();
		expect(emitted[4]).not.toBe(emitted[0]);
	});

	it("does nothing outside tmux or for an untrusted local pane id", () => {
		for (const env of [
			{},
			{ TERM: "xterm-kitty" },
			{ STY: "1.screen" },
			{ TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "invalid" },
			{ TMUX: "/tmp/tmux-1000/default,1,0", TERM: "tmux-256color" },
		]) {
			expect(resolveReplyAlert(() => {}, env, recordingRunner([]))).toBeUndefined();
		}
	});

	it("never starts the next question's set before the previous ack finished, without blocking the caller", async () => {
		const env = { TMUX: "/tmp/tmux-1000/default,1,0", TMUX_PANE: "%3" };
		const started: string[] = [];
		const running: PromiseWithResolvers<string>[] = [];
		const runner: TmuxRunner = {
			runSync: args => {
				started.push(`sync ${args.at(-1)}`);
				return "";
			},
			run: args => {
				started.push(args.at(-1)!);
				running.push(Promise.withResolvers<string>());
				return running.at(-1)!.promise;
			},
		};
		const first = resolveReplyAlert(() => {}, env, runner)!;
		first.set();
		first.ack();
		// Each question resolves a fresh alert; they share one pane.
		const second = resolveReplyAlert(() => {}, env, runner)!;
		second.set();
		expect(started).toEqual([]);
		await nextTurn();
		expect(started).toHaveLength(1);
		expect(started[0]).toContain("reply-alert.py set #{pane_id}");
		running[0]!.resolve("");
		await nextTurn();
		expect(started).toHaveLength(2);
		expect(started[1]).toContain("reply-alert.py ack");
		running[1]!.resolve("");
		await nextTurn();
		expect(started).toHaveLength(3);
		expect(started[2]).toContain("reply-alert.py set");
		// Exit-time ack runs now and drops anything still queued.
		second.set();
		second.ackSync();
		expect(started.at(-1)).toContain("sync python3 ~/.config/tmux/reply-alert.py ack");
		running[2]!.resolve("");
		await nextTurn();
		expect(started).toHaveLength(4);
	});
});
