import { randomUUID } from "node:crypto";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { classifyTerminalMultiplexer } from "./terminal-multiplexer";
import { createTmuxRunner, isTmuxPaneId, RemoteUserVarLease, setUserVar, tmuxOwnerGuard, tmuxPane } from "./tmux";

const REFRESH = "python3 ~/.config/tmux/omp-watermark.py refresh #{q:session_id}";
const DIRECT_KEY = "omp_watermark_instance";
const REMOTE_KEY = "omp_watermark_remote";

interface TmuxWatermarkTarget {
	readonly pane: string;
	readonly run: (args: string[]) => boolean;
}

/** Lifecycle receipt only: Kitty owns the background image, not the terminal grid. */
export class OmpWatermark {
	readonly #owner = `${process.pid}-${randomUUID()}`;
	readonly #lease: RemoteUserVarLease | undefined;
	#active = false;
	#claimed = false;

	constructor(
		readonly emit: (bytes: string) => void,
		readonly tmux?: TmuxWatermarkTarget | "remote",
	) {
		if (tmux === "remote") this.#lease = new RemoteUserVarLease(emit, REMOTE_KEY, this.#owner);
	}

	start(): void {
		if (this.#active) return;
		this.#active = true;
		if (this.#lease) {
			// Renew even when hidden or idle so a crashed process has a bounded lease.
			this.#lease.hold();
			return;
		}
		if (!this.tmux || this.tmux === "remote") {
			this.emit(setUserVar(DIRECT_KEY, this.#owner));
			return;
		}
		const { pane, run } = this.tmux;
		if (!isTmuxPaneId(pane)) return;
		this.#claimed = run([
			"set-option",
			"-p",
			"-t",
			pane,
			"@omp-watermark-owner",
			this.#owner,
			";",
			"run-shell",
			"-b",
			"-t",
			pane,
			REFRESH,
		]);
	}

	stop(): void {
		if (!this.#active) return;
		this.#active = false;
		if (this.#lease) {
			this.#lease.release(REMOTE_KEY, `-${this.#owner}`);
			return;
		}
		if (!this.tmux || this.tmux === "remote") {
			this.emit(setUserVar(DIRECT_KEY, ""));
			return;
		}
		if (!this.#claimed) return;
		this.#claimed = false;
		const { pane, run } = this.tmux;
		run([
			"if-shell",
			"-F",
			"-t",
			pane,
			tmuxOwnerGuard("@omp-watermark-owner", this.#owner),
			`set-option -pu -t ${pane} @omp-watermark-owner ; run-shell -b -t ${pane} '${REFRESH}'`,
		]);
	}
}

export function resolveOmpWatermark(
	emit: (bytes: string) => void,
	env: NodeJS.ProcessEnv = Bun.env,
): OmpWatermark | undefined {
	const multiplexer = classifyTerminalMultiplexer(env);
	if (!multiplexer) return new OmpWatermark(emit);
	if (multiplexer !== "tmux") return undefined;
	const pane = tmuxPane(env);
	// SSH preserves TERM but not the outer server's socket or pane identity.
	// Never query a coincidental tmux server on the remote host.
	if (!env.TMUX && !pane) return new OmpWatermark(emit, "remote");
	if (isBunTestRuntime() || !env.TMUX || !pane) return undefined;
	const runner = createTmuxRunner(env);
	if (!runner) return undefined;
	return new OmpWatermark(emit, {
		pane,
		run: args => runner.runSync(args, { timeoutMs: 500 }) !== undefined,
	});
}
