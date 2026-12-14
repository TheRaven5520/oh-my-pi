import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { classifyTerminalMultiplexer } from "./terminal-multiplexer";
import { createTmuxRunner, RemoteUserVarLease, TmuxCommandQueue, type TmuxRunner, tmuxPane } from "./tmux";

export interface ReplyAlert {
	set(): void;
	ack(): void;
	/** Blocking ack for process exit, when queued commands would never run. */
	ackSync(): void;
}

// One queue per process: alerts for successive questions share the pane, and a
// late set must never overtake the previous question's ack.
const queue = new TmuxCommandQueue();

/**
 * Signals whether this pane has an open interactive question. Never throws.
 * Commands complete in order off the UI thread; only the exit-time ack blocks.
 * Returns undefined when no tmux owns this terminal.
 */
export function resolveReplyAlert(
	emit: (bytes: string) => void,
	env: NodeJS.ProcessEnv = Bun.env,
	runner?: TmuxRunner,
): ReplyAlert | undefined {
	if (classifyTerminalMultiplexer(env) !== "tmux") return undefined;
	const pane = tmuxPane(env);
	// Over SSH the outer tmux pipe observer attributes this frame to its pane.
	// Never query a coincidental tmux server on the remote host.
	if (!env.TMUX && !pane) {
		// Separate from terminal/watermark ownership: questions survive an
		// external editor or suspension of their on-screen presentation.
		const lease = new RemoteUserVarLease(bytes => {
			try {
				emit(bytes);
			} catch {
				/* The terminal may already be closed. */
			}
		}, "omp_reply_alert");
		const ack = (): void => lease.release("omp_reply_ack", lease.owner);
		return { set: () => lease.hold(), ack, ackSync: ack };
	}
	if (!env.TMUX || !pane) return undefined;
	if (!runner) {
		if (isBunTestRuntime()) return undefined;
		runner = createTmuxRunner(env);
		if (!runner) return undefined;
	}
	const tmux = runner;
	// No -b: each command waits for its helper, so the queue orders the helpers too.
	const command = (action: "set" | "ack"): string[] => [
		"run-shell",
		"-t",
		pane,
		`python3 ~/.config/tmux/reply-alert.py ${action} #{pane_id}${action === "set" ? ` ${process.pid}` : ""}`,
	];
	return {
		set: () => queue.push(() => tmux.run(command("set"))),
		ack: () => queue.push(() => tmux.run(command("ack"))),
		ackSync: () => {
			// Queued commands cannot run once the process exits. A set still in
			// flight carries this pid, which the helper watches and clears.
			queue.clear();
			tmux.runSync(command("ack"));
		},
	};
}
