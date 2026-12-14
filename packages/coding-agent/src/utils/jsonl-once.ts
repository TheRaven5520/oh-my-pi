import * as net from "node:net";

/**
 * One request, one response line over a Unix socket or named pipe: the
 * framing shared by Central's chat hosts and Collab's local registry. Each
 * caller keeps its own authentication, error codes and response shape.
 */

export type JsonlQueryResult =
	| { status: "ok"; response: Record<string, unknown> }
	/** Nothing listens (ENOENT/ECONNREFUSED): the host process is gone. */
	| { status: "dead" }
	/** Any other socket error, or the peer closed before a full line. */
	| { status: "unavailable" }
	| { status: "timeout" }
	| { status: "too_large" }
	/** The first line is not a JSON object. */
	| { status: "invalid" };

export interface JsonlQueryOptions {
	timeoutMs: number;
	/** Response bytes allowed before the first newline is seen. */
	maxBytes: number;
	/** Half-close after the request so the server sees EOF. */
	halfClose?: boolean;
}

/** Collects bytes up to the first newline, counting each chunk once. */
class FirstLine {
	readonly #chunks: Buffer[] = [];
	#bytes = 0;

	constructor(readonly maxBytes: number) {}

	/** The complete first line, `null` once over the limit, otherwise undefined. */
	push(chunk: Buffer): string | null | undefined {
		this.#bytes += chunk.length;
		if (this.#bytes > this.maxBytes) return null;
		const newline = chunk.indexOf(10);
		if (newline < 0) {
			this.#chunks.push(chunk);
			return undefined;
		}
		this.#chunks.push(chunk.subarray(0, newline));
		return Buffer.concat(this.#chunks).toString("utf8");
	}
}

/** Connect, send `frame` (one line, newline included), and read one bounded response line. */
export function queryJsonlOnce(endpoint: string, frame: string, options: JsonlQueryOptions): Promise<JsonlQueryResult> {
	const { promise, resolve } = Promise.withResolvers<JsonlQueryResult>();
	const socket = net.createConnection({ path: endpoint });
	const line = new FirstLine(options.maxBytes);
	let done = false;
	const finish = (result: JsonlQueryResult): void => {
		if (done) return;
		done = true;
		clearTimeout(timer);
		socket.destroy();
		resolve(result);
	};
	const timer = setTimeout(() => finish({ status: "timeout" }), options.timeoutMs);
	socket.once("connect", () => {
		if (options.halfClose) socket.end(frame);
		else socket.write(frame);
	});
	socket.on("data", (chunk: Buffer) => {
		if (done) return;
		const text = line.push(chunk);
		if (text === null) return finish({ status: "too_large" });
		if (text === undefined) return;
		let response: unknown;
		try {
			response = JSON.parse(text);
		} catch {
			return finish({ status: "invalid" });
		}
		finish(
			response && typeof response === "object"
				? { status: "ok", response: response as Record<string, unknown> }
				: { status: "invalid" },
		);
	});
	socket.once("error", error => {
		const code = (error as NodeJS.ErrnoException).code;
		finish({ status: code === "ENOENT" || code === "ECONNREFUSED" ? "dead" : "unavailable" });
	});
	socket.once("close", () => finish({ status: "unavailable" }));
	return promise;
}

export interface JsonlServeOptions {
	/** Request bytes allowed before the first newline; more destroys the socket. */
	maxBytes: number;
	/** Destroy the connection after this long, answered or not. */
	timeoutMs?: number;
}

/**
 * Hand the first request line of a server-side connection to `handle` once.
 * Socket errors and oversize requests destroy the connection; later bytes are ignored.
 */
export function serveJsonlOnce(socket: net.Socket, options: JsonlServeOptions, handle: (line: string) => void): void {
	const line = new FirstLine(options.maxBytes);
	let handled = false;
	if (options.timeoutMs !== undefined) {
		const timer = setTimeout(() => socket.destroy(), options.timeoutMs);
		timer.unref();
		socket.once("close", () => clearTimeout(timer));
	}
	socket.on("error", () => socket.destroy());
	socket.on("data", (chunk: Buffer) => {
		if (handled) return;
		const text = line.push(chunk);
		if (text === undefined) return;
		handled = true;
		if (text === null) socket.destroy();
		else handle(text);
	});
}
