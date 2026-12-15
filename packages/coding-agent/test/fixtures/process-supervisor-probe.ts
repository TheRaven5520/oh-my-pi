import * as fs from "node:fs";
import {
	isSupervisedChildProcess,
	RELOAD_SEND_ENV,
	requestSupervisedRefresh,
	runProcessSupervisor,
	SUPERVISED_REFRESH_EXIT_CODE,
	WRAPPER_ALLOW_HOME_ARG,
} from "../../src/process-supervisor";

const args = process.argv.slice(2);
const commandArgs = args[0] === WRAPPER_ALLOW_HOME_ARG ? args.slice(1) : args;
// Set by the test for the run that refreshes twice; counts refreshed generations.
const marker = process.env.OMP_SUPERVISOR_PROBE_MARKER;

if (!isSupervisedChildProcess()) {
	process.exitCode = await runProcessSupervisor();
} else if (commandArgs[0] === "initial") {
	process.stdout.write(`${JSON.stringify({ phase: "initial", pid: process.pid, ppid: process.ppid })}\n`);
	// The first refresh carries a message to send; a later one does not.
	const sent = await requestSupervisedRefresh("/tmp/omp-supervisor-probe.jsonl", process.cwd(), "send-1");
	process.exit(sent ? SUPERVISED_REFRESH_EXIT_CODE : 2);
} else {
	process.stdout.write(
		`${JSON.stringify({
			phase: "refreshed",
			pid: process.pid,
			ppid: process.ppid,
			args,
			internalRefresh: process.env.OMP_INTERNAL_REFRESH,
			sendId: process.env[RELOAD_SEND_ENV] ?? null,
		})}\n`,
	);
	if (marker && !fs.existsSync(marker)) {
		fs.writeFileSync(marker, "");
		const sent = await requestSupervisedRefresh("/tmp/omp-supervisor-probe.jsonl", process.cwd());
		process.exit(sent ? SUPERVISED_REFRESH_EXIT_CODE : 2);
	}
}
