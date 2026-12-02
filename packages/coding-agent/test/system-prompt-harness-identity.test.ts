import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveDelegationBias } from "@oh-my-pi/pi-catalog/compat/delegation";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { resolveHarnessIdentity } from "@oh-my-pi/pi-coding-agent/task/prompt-policy";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const ANTIGRAVITY_IDENTITY =
	"You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.";
const OMP_ROLE = "You are omp's trusted coding assistant.";
const OMP_CFG = "`cfg://`: omp settings;";
const SPRILICRED_GOOGLE_URL = "https://sprilicred.test/google/v1";
const TEMPLATE_PATH = path.resolve(import.meta.dir, "../src/prompts/system/system-prompt.md");

function responsesModel(provider: string, id: string): Model<"openai-responses"> {
	return buildModel({
		id,
		name: id,
		api: "openai-responses",
		provider,
		baseUrl: SPRILICRED_GOOGLE_URL,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
}

function bundled(provider: Parameters<typeof getBundledModels>[0], match: (model: Model) => boolean): Model {
	const model = getBundledModels(provider).find(match);
	if (!model) throw new Error(`no bundled ${provider} model matched`);
	return model;
}

describe("harness identity per model", () => {
	let tempDir = "";

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-harness-identity-"));
	});

	afterEach(() => {
		removeSyncWithRetries(tempDir);
	});

	function render(model: Model, options: { systemPromptTemplate?: string } = {}) {
		return buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: ["read", "write"],
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			activeRepoContext: null,
			settingsApproval: true,
			model: `${model.provider}/${model.id}`,
			harnessIdentity: resolveHarnessIdentity(model),
			...options,
		});
	}

	it("classifies every Gemini route as antigravity and everything else as omp", () => {
		for (const id of ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon"]) {
			expect(resolveHarnessIdentity(responsesModel("sprilicred-google", id))).toBe("antigravity");
		}
		expect(resolveHarnessIdentity(bundled("google", m => m.id.startsWith("gemini-")))).toBe("antigravity");
		expect(resolveHarnessIdentity(bundled("openrouter", m => m.id.startsWith("google/gemini-")))).toBe("antigravity");
		expect(resolveHarnessIdentity(bundled("anthropic", m => m.id.startsWith("claude-")))).toBe("omp");
		expect(resolveHarnessIdentity(bundled("openai", m => m.id.startsWith("gpt-")))).toBe("omp");
		expect(resolveHarnessIdentity(bundled("openrouter", m => m.id.startsWith("google/gemma-")))).toBe("omp");
		expect(resolveHarnessIdentity(undefined)).toBe("omp");
	});

	it("gives a Gemini model the Antigravity identity and none of omp's self-identity lines", async () => {
		const { systemPrompt } = await render(responsesModel("sprilicred-google", "gemini-4-neon"));
		const text = systemPrompt.join("\n\n");
		expect(text).toContain(`§ Role\n${ANTIGRAVITY_IDENTITY}\n`);
		expect(text).not.toContain(OMP_ROLE);
		expect(text).not.toContain("omp's");
		expect(text).not.toContain(OMP_CFG);
		expect(text).toContain("`cfg://`: harness settings;");
	});

	it("renders Anthropic and OpenAI prompts byte-identical to the pre-Antigravity template", async () => {
		const current = await Bun.file(TEMPLATE_PATH).text();
		const block = /\{\{#if antigravityIdentity\}\}\n[^\n]*\n\{\{else\}\}\n([^\n]*)\n\{\{\/if\}\}\n/;
		expect(current).toMatch(block);
		const previousTemplate = current.replace(block, "$1\n");
		expect(previousTemplate).toContain(`§ Role\n${OMP_ROLE}\n`);

		for (const model of [
			bundled("anthropic", m => m.id.startsWith("claude-")),
			bundled("openai", m => m.id.startsWith("gpt-")),
		]) {
			const now = await render(model);
			const before = await render(model, { systemPromptTemplate: previousTemplate });
			expect(now.systemPrompt).toEqual(before.systemPrompt);
			const text = now.systemPrompt.join("\n\n");
			expect(text).toContain(OMP_ROLE);
			expect(text).toContain(OMP_CFG);
			expect(text).not.toContain("Antigravity");
		}
	});

	it("changes only prompt text on the wire: same URL, headers, and credential for Gemini and non-Gemini", async () => {
		type Captured = { url: string; headers: Record<string, string>; body: string };
		async function send(model: Model<"openai-responses">): Promise<Captured> {
			let captured: Captured | undefined;
			const fetchMock: FetchImpl = async (url, init) => {
				captured = {
					url: String(url instanceof Request ? url.url : url),
					headers: Object.fromEntries(new Headers(init?.headers).entries()),
					body: typeof init?.body === "string" ? init.body : "",
				};
				const done = {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 1,
							output_tokens: 1,
							total_tokens: 2,
							input_tokens_details: { cached_tokens: 0 },
						},
					},
				};
				return new Response(`data: ${JSON.stringify(done)}\n\n`, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				});
			};
			const { systemPrompt } = await render(model);
			const context: Context = { systemPrompt, messages: [{ role: "user", content: "ping", timestamp: 0 }] };
			const stream = streamSimple(model, context, {
				apiKey: "sk-sprilicred-test",
				fetch: fetchMock,
				sessionId: "s1",
			});
			for await (const event of stream) {
				if (event.type === "done" || event.type === "error") break;
			}
			if (!captured) throw new Error("no request captured");
			return captured;
		}

		const gemini = await send(responsesModel("sprilicred-google", "gemini-4-neon"));
		const other = await send(responsesModel("sprilicred-google", "gpt-5"));

		expect(gemini.body).toContain(ANTIGRAVITY_IDENTITY);
		expect(gemini.body).not.toContain(OMP_ROLE);
		expect(other.body).toContain(OMP_ROLE);
		expect(other.body).not.toContain("Antigravity");

		expect(gemini.url).toBe(other.url);
		expect(gemini.url.startsWith(SPRILICRED_GOOGLE_URL)).toBe(true);
		const { "content-length": _gl, ...geminiHeaders } = gemini.headers;
		const { "content-length": _ol, ...otherHeaders } = other.headers;
		expect(geminiHeaders).toEqual(otherHeaders);
		expect(geminiHeaders.authorization).toBe("Bearer sk-sprilicred-test");
		for (const [name, value] of Object.entries(geminiHeaders)) {
			expect(`${name}: ${value}`).not.toMatch(/antigravity|goog|cloudcode|deepmind/i);
		}
	});
});

