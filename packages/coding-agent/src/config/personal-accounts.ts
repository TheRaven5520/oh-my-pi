import * as path from "node:path";
import { AuthStorage, type OAuthCredential } from "@oh-my-pi/pi-ai/auth-storage";
import { refreshOAuthToken } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthController, OAuthCredentials } from "@oh-my-pi/pi-ai/oauth/types";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";

export function accountSource(provider: string): "anthropic" | "openai-codex" | undefined {
	if (provider.startsWith("account-claude-")) return "anthropic";
	if (provider.startsWith("account-chatgpt-")) return "openai-codex";
	return undefined;
}

/** A separate instance of the local credential store, never opened by broker serve/migrate. */
export function accountDbPath(agentDir?: string) {
	return path.join(path.dirname(getAgentDbPath(agentDir)), "accounts.db");
}

export async function withAccountStore<T>(dbPath: string, fn: (storage: AuthStorage) => T | Promise<T>): Promise<T> {
	const storage = await AuthStorage.create(dbPath);
	try {
		await storage.credentials.reload();
		return await fn(storage);
	} finally {
		storage.close();
	}
}

function listAccounts(storage: AuthStorage) {
	return storage.credentials.list().flatMap(({ provider, credential }) => {
		const source = accountSource(provider);
		return source && credential.type === "oauth" && credential.accountLabel
			? [{ provider, source, label: credential.accountLabel }]
			: [];
	});
}

export async function describeAccounts(dbPath: string): Promise<string> {
	return withAccountStore(
		dbPath,
		storage =>
			listAccounts(storage)
				.map(account => `${account.provider}\t${account.label}`)
				.join("\n") || "No personal accounts.",
	);
}

export async function removeAccount(dbPath: string, target: string): Promise<string> {
	return withAccountStore(dbPath, async storage => {
		const accounts = listAccounts(storage);
		const byId = accounts.find(account => account.provider === target);
		const matches = byId ? [byId] : accounts.filter(account => account.label === target);
		if (matches.length !== 1)
			throw new Error(
				matches.length
					? "Ambiguous label; use the provider id from the account list."
					: "Personal account not found.",
			);
		await storage.credentials.remove(matches[0].provider);
		return matches[0].provider;
	});
}

type AccountKind = "claude" | "chatgpt";

export async function addAccount(
	dbPath: string,
	kind: AccountKind,
	name: string | undefined,
	callbacks: OAuthController,
): Promise<string> {
	const login = getProviderDefinition(kind === "claude" ? "anthropic" : "openai-codex")?.login;
	if (!login) throw new Error(`No OAuth flow for ${kind}.`);
	let credential: OAuthCredentials | string;
	try {
		credential = await login(callbacks);
	} catch (error) {
		if (callbacks.signal?.aborted || (error instanceof Error && error.message.includes("cancelled")))
			throw new Error("Login cancelled");
		// Provider exchange errors can contain the raw response body.
		throw new Error("Personal account sign-in failed. Check the provider sign-in and redirect, then try again.");
	}
	if (callbacks.signal?.aborted) throw new Error("Login cancelled");
	if (typeof credential === "string") throw new Error("Expected a subscription login.");
	return storeAccount(dbPath, kind, name, credential);
}

export async function storeAccount(
	dbPath: string,
	kind: AccountKind,
	name: string | undefined,
	credential: OAuthCredentials,
): Promise<string> {
	const label = (name ?? credential.email ?? (kind === "claude" ? "Claude" : "ChatGPT")).trim();
	const slug = label
		.normalize("NFKD")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");
	if (!slug || /[\p{Cc}\p{Cf}]/u.test(label)) throw new Error("Use a printable label containing a letter or digit.");
	const provider = `account-${kind}-${slug}`;
	await withAccountStore(dbPath, async storage => {
		if (listAccounts(storage).some(account => account.provider === provider))
			throw new Error(`Account ${provider} already exists; remove it first or use another name.`);
		await storage.credentials.set(provider, {
			type: "oauth",
			...credential,
			authorizedAt: Date.now(),
			accountLabel: label,
		});
	});
	return provider;
}

export async function loadAccountModels(dbPath: string) {
	if (!(await Bun.file(dbPath).exists())) return [];
	return withAccountStore(dbPath, storage =>
		listAccounts(storage).flatMap(({ provider, source, label }) =>
			// Copy the *bundled upstream* endpoint, never a configurable base URL or header override.
			getBundledModels(source).map(model => ({
				...model,
				provider,
				isOAuth: true,
				name: `${model.name} via ${label}`,
			})),
		),
	);
}

export async function getAccountKey(
	dbPath: string,
	provider: string,
	options?: { forceRefresh?: boolean; signal?: AbortSignal },
) {
	const source = accountSource(provider);
	if (!source || !(await Bun.file(dbPath).exists())) return undefined;
	return withAccountStore(dbPath, async storage => {
		const { credential } = await storage.oauth.refreshStored(provider, {
			credentialFromRow: (row: OAuthCredential) => (row.accountLabel ? row : undefined),
			forceRefresh: options?.forceRefresh,
			signal: options?.signal,
			refresh: (current, signal) => refreshOAuthToken(source, current, signal),
		});
		return credential?.access;
	});
}
