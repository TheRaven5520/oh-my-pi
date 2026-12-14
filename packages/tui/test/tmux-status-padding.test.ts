import { describe, expect, it } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { TmuxRunner } from "../src/tmux";
import { TmuxStatusPadding } from "../src/tmux-status-padding";

function recordingRunner(commands: string[][], ok: boolean): TmuxRunner {
	return {
		runSync: args => {
			commands.push([...args]);
			return ok ? "" : undefined;
		},
		run: async args => {
			commands.push([...args]);
			if (!ok) throw new Error("tmux failed");
			return "";
		},
	};
}

describe("tmux status padding receipts", () => {
	it("publishes only transitions, waits for OSC 11, and clears only its owner", async () => {
		const commands: string[][] = [];
		const transport = new TmuxStatusPadding("%12", recordingRunner(commands, true));
		transport.publish(true, undefined);
		await nextTurn();
		expect(commands[0]!.at(-1)).toContain("@omp-status-at-bottom 0");
		transport.publish(true, undefined);
		await nextTurn();
		expect(commands).toHaveLength(1);
		transport.publish(true, "#112233");
		await nextTurn();
		expect(commands[1]!.at(-1)).toContain("@omp-status-at-bottom 1");
		expect(commands[1]!.at(-1)).toContain("@omp-status-padding-bg '#112233'");
		expect(commands[1]!.at(-1)).toContain("status-padding.py refresh #{q:session_id}");
		const ownerGuard = commands[1]![4]!;
		expect(ownerGuard).toMatch(/^#\{==:#\{@omp-status-padding-owner\},[0-9]+-[a-f0-9-]+\}$/);
		transport.publish(true, "#112233");
		await nextTurn();
		expect(commands).toHaveLength(2);
		transport.publish(false, "#112233");
		await nextTurn();
		expect(commands[2]!.at(-1)).toContain("@omp-status-at-bottom 0");
		transport.stop();
		expect(commands[3]![4]).toBe(ownerGuard);
		expect(commands[3]!.at(-1)).toContain("set-option -pu -t %12 @omp-status-padding-owner");
		transport.stop();
		transport.publish(true, "#445566");
		await nextTurn();
		expect(commands).toHaveLength(4);
	});

	it("rejects unsafe metadata and does not retry failures on every frame", async () => {
		const commands: string[][] = [];
		const runner = recordingRunner(commands, false);
		const unsafePane = new TmuxStatusPadding("%1;run-shell bad", runner);
		unsafePane.publish(true, "#ffffff");
		unsafePane.stop();
		await nextTurn();
		expect(commands).toHaveLength(0);
		const transport = new TmuxStatusPadding("%1", runner);
		transport.publish(true, "#000000';run-shell bad");
		transport.publish(true, "#000000';run-shell bad");
		await nextTurn();
		expect(commands).toHaveLength(1);
		expect(commands[0]!.at(-1)).not.toContain("run-shell bad");
		expect(commands[0]!.at(-1)).toContain("@omp-status-at-bottom 0");
		transport.stop();
		expect(commands).toHaveLength(1);
	});

	it("never lets a paint wait on tmux, and clears a claim still in flight at stop", async () => {
		const commands: string[][] = [];
		const pending = Promise.withResolvers<string>();
		let aborted = false;
		const transport = new TmuxStatusPadding("%7", {
			runSync: args => {
				commands.push([...args]);
				return "";
			},
			run: (args, options) => {
				commands.push([...args]);
				options?.signal?.addEventListener("abort", () => {
					aborted = true;
					pending.reject(new Error("killed"));
				});
				return pending.promise;
			},
		});
		transport.publish(true, "#101010");
		transport.publish(false, "#101010");
		await nextTurn();
		// The claim is in flight; the second transition waits its turn.
		expect(commands).toHaveLength(1);
		expect(commands[0]![4]).toBe("1");
		transport.stop();
		expect(aborted).toBe(true);
		expect(commands).toHaveLength(2);
		expect(commands[1]![4]).toMatch(/^#\{==:#\{@omp-status-padding-owner\},/);
		await nextTurn();
		// The queued transition is dropped once stopped.
		expect(commands).toHaveLength(2);
	});
});
