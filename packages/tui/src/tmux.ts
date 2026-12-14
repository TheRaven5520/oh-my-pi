import { randomUUID } from "node:crypto";
import { $which } from "@oh-my-pi/pi-utils";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";

const PANE_ID = /^%\d+$/;
const SERVER_SOCKET = /^(\/.+),\d+,\d+$/;

/** Whether `value` is a tmux pane id (`%N`), safe to splice into a tmux command string. */
export function isTmuxPaneId(value: string | undefined): value is string {
	return value !== undefined && PANE_ID.test(value);
}

/** This process's own pane, when `TMUX_PANE` holds a valid pane id. */
export function tmuxPane(env: NodeJS.ProcessEnv = Bun.env): string | undefined {
	const pane = env.TMUX_PANE;
	return isTmuxPaneId(pane) ? pane : undefined;
}

/** The absolute server socket path recorded in `TMUX` (`socket,pid,session`). */
export function tmuxServerSocket(env: NodeJS.ProcessEnv = Bun.env): string | undefined {
	return SERVER_SOCKET.exec(env.TMUX ?? "")?.[1];
}

/** tmux format that is true only while `@option` still names `owner`. */
export function tmuxOwnerGuard(option: string, owner: string): string {
	return `#{==:#{${option}},${owner}}`;
}

export interface TmuxRunOptions {
	/** Kill tmux after this long; omitted means wait for it to exit. */
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Kill tmux once its stdout exceeds this many bytes. */
	maxBuffer?: number;
}

/** One resolved tmux binary, optionally bound to an explicit server socket (`-S`). */
export interface TmuxRunner {
	/** Blocks until tmux exits; its stdout on exit 0, otherwise undefined. Never throws. */
	runSync(args: readonly string[], options?: TmuxRunOptions): string | undefined;
	/** Its stdout; rejects on a failed exit, timeout or abort. */
	run(args: readonly string[], options?: TmuxRunOptions): Promise<string>;
}

/** Resolve `tmux` on `env.PATH` once; undefined when it is not installed. */
export function createTmuxRunner(env: NodeJS.ProcessEnv = Bun.env, socket?: string): TmuxRunner | undefined {
	const tmux = $which("tmux", { PATH: env.PATH });
	if (!tmux) return undefined;
	const prefix = socket ? [tmux, "-S", socket] : [tmux];
	return {
		runSync(args, options) {
			try {
				const result = Bun.spawnSync([...prefix, ...args], {
					env,
					stdin: "ignore",
					stdout: "pipe",
					stderr: "ignore",
					timeout: options?.timeoutMs,
					maxBuffer: options?.maxBuffer,
					killSignal: "SIGKILL",
				});
				return result.exitCode === 0 ? result.stdout.toString() : undefined;
			} catch {
				return undefined;
			}
		},
		async run(args, options) {
			const child = Bun.spawn([...prefix, ...args], {
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
				timeout: options?.timeoutMs,
				signal: options?.signal,
				maxBuffer: options?.maxBuffer,
				killSignal: "SIGKILL",
			});
			const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
			options?.signal?.throwIfAborted();
			if (code !== 0) throw new Error(`tmux ${args[0]} failed with exit code ${code}`);
			return stdout;
		},
	};
}

/**
 * Runs jobs one at a time in submission order, off the caller's stack, so a
 * slow tmux server never blocks a paint and a later command never overtakes
 * an earlier one.
 */
export class TmuxCommandQueue {
	#tail: Promise<void> = Promise.resolve();
	#epoch = 0;
	#running = new AbortController();