describe("AgentSession harness-identity prompt refresh", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let tempDir: string;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-harness-identity-session-"));
		authStorage = await AuthStorage.create(path.join(tempDir, "auth.db"));
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterEach(async () => {
		if (session) {
			await session.dispose();
			session = undefined;
		}
		authStorage.close();
		removeSyncWithRetries(tempDir);
	});

	it("rebuilds a hidden-model prompt when switching between Gemini and non-Gemini with the same task policy", async () => {
		const all = modelRegistry.getAll();
		const pair = all
			.filter(model => resolveHarnessIdentity(model) === "omp")
			.flatMap(omp =>
				all
					.filter(
						model =>
							resolveHarnessIdentity(model) === "antigravity" &&
							resolveDelegationBias(model) === resolveDelegationBias(omp),
					)
					.slice(0, 1)
					.map(gemini => [omp, gemini] as const),
			)[0];
		if (!pair) throw new Error("Expected a Gemini and a non-Gemini model with the same delegation bias");
		const [ompModel, geminiModel] = pair;
		authStorage.keys.setRuntime(ompModel.provider, "key-a");
		authStorage.keys.setRuntime(geminiModel.provider, "key-b");

		let rebuildCount = 0;
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: ompModel, systemPrompt: ["initial"], tools: [], messages: [] },
		});
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, includeModelInPrompt: false }),
			modelRegistry,
			toolRegistry: new Map(),
			rebuildSystemPrompt: async () => {
				rebuildCount++;
				return { systemPrompt: [resolveHarnessIdentity(session?.model)] };
			},
		});

		await session.setModel(geminiModel);
		expect(rebuildCount).toBe(1);
		expect(session.agent.state.systemPrompt).toEqual(["antigravity"]);
	});
});
