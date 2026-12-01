import * as readline from "node:readline";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { accountHelp } from "../cli/command-help";
import { promptLine } from "../cli/oauth-terminal";
import { accountDbPath, addAccount, describeAccounts, removeAccount } from "../config/personal-accounts";

export default class Account extends Command {
	static description = accountHelp.description;
	static args = {
		action: Args.string({ required: true, options: ["add", "list", "remove"], description: "Account action" }),
		target: Args.string({ description: "claude or chatgpt to add; label or provider id to remove" }),
	};
	static flags = { name: Flags.string({ description: "Display name (defaults to account email)" }) };

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Account);
		const dbPath = accountDbPath();
		if (args.action !== "add") {
			if (flags.name || (args.action === "list" ? args.target : !args.target))
				throw new Error(`Usage: omp account ${args.action}${args.action === "list" ? "" : " <name>"}`);
			console.log(
				args.action === "list"
					? await describeAccounts(dbPath)
					: `Removed ${await removeAccount(dbPath, args.target!)}.`,
			);
			return;
		}
		const kind = args.target;
		if (kind !== "claude" && kind !== "chatgpt")
			throw new Error("Usage: omp account add claude|chatgpt [--name <label>]");
		// No readline output: never echo the pasted authorization code into the SSH transcript.
		const rl = readline.createInterface({ input: process.stdin, terminal: Boolean(process.stdin.isTTY) });
		const abort = new AbortController();
		const cancel = () => abort.abort(new Error("Login cancelled"));
		rl.once("SIGINT", cancel);
		rl.once("close", cancel);
		process.once("SIGINT", cancel);
		try {
			const provider = await addAccount(dbPath, kind, flags.name, {
				signal: abort.signal,
				onAuth: ({ url }) => console.log(`Open this URL in your browser to sign in:\n${url}`),
				onPrompt: prompt => {
					console.log(prompt.message);
					return promptLine(rl, "", abort.signal);
				},
				onManualCodeInput: signal => {
					console.log("Paste the final redirect URL or authorization code:");
					return promptLine(rl, "", signal);
				},
			});
			console.log(`Added ${provider}. Pick a model in /model.`);
		} catch (error) {
			if (abort.signal.aborted || (error instanceof Error && error.message.includes("cancelled"))) {
				console.error("Login cancelled. No account was added.");
				process.exitCode = 130;
				return;
			}
			throw error;
		} finally {
			process.off("SIGINT", cancel);
			rl.close();
		}
	}
}
