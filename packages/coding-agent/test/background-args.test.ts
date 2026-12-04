import { describe, expect, it } from "bun:test";
import { BACKGROUND_USAGE, parseBackgroundArgs } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/background";

describe("parseBackgroundArgs", () => {
	it("treats a lone quoted word and the same unquoted text as the same input", () => {
		expect(parseBackgroundArgs(' "fix the build" ')).toEqual({ name: undefined, input: "fix the build" });
		expect(parseBackgroundArgs("fix the build")).toEqual({ name: undefined, input: "fix the build" });
	});

	it("reads --name as a separate word or --name=value, then the input", () => {
		expect(parseBackgroundArgs('--name ui "restyle the panel"')).toEqual({ name: "ui", input: "restyle the panel" });
		expect(parseBackgroundArgs("--name=ui restyle the panel")).toEqual({ name: "ui", input: "restyle the panel" });
	});

	it("keeps text verbatim when a quote is not the whole input", () => {
		expect(parseBackgroundArgs('rename "a b" to c')).toEqual({ name: undefined, input: 'rename "a b" to c' });
		expect(parseBackgroundArgs('"one" and "two"')).toEqual({ name: undefined, input: '"one" and "two"' });
	});

	it("does not treat a --name after the input as a flag", () => {
		expect(parseBackgroundArgs("run it --name x")).toEqual({ name: undefined, input: "run it --name x" });
	});

	it.each([
		["", "needs an input"],
		["--name ui", "needs an input"],
		['--name ui ""', "needs an input"],
		['"unterminated', "unterminated quote"],
		["--name", "--name needs a name"],
		["--name --other x", "--name needs a name"],
		["--name a/b x", "Invalid name"],
		[`--name ${"a".repeat(41)} x`, "Invalid name"],
		["--name a --name b x", "only once"],
		["--nme ui x", "Unknown /background flag --nme"],
	])("rejects %j with a message that names the problem", (args, message) => {
		const result = parseBackgroundArgs(args);
		expect(typeof result).toBe("string");
		expect(result).toContain(message);
	});

	it("points at the usage line on a missing input", () => {
		expect(parseBackgroundArgs("")).toContain(BACKGROUND_USAGE);
	});
});
