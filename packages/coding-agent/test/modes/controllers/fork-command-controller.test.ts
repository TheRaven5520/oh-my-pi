import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { Effort, type Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { ForkCommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/fork-command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions, CreateAgentSessionResult } from "@oh-my-pi/pi-coding-agent/sdk";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";

const model = { provider: "anthropic", id: "claude-sonnet-4-5" } as Model;

/** Minimal fork session covering what the controller drives. */
function createForkStub() {
	const agentMessages: AgentMessage[] = [];
	const persisted: unknown[] = [];
	let finishTurn = () => {};
	let idle: Promise<void> = Promise.resolve();
	const session = {
		agent: {
			appendMessage: vi.fn((message: AgentMessage) => {
				agentMessages.push(message);
			}),
		},
		sessionManager: { appendMessage: vi.fn((message: unknown) => persisted.push(message)) },
		setTodoPhases: vi.fn(),
		isStreaming: false,
		subscribe: vi.fn(() => () => {}),
		subscribeRunState: vi.fn(() => () => {}),
		prompt: vi.fn(async () => {}),
		waitForIdle: vi.fn(() => idle),
		abort: vi.fn(async () => {}),
		dispose: vi.fn(async () => {}),
	};
	return {
		session,
		agentMessages,
		persisted,
		/** Keep waitForIdle() pending, as while the reporting turn is still finishing. */
		holdIdle() {
			const pending = Promise.withResolvers<void>();
			idle = pending.promise;
			finishTurn = pending.resolve;
		},
		finishTurn() {
			finishTurn();
		},
	};
}

function createHarness() {
	const tempDir = TempDir.createSync("@omp-fork-controller-");
	const parentFile = path.join(tempDir.path(), "parent.jsonl");
	const artifactsDir = parentFile.slice(0, -6);
	const session = {
		isStreaming: false,
		agent: { promptCacheKey: undefined },
		model,
		sessionId: "parent-session",
		configuredThinkingLevel: vi.fn(() => undefined),
		systemPrompt: ["system prompt"],
		getEnabledToolNames: vi.fn(() => ["read", "edit", "hub"]),
		modelRegistry: { authStorage: {} },
		getAgentId: vi.fn(() => undefined),
		sendCustomMessage: vi.fn(async () => {}),
	} as unknown as InteractiveModeContext["session"];
	const getSessionFile = vi.fn((): string | undefined => parentFile);
	const ensureOnDisk = vi.fn(async () => {});
	const sessionManager = {
		getSessionFile,
		getCwd: vi.fn(() => tempDir.path()),
		getArtifactsDir: vi.fn(() => artifactsDir),
		getSessionId: vi.fn(() => "parent-local-session"),
		ensureOnDisk,
		flush: vi.fn(async () => {}),
	} as unknown as InteractiveModeContext["sessionManager"];
	const showStatus = vi.fn();
	const showError = vi.fn();
	const ctx = {
		session,
		sessionManager,
		settings: Settings.isolated({}),
		showStatus,
		showError,
		focusAgentSession: vi.fn(async () => {}),
	} as unknown as InteractiveModeContext;
	const cloneManager = { appendCustomEntry: vi.fn(), close: vi.fn(async () => {}) } as unknown as SessionManager;
	const forkSpy = vi.spyOn(SessionManager, "forkFrom").mockResolvedValue(cloneManager);
	const fork = createForkStub();
	let options: CreateAgentSessionOptions | undefined;
	const createSessionSpy = vi.spyOn(sdkModule, "createAgentSession").mockImplementation(async received => {
		const opts: CreateAgentSessionOptions = received ?? {};
		options = opts;
		// The SDK registers the agent before handing back its session.
		AgentRegistry.global().register({
			id: opts.agentId ?? "",
			displayName: opts.agentDisplayName ?? "fork",
			kind: "sub",
			parentId: opts.parentAgentId,
			session: fork.session as unknown as AgentSession,
			sessionFile: path.join(artifactsDir, `${opts.agentId}.jsonl`),
			status: "idle",
		});
		return { session: fork.session } as unknown as CreateAgentSessionResult;
	});
	const sends: { from: string; to: string; body: string; forkReport?: { done: boolean } }[] = [];
	vi.spyOn(IrcBus.global(), "send").mockImplementation(async message => {
		sends.push(message);
		return { to: message.to, outcome: "injected" };
	});
	return {
		tempDir,
		artifactsDir,
		ctx,
		forkSpy,
		createSessionSpy,
		ensureOnDisk,
		showStatus,
		showError,
		getSessionFile,
		fork,
		sends,
		get options() {
			if (!options) throw new Error("createAgentSession was not called");
			return options;
		},
		handBack(): CustomTool {
			const tool = options?.customTools?.find(t => t.name === "hand_back");
			if (!tool) throw new Error("hand_back was not provided to the fork");
			return tool as CustomTool;
		},
	};
}

function forkIds(): string[] {
	return AgentRegistry.global()
		.list()
		.filter(ref => ref.id.startsWith("Fork-"))
		.map(ref => ref.id);
}

describe("ForkCommandController", () => {
	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		vi.restoreAllMocks();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	it("forks the transcript into the parent artifacts and sends the request to the fork, not the main chat", async () => {
		const h = createHarness();
		const controller = new ForkCommandController(h.ctx);

		await controller.start("check the flaky test");

		expect(h.forkSpy).toHaveBeenCalledWith(
			expect.any(String),
			h.tempDir.path(),
			h.artifactsDir,
			undefined,
			expect.objectContaining({ sessionFile: expect.stringMatching(/Fork-.+\.jsonl$/), copyArtifacts: false }),
		);
		const [forkId] = forkIds();
		expect(forkId).toBeDefined();
		expect(h.options.parentAgentId).toBe(MAIN_AGENT_ID);
		expect(h.options.agentDisplayName).toBe("check the flaky test");
		expect(h.fork.session.prompt).toHaveBeenCalledWith("check the flaky test", { attribution: "user" });
		expect(h.ctx.session.sendCustomMessage).not.toHaveBeenCalled();
		expect(h.ctx.focusAgentSession).not.toHaveBeenCalled();
		// The fork's role is persisted, so a revived fork still knows the main chat's work is not its own.
		expect(h.fork.persisted).toEqual([expect.objectContaining({ role: "developer" })]);
		expect(h.fork.agentMessages).toEqual([expect.objectContaining({ role: "developer" })]);
		expect(AgentLifecycleManager.global().has(forkId ?? "")).toBe(true);
	});

	it("opens a bare fork directly so the user can talk to it", async () => {
		const h = createHarness();
		const controller = new ForkCommandController(h.ctx);

		await controller.start("");

		const [forkId] = forkIds();
		expect(h.ctx.focusAgentSession).toHaveBeenCalledWith(forkId);
		expect(h.fork.session.prompt).not.toHaveBeenCalled();
	});

	it("keeps a reported fork available after its turn until explicitly closed", async () => {
		const h = createHarness();
		const controller = new ForkCommandController(h.ctx);
		await controller.start("investigate");
		const [forkId = ""] = forkIds();
		h.fork.holdIdle();

		const result = await h
			.handBack()
			.execute("call-1", { message: "Fixed it in foo.ts", done: true }, undefined, {} as never);
		expect(result.details).toEqual({ delivered: true, done: true });
		expect(h.sends).toEqual([
			{ from: forkId, to: MAIN_AGENT_ID, body: "Fixed it in foo.ts", forkReport: { done: true } },
		]);
		h.fork.finishTurn();
		await h.fork.session.waitForIdle();
		expect(controller.has(forkId)).toBe(true);
		expect(forkIds()).toEqual([forkId]);
		expect(AgentLifecycleManager.global().has(forkId)).toBe(true);
		expect(h.fork.session.dispose).not.toHaveBeenCalled();

		await h.handBack().execute("call-2", { message: "Follow-up finding", done: true }, undefined, {} as never);
		expect(h.sends[1]?.body).toBe("Follow-up finding");
		expect(await controller.close(forkId)).toBe(true);
		expect(controller.has(forkId)).toBe(false);
		expect(forkIds()).toEqual([]);
		expect(h.fork.session.dispose).toHaveBeenCalled();
	});

	it("keeps the fork open when the main session cannot receive the report", async () => {
		const h = createHarness();
		const controller = new ForkCommandController(h.ctx);
		await controller.start("investigate");
		const [forkId = ""] = forkIds();
		vi.spyOn(IrcBus.global(), "send").mockResolvedValue({ to: MAIN_AGENT_ID, outcome: "failed", error: "gone" });

		const result = await h.handBack().execute("call-1", { message: "done", done: true }, undefined, {} as never);

		expect(result.details).toEqual({ delivered: false, done: true });
		expect(controller.has(forkId)).toBe(true);
		expect(forkIds()).toEqual([forkId]);
	});

	it("closes every fork when the main session changes", async () => {
		const h = createHarness();
		const controller = new ForkCommandController(h.ctx);
		await controller.start("one");

		await controller.dispose();

		expect(forkIds()).toEqual([]);
		expect(h.fork.session.dispose).toHaveBeenCalled();
	});

	describe("sendBackground", () => {
		function backgroundIds(): string[] {
			return AgentRegistry.global()
				.list()
				.filter(ref => ref.id.startsWith("background"))
				.map(ref => ref.id);
		}

		it("creates background-<name> once, snapshots main, and sends the input without giving it hand_back", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);

			await controller.sendBackground("ui", "restyle the panel");

			expect(backgroundIds()).toEqual(["background-ui"]);
			expect(h.forkSpy).toHaveBeenCalledWith(
				expect.any(String),
				h.tempDir.path(),
				h.artifactsDir,
				undefined,
				expect.objectContaining({ sessionFile: expect.stringMatching(/background-ui-.+\.jsonl$/) }),
			);
			expect(h.options.agentDisplayName).toBe("background-ui");
			expect(h.options.parentAgentId).toBe(MAIN_AGENT_ID);
			expect(h.options.customTools?.some(tool => tool.name === "hand_back") ?? false).toBe(false);
			expect(h.fork.session.prompt).toHaveBeenCalledWith("restyle the panel", {
				attribution: "user",
				streamingBehavior: "steer",
			});
			// The role notice is persisted and names the read/ask channels back to main.
			expect(h.fork.persisted).toEqual([
				expect.objectContaining({
					role: "developer",
					content: expect.stringMatching(/cause="background"[\s\S]*history:\/\/Main[\s\S]*agent:\/\/Main/),
				}),
			]);
			expect(h.ctx.focusAgentSession).not.toHaveBeenCalled();
			expect(AgentLifecycleManager.global().has("background-ui")).toBe(true);
		});

		it("uses the plain id background without a name", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);

			await controller.sendBackground(undefined, "tidy imports");

			expect(backgroundIds()).toEqual(["background"]);
		});

		it("reuses the chat for later inputs and steers it when it is mid-turn", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);
			await controller.sendBackground("ui", "first");
			h.showStatus.mockClear();

			await controller.sendBackground("ui", "second");
			h.fork.session.isStreaming = true;
			await controller.sendBackground("ui", "third");

			expect(h.forkSpy).toHaveBeenCalledTimes(1);
			expect(h.createSessionSpy).toHaveBeenCalledTimes(1);
			expect(h.fork.session.prompt).toHaveBeenCalledTimes(3);
			expect(h.fork.session.prompt).toHaveBeenNthCalledWith(1, "first", expect.anything());
			expect(h.fork.session.prompt).toHaveBeenNthCalledWith(2, "second", expect.anything());
			expect(h.fork.session.prompt).toHaveBeenNthCalledWith(3, "third", expect.anything());
			expect(h.showStatus).toHaveBeenNthCalledWith(1, "Sent to background-ui");
			expect(h.showStatus).toHaveBeenNthCalledWith(2, "Steered background-ui's running turn");
		});

		it("keeps named chats independent", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);

			await controller.sendBackground("ui", "a");
			await controller.sendBackground("docs", "b");

			expect(backgroundIds().sort()).toEqual(["background-docs", "background-ui"]);
			expect(h.forkSpy).toHaveBeenCalledTimes(2);
		});

		it("creates a fresh chat from the current main after the old one was closed", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);
			await controller.sendBackground("ui", "a");
			expect(await controller.close("background-ui")).toBe(true);

			await controller.sendBackground("ui", "b");

			expect(h.forkSpy).toHaveBeenCalledTimes(2);
			const files = h.forkSpy.mock.calls.map(call => call[4]?.sessionFile);
			expect(new Set(files).size).toBe(2);
			expect(backgroundIds()).toEqual(["background-ui"]);
		});

		it("reports a second send while the first open is still in flight instead of opening twice", async () => {
			const h = createHarness();
			const controller = new ForkCommandController(h.ctx);
			const release = Promise.withResolvers<void>();
			h.ensureOnDisk.mockReturnValueOnce(release.promise);

			const first = controller.sendBackground("ui", "a");
			await controller.sendBackground("ui", "b");
			expect(h.showError).toHaveBeenCalledWith(expect.stringContaining("still starting"));
			release.resolve();
			await first;

			expect(h.forkSpy).toHaveBeenCalledTimes(1);
			expect(h.fork.session.prompt).toHaveBeenCalledTimes(1);
		});

		it("shows an error and creates nothing when the session is not persisted", async () => {
			const h = createHarness();
			h.getSessionFile.mockReturnValue(undefined);
			const controller = new ForkCommandController(h.ctx);

			await controller.sendBackground("ui", "a");

			expect(h.showError).toHaveBeenCalledWith("/background requires a persisted session.");
			expect(backgroundIds()).toEqual([]);
		});
	});
});

