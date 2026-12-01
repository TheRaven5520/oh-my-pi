import { accountDbPath, addAccount, describeAccounts, removeAccount } from "../../config/personal-accounts";
import type { InteractiveModeContext } from "../../modes/types";
import { openPath } from "../../utils/open";
import { errorMessage, parseSubcommand } from "./parse";

const pasteTip = "Over SSH, paste the final redirect URL with /login <url>. Press Esc to cancel.";

async function signIn(ctx: InteractiveModeContext, dbPath: string, kind: "claude" | "chatgpt", label?: string) {
	const manual = ctx.oauthManualInput;
	const first = manual.tryClaimInput(kind);
	if (!first) throw new Error("An OAuth login is already waiting for a callback. Complete or cancel it first.");
	// Reserve before starting the provider, which can fail before requesting input.
	void first.promise.catch(() => {});
	let claim = first;
	let requested = false;
	const waitForInput = () => {
		if (requested) {
			const retry = manual.tryClaimInput(kind);
			if (!retry) throw new Error("Another login is waiting for input.");
			claim = retry;
			ctx.showWarning(`Invalid redirect. ${pasteTip}`);
		}
		requested = true;
		return claim.promise;
	};
	const abort = new AbortController();
	const previousEscape = ctx.editor.onEscape;
	const cancel = () => {
		abort.abort();
		claim.clear("Login cancelled");
	};
	ctx.editor.onEscape = cancel;
	try {
		return await addAccount(dbPath, kind, label, {
			signal: abort.signal,
			onAuth: ({ url, launchUrl }) => {
				ctx.showStatus(`Sign in to ${kind}:\n${url}\n${pasteTip}`, { dim: false });
				openPath(launchUrl ?? url);
			},
			onPrompt: waitForInput,
			onManualCodeInput: waitForInput,
		});
	} finally {
		claim.clear();
		if (ctx.editor.onEscape === cancel) ctx.editor.onEscape = previousEscape;
	}
}

export async function handlePersonalAccount(args: string, ctx: InteractiveModeContext) {
	const { verb, rest } = parseSubcommand(args);
	const dbPath = accountDbPath(ctx.settings.getAgentDir());
	try {
		if ((!verb || verb === "list") && !rest) {
			ctx.showStatus(await describeAccounts(dbPath));
			return;
		}
		let message: string;
		if (verb === "remove" && rest) {
			message = `Removed ${await removeAccount(dbPath, rest)}.`;
		} else if (verb === "add") {
			const { verb: kind, rest: label } = parseSubcommand(rest);
			if (kind !== "claude" && kind !== "chatgpt") throw new Error("Usage: /account add claude|chatgpt [label]");
			message = `Added ${await signIn(ctx, dbPath, kind, label || undefined)}. Pick a model in /model.`;
		} else {
			throw new Error("Usage: /account [list | add claude|chatgpt [label] | remove <id|label>]");
		}
		await ctx.session.modelRegistry.refresh("offline");
		ctx.showStatus(message);
	} catch (error) {
		ctx.showWarning(errorMessage(error));
	}
}
