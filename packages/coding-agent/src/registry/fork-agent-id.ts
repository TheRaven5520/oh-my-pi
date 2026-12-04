/**
 * `/fork` chats register as `Fork-<snowflake>` agents and `/background` chats as `background` or
 * `background-<name>`; both have `<id>.jsonl` transcripts in the parent artifacts dir and are owned by
 * the fork controller.
 */
const FORK_ID_PATTERN = /^(?:Fork-[A-Za-z0-9_-]+|background(?:-[A-Za-z0-9_-]+)?)$/;

/** Whether an agent id belongs to a `/fork` or `/background` chat. */
export function isForkAgentId(id: string): boolean {
	return FORK_ID_PATTERN.test(id);
}

/** Whether a transcript file name belongs to a `/fork` or `/background` chat, which its controller owns rather than the resume scan. */
export function isForkTranscriptName(name: string): boolean {
	return name.endsWith(".jsonl") && isForkAgentId(name.slice(0, -".jsonl".length));
}