describe("ForkCommandController with a real child session", () => {
	const originalAgentDir = process.env.PI_CODING_AGENT_DIR;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
	});
	afterEach(() => {
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
		__resetDirsFromEnvForTests();
	});

	function bundled(id: string): Model {
		const found = getBundledModel("anthropic", id);
		if (!found) throw new Error(`Expected bundled anthropic/${id}`);
		return found;
	}

	/**
	 * Run `/fork` from a real main session that started on `transcriptModel`
	 * (its saved transcript model), has a different configured default role,
	 * and then switched live; return the real child session's state.
	 */
	async function forkFromLiveParent(
		settingsTier: "none" | "priority",
		switchLive: (parent: AgentSession, liveModel: Model) => Promise<void>,
	) {
		using tempDir = TempDir.createSync("@omp-fork-inheritance-");
		const cwd = tempDir.path();
		const agentDir = tempDir.join("agent");
		// The child session resolves agent-scoped state through the global agent dir.
		setAgentDir(agentDir);
		const transcriptModel = bundled("claude-haiku-4-5");
		const defaultRoleModel = bundled("claude-sonnet-4-5");
		const liveModel = bundled("claude-opus-4-5");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"));
		const settings = Settings.isolated({
			defaultThinkingLevel: "low",
			"tier.anthropic": settingsTier,
			"task.enableLsp": false,
			"compaction.enabled": false,
		});
		settings.setModelRole("default", `${defaultRoleModel.provider}/${defaultRoleModel.id}`);
		const sessionManager = SessionManager.create(cwd, tempDir.join("sessions"));
		const { session: parent } = await sdkModule.createAgentSession({
			cwd,
			agentDir,
			authStorage,
			modelRegistry,
			settings,
			sessionManager,
			model: transcriptModel,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			skipPythonPreflight: true,
			toolNames: ["read"],
		});
		const focusAgentSession = vi.fn(async (_id: string) => {});
		const showError = vi.fn();
		const ctx = {
			session: parent,
			sessionManager,
			settings,
			showStatus: vi.fn(),
			showError,
			focusAgentSession,
		} as unknown as InteractiveModeContext;
		const controller = new ForkCommandController(ctx);
		try {
			await switchLive(parent, liveModel);
			await controller.start("");

			expect(showError).not.toHaveBeenCalled();
			const forkId = focusAgentSession.mock.calls[0]?.[0] ?? "";
			const child = AgentRegistry.global().get(forkId)?.session;
			if (!child) throw new Error("fork child session was not registered");
			expect(child).not.toBe(parent);
			return {
				liveModel: `${liveModel.provider}/${liveModel.id}`,
				model: `${child.model?.provider}/${child.model?.id}`,
				configuredThinkingLevel: child.configuredThinkingLevel(),
				thinkingLevel: child.thinkingLevel,
				serviceTierByFamily: { ...child.serviceTierByFamily },
			};
		} finally {
			await controller.dispose();
			await parent.dispose();
			authStorage.close();
		}
	}

	it("inherits the main chat's live model, effort, and raised tier over its transcript, default role, and settings", async () => {
		const child = await forkFromLiveParent("none", async (parent, liveModel) => {
			// An ephemeral switch (prewalk, context promotion) is the live
			// model a transcript restore skips: it would bring back the saved haiku entry.
			await parent.setModelTemporary(liveModel, Effort.High, { ephemeral: true });
			parent.setServiceTierFamily("anthropic", "priority");
		});

		expect(child.model).toBe(child.liveModel);
		expect(child.configuredThinkingLevel).toBe(Effort.High);
		expect(child.thinkingLevel).toBe(Effort.High);
		expect(child.serviceTierByFamily).toEqual({ anthropic: "priority" });
	}, 30_000);

	it("keeps a tier the main chat turned off even when settings still enable it", async () => {
		const child = await forkFromLiveParent("priority", async (parent, liveModel) => {
			await parent.setModelTemporary(liveModel, Effort.High, { ephemeral: true });
			expect(parent.serviceTierByFamily).toEqual({ anthropic: "priority" });
			parent.setServiceTierFamily("anthropic", undefined);
		});

		expect(child.model).toBe(child.liveModel);
		expect(child.serviceTierByFamily).toEqual({});
	}, 30_000);
});
