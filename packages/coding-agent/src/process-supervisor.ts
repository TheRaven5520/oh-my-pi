import path from "node:path";

export const SUPERVISOR_CHILD_ENV = "OMP_SUPERVISOR_CHILD";
export const LAUNCHER_OWNS_CLI_ENV = "OMP_LAUNCHER_OWNS_CLI";
export const SUPERVISOR_SPAWN_CWD_ENV = "OMP_SUPERVISOR_SPAWN_CWD";
export const SUPERVISED_REFRESH_EXIT_CODE = 75;
export const WRAPPER_ALLOW_HOME_ARG = "__omp_wrapper_allow_home";
export const WRAPPER_ALLOW_HOME_KEY = Symbol.for("omp.wrapperAllowsHome");
/** One-use id of a message a reload-before-send hands to the next process; set only by the refresh itself. */
export const RELOAD_SEND_ENV = "OMP_RELOAD_SEND_ID";

const REFRESH_MESSAGE_TYPE = "omp-refresh";
const FORWARDED_SIGNALS: readonly NodeJS.Signals[] =
	process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];

type IpcSend = (this: NodeJS.Process, message: unknown, callback?: (error: Error | null) => void) => boolean;
const PROCESS_IPC_SEND: IpcSend | undefined = (process as NodeJS.Process & { send?: IpcSend }).send;

export interface SupervisedRefreshRequest {
	type: typeof REFRESH_MESSAGE_TYPE;
	sessionFile: string;
	cwd: string;
	/** Present only when this refresh carries a message to send; see {@link RELOAD_SEND_ENV}. */
	sendId?: string;
}

export interface SupervisorInvocationSource {
	execPath: string;
	execArgv: readonly string[];
	argv: readonly string[];
	env: NodeJS.ProcessEnv;
}

/**
 * Whether `source` is a compiled release binary. `process.env.PI_COMPILED` is
 * define-folded into release binaries and never present in the real
 * environment, so the live process must read it verbatim; injected sources
 * (tests) carry the marker in their own `env`.
 */
export function isCompiledSource(source: Pick<SupervisorInvocationSource, "env">): boolean {
	if (source === process) return process.env.PI_COMPILED === "true";
	return source.env.PI_COMPILED === "true";
}

export function isSupervisedChildProcess(
	env: NodeJS.ProcessEnv = process.env,
	sender: IpcSend | undefined = PROCESS_IPC_SEND,
): boolean {
	return env[SUPERVISOR_CHILD_ENV] === "true" && sender !== undefined;
}

export function isSupervisedRefreshRequest(value: unknown): value is SupervisedRefreshRequest {
	if (!value || typeof value !== "object") return false;
	const request = value as Partial<SupervisedRefreshRequest>;
	return (
		request.type === REFRESH_MESSAGE_TYPE &&
		typeof request.sessionFile === "string" &&
		path.isAbsolute(request.sessionFile) &&
		typeof request.cwd === "string" &&
		path.isAbsolute(request.cwd) &&
		(request.sendId === undefined || typeof request.sendId === "string")
	);
}

/** Ask the stable launcher parent to replace this child after shutdown. */
export async function requestSupervisedRefresh(sessionFile: string, cwd: string, sendId?: string): Promise<boolean> {
	const sender = PROCESS_IPC_SEND;
	if (!sender || !isSupervisedChildProcess(process.env, sender)) return false;
	if (!path.isAbsolute(sessionFile) || !path.isAbsolute(cwd)) return false;

	const { promise, resolve } = Promise.withResolvers<boolean>();
	try {
		sender.call(
			process,
			{
				type: REFRESH_MESSAGE_TYPE,
				sessionFile,
				cwd,
				...(sendId ? { sendId } : {}),
			} satisfies SupervisedRefreshRequest,
			error => {
				resolve(error == null);
			},
		);
	} catch {
		resolve(false);
	}
	return await promise;
}

/** Re-enter the same source entrypoint, or the same compiled executable. */
export function buildSupervisedChildCommand(source: SupervisorInvocationSource = process): string[] {
	const compiled = isCompiledSource(source);
	// A compiled executable already carries its build-time execArgv (bun embeds
	// `--user-agent=…`); re-passing them would reach the CLI as unknown flags.
	const runtimeArgs = compiled ? [] : source.execArgv;
	const entrypoint = !compiled && source.argv[1] ? [source.argv[1]] : [];
	return [source.execPath, ...runtimeArgs, ...entrypoint, ...source.argv.slice(2)];
}

/**
 * Keep one small parent between the interactive shell and the replaceable CLI.
 * The shell waits on this process for the whole session lifetime; every refresh
 * replaces only its child, so process depth and retained memory stay constant.
 */
export async function runProcessSupervisor(source: SupervisorInvocationSource = process): Promise<number> {
	const command = buildSupervisedChildCommand(source);
	let argv = command.slice(command.length - source.argv.slice(2).length);
	const wrapperAllowsHome = argv[0] === WRAPPER_ALLOW_HOME_ARG;
	const commandPrefix = command.slice(0, command.length - argv.length);
	let childCwd = process.cwd();
	let refreshed = source.env.OMP_INTERNAL_REFRESH === "true";
	// A direct relaunch may have started this supervisor; its first child gets that id once.
	let sendId = source.env[RELOAD_SEND_ENV];
	let child: Bun.Subprocess | undefined;

	const signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
	for (const signal of FORWARDED_SIGNALS) {
		const handler = (): void => {
			try {
				child?.kill(signal);
			} catch {}
		};
		signalHandlers.push([signal, handler]);
		process.on(signal, handler);
	}

	try {
		for (;;) {
			let refreshRequest: SupervisedRefreshRequest | undefined;
			const env: NodeJS.ProcessEnv = {
				...source.env,
				[SUPERVISOR_CHILD_ENV]: "true",
				[LAUNCHER_OWNS_CLI_ENV]: "true",
				OMP_LAUNCH_CWD: childCwd,
			};
			if (refreshed) env.OMP_INTERNAL_REFRESH = "true";
			else delete env.OMP_INTERNAL_REFRESH;
			// Only the child started by this exact refresh may send the held message.
			if (sendId) env[RELOAD_SEND_ENV] = sendId;
			else delete env[RELOAD_SEND_ENV];

			const spawnCwd = isCompiledSource(source) ? childCwd : source.env[SUPERVISOR_SPAWN_CWD_ENV] || childCwd;
			child = Bun.spawn({
				cmd: [...commandPrefix, ...argv],
				cwd: spawnCwd,
				env,
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				serialization: "advanced",
				ipc(message) {
					if (!refreshRequest && isSupervisedRefreshRequest(message)) refreshRequest = message;
				},
			});

			const exitCode = await child.exited;
			child = undefined;
			if (exitCode !== SUPERVISED_REFRESH_EXIT_CODE || !refreshRequest) return exitCode;

			argv = [...(wrapperAllowsHome ? [WRAPPER_ALLOW_HOME_ARG] : []), "--resume", refreshRequest.sessionFile];
			childCwd = refreshRequest.cwd;
			refreshed = true;
			sendId = refreshRequest.sendId;
		}
	} finally {
		for (const [signal, handler] of signalHandlers) process.off(signal, handler);
		if (child) {
			try {
				child.kill();
			} catch {}
		}
	}
}