	/** Run `job` after every earlier job; `signal` aborts when {@link clear} kills it. */
	push(job: (signal: AbortSignal) => Promise<unknown>): void {
		const epoch = this.#epoch;
		this.#tail = this.#tail
			.then(async () => {
				if (epoch === this.#epoch) await job(this.#running.signal);
			})
			.catch(() => {});
	}

	/** Drop every queued job; `abortRunning` also kills the one in flight. */
	clear(abortRunning = false): void {
		this.#epoch++;
		if (!abortRunning) return;
		this.#running.abort();
		this.#running = new AbortController();
	}
}

/**
 * An OSC 1337 SetUserVar claim on the outer terminal, for an OMP process that
 * reaches tmux over SSH: the outer tmux pipe observer attributes plain OSC to
 * this pane. Renewed every two seconds while held so a crashed process has a
 * bounded lease.
 */
export class RemoteUserVarLease {
	readonly #claim: string;
	#heartbeat: NodeJS.Timeout | undefined;

	constructor(
		readonly emit: (bytes: string) => void,
		readonly key: string,
		readonly owner = `${process.pid}-${randomUUID()}`,
	) {
		this.#claim = setUserVar(key, owner);
	}

	/** Emit the claim now and keep renewing it until {@link release}. */
	hold(): void {
		this.emit(this.#claim);
		this.#heartbeat ??= setInterval(() => this.emit(this.#claim), 2_000);
		this.#heartbeat.unref();
	}

	/** Stop renewing, then emit `key=value` as the release receipt. */
	release(key: string, value: string): void {
		clearInterval(this.#heartbeat);
		this.#heartbeat = undefined;
		this.emit(setUserVar(key, value));
	}
}

/** OSC 1337 SetUserVar with a base64 value (empty stays empty). */
export function setUserVar(key: string, value: string): string {
	return `\x1b]1337;SetUserVar=${key}=${Buffer.from(value).toString("base64")}\x07`;
}

/** Whether the process is running inside a tmux session. */
export function isInsideTmux(env: NodeJS.ProcessEnv = Bun.env): boolean {
	if (env.TMUX) return true;
	// SSH does not forward TMUX when an OMP process runs on a remote host, but
	// the local tmux still owns the pty and advertises that through TERM.
	const term = env.TERM?.toLowerCase() ?? "";
	return term.startsWith("tmux") || term.startsWith("screen");
}

/** Wrap a control sequence in tmux's DCS passthrough envelope. */
export function wrapTmuxPassthrough(payload: string): string {
	return `\x1bPtmux;${payload.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

/** Pass a control sequence through tmux, leaving direct-terminal output unchanged. */
export function wrapTmuxPassthroughIfNeeded(payload: string, env: NodeJS.ProcessEnv = Bun.env): string {
	return isInsideTmux(env) ? wrapTmuxPassthrough(payload) : payload;
}

const CLIENT_TERMTYPE_NAME = /^([A-Za-z][A-Za-z0-9._+-]*)(?=\s|\(|$)/u;
const CLIENT_TERMTYPE_TIMEOUT_MS = 500;
let cachedClientTerminalName: string | null | undefined;

function queryTmuxClientTerminalName(env: NodeJS.ProcessEnv): string | null {
	const stdout = createTmuxRunner(env)?.runSync(["display-message", "-p", "#{client_termtype}"], {
		timeoutMs: CLIENT_TERMTYPE_TIMEOUT_MS,
	});
	return stdout === undefined ? null : (CLIENT_TERMTYPE_NAME.exec(stdout.trim())?.[1] ?? null);
}

/**
 * Resolve the terminal emulator name recorded for this tmux client.
 *
 * tmux overwrites pane identity variables with its own values, but retains the
 * attached client's terminal-type reply in `#{client_termtype}`. The local IPC
 * query runs once per process and degrades to `null` when unavailable.
 */
export function resolveTmuxClientTerminalName(env: NodeJS.ProcessEnv = Bun.env): string | null {
	if (!isInsideTmux(env) || isBunTestRuntime()) return null;
	if (cachedClientTerminalName === undefined) cachedClientTerminalName = queryTmuxClientTerminalName(env);
	return cachedClientTerminalName;
}
