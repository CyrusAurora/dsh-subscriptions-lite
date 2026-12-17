/**
 * dsh-cursor-subscription — use a Cursor subscription inside DeepSeek Harness.
 *
 * Host side: PKCE browser login against Cursor's OAuth endpoints, token
 * refresh, an `LlmAdapter` that speaks the Cursor Agent protocol
 * (`agent.v1.AgentService/Run` over HTTP/2 with Connect framing), model
 * discovery via `GetUsableModels`, and a loopback RPC channel for the web
 * client.
 *
 * The Cursor Agent protocol is reverse-engineered and undocumented; wire
 * details are kept in the `proto.js` companion module and the message
 * builders/parsers below. Field numbers were verified against the live API
 * and the vendored `agent.v1` protobuf schemas published by community
 * projects (see README).
 *
 * Core adapter vendored from @xcli-code/dsh-cursor-subscription 0.6.12-mod.6
 * (MIT), itself a fork of dsh-cursor-subscription 0.6.12. Local changes:
 * unified Subscriptions provider wiring, isolation for timeline-report and
 * auto-review purposes, and updated integration tests. See
 * THIRD_PARTY_NOTICES.
 */
import z from "@deepseek-ai/schemastery";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { ToolCallId, LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import http2 from "node:http2";
import http from "node:http";
import https from "node:https";
import { spawn } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { encodeValue, decodeValue, Reader, Writer } from "./proto.js";
import { providerSettings } from "../settings.js";
import { addRefresher, controllers, setRuntime } from "../state.js";

/**
 * Read this package's own version from the manifest beside `lib/`.
 * @returns the manifest version, or undefined when it cannot be read.
 */
function readVersion() {
	try {
		return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
	} catch {
		/* An unreadable manifest leaves the version unknown instead of failing the plugin. */
		return undefined;
	}
}
/** Build version the settings panel prints; undefined when the manifest is unreadable. */
export const VERSION = readVersion();

//#region native fetch
/**
 * DSH web replaces the ambient `fetch` with an MCP `createFetchWithInit`
 * wrapper whose `baseFetch` is undefined in the host process, so any consumer
 * of the global `fetch` throws `baseFetch is not a function`. Cursor usage /
 * refresh / model discovery go through HTTP, so this module uses Node's own
 * `http`/`https` to talk to the upstream directly instead of trusting the
 * host-injected `fetch`. It exposes the small Fetch subset these callers use.
 *
 * `redirect: "follow"` (the default) stays on the same host. Each hop uses
 * `http` or `https` for that hop's own URL, so a protocol change is not sent
 * with the first hop's client. A redirect to another host is returned as that
 * 3xx response: the session cookie and body are not forwarded.
 */
export async function nativeFetch(url, init = {}) {
	const target = new URL(url);
	const method = (init.method ?? "GET").toUpperCase();
	const body = init.body === undefined ? undefined : isBytes(init.body) ? Buffer.from(init.body) : String(init.body);
	const headers = sanitizeHeaders(init.headers);

	const request = (u, redirect) =>
		new Promise((resolve, reject) => {
			const client = u.protocol === "https:" ? https : http;
			const req = client.request(
				u,
				{
					method,
					headers,
					signal: init.signal,
				},
				(res) => {
					const chunks = [];
					res.on("data", (chunk) => chunks.push(chunk));
					res.on("end", () => {
						const data = Buffer.concat(chunks);
						const status = res.statusCode ?? 0;
						if ((redirect === "error" || redirect === "manual") && status >= 300 && status < 400) {
							reject(new Error(`HTTP ${status} from ${u.origin}${u.pathname}`));
							return;
						}
						const location = res.headers.location;
						if ((redirect ?? "follow") === "follow" && location && status >= 300 && status < 400) {
							const next = new URL(location, u);
							if (sameHostRedirect(u, next)) {
								resolve({ redirect: next });
								return;
							}
						}
						resolve({
							response: makeResponse(status, res, data),
						});
					});
				},
			);
			req.on("error", reject);
			if (body !== undefined) req.write(body);
			req.end();
		});

	let u = target;
	for (let hops = 0; ; hops++) {
		const result = await request(u, init.redirect);
		if (result.redirect !== undefined) {
			if (hops >= 6) throw new Error(`too many redirects from ${target.href}`);
			u = result.redirect;
			continue;
		}
		return result.response;
	}
}

/** Follow only an http(s) URL on the same host (hostname and port). */
function sameHostRedirect(from, next) {
	return (next.protocol === "http:" || next.protocol === "https:") && next.host === from.host;
}

function isBytes(value) {
	return value instanceof Uint8Array || (typeof value !== "string" && ArrayBuffer.isView(value));
}

function sanitizeHeaders(headers) {
	if (headers === undefined) return undefined;
	const out = {};
	for (const [key, value] of Object.entries(headers)) {
		if (value === undefined) continue;
		out[key] = value;
	}
	return out;
}

function makeResponse(status, res, data) {
	const text = async () => data.toString("utf8");
	return {
		ok: status >= 200 && status < 300,
		status,
		statusText: res.statusMessage ?? "",
		headers: {
			get: (name) => res.headers[String(name).toLowerCase()] ?? null,
		},
		text: async () => text(),
		json: async () => JSON.parse(await text()),
		arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
	};
}
//#endregion

//#region constants
export const name = "cursor-subscription";
export const inject = ["llm", "credentials", "connection", "attachments"];

export const PROVIDER = "cursor-subscription";
export const CREDENTIAL_REF = credentialRef("CURSOR_SUBSCRIPTION_OAUTH");
export const CHANNEL = "/cursor-subscription";
/** Connection registry options: accept the account channel from loopback Hosts only. */
const LOOPBACK_RPC = Object.freeze({ authority: "loopback" });

export const CURSOR_BASE_URL = "https://api2.cursor.sh";
export const CURSOR_LOGIN_URL = "https://cursor.com/loginDeepControl";
export const CURSOR_AUTH_ORIGIN = "https://cursor.com";
export const CURSOR_POLL_PATH = "/auth/poll";
export const CURSOR_REFRESH_PATH = "/auth/exchange_user_api_key";
export const CURSOR_RUN_PATH = "/agent.v1.AgentService/Run";
export const CURSOR_MODELS_PATH = "/agent.v1.AgentService/GetUsableModels";

/** Cursor dashboard usage endpoints (authenticated with the session cookie). */
export const USAGE_API_ORIGIN = "https://cursor.com";
export const USAGE_URL = `${USAGE_API_ORIGIN}/api/usage`;
export const USAGE_SUMMARY_URL = `${USAGE_API_ORIGIN}/api/usage-summary`;
export const USAGE_TEAMS_URL = `${USAGE_API_ORIGIN}/api/dashboard/teams`;
export const USAGE_AGGREGATED_URL = `${USAGE_API_ORIGIN}/api/dashboard/get-aggregated-usage-events`;
export const USAGE_TTL_MS = 60 * 1000;
/** Cap the per-model spend list returned to the settings panel. */
export const MAX_USAGE_MODELS = 20;

/** Client version reported to the Agent service; bump when Cursor requires it. */
export const CURSOR_CLIENT_VERSION = "cli-2026.02.13-41ac335";
/** Keep-alive heartbeats while an agent run is streaming. */
export const HEARTBEAT_INTERVAL_MS = 5000;
/** How long an agent run may stay completely silent before we abort. */
export const STREAM_IDLE_TIMEOUT_MS = 120 * 1000;
/** How long a run may keep sending heartbeats without any real content. */
export const STREAM_PROGRESS_TIMEOUT_MS = 60 * 1000;
/**
 * How long a checkpoint file may sit unused before a restart stops resuming it.
 * Cursor's agent CLI and the IDE agent both drop an idle store root after the
 * same seven days (`staleStoreRootMaxIdleMs`, default `7 * 864e5`). The
 * in-memory copy uses this same window.
 */
export const SESSION_DISK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * How long the in-memory checkpoint and its open tool connection stay usable.
 * A shorter memory window dropped a live checkpoint, and closed its tool
 * connection, while this file and Cursor's own store were still valid.
 */
export const SESSION_STATE_TTL_MS = SESSION_DISK_TTL_MS;
/** Skip a checkpoint file larger than this rather than block the turn on it. */
export const SESSION_DISK_MAX_BYTES = 32 * 1024 * 1024;
/** Stop one Cursor Run before an unconstrained agent can loop forever. */
export const MAX_TOOL_ROUNDS = 200;
/**
 * Stop continuing a run that keeps streaming without a new checkpoint.
 * Two such attempts match the point at which cursor-agent stops automatic resume.
 */
export const MAX_BARREN_RESUME_ATTEMPTS = 2;
/**
 * Stop continuing a run that still has no user-visible answer.
 * A new checkpoint does not reset this. Two attempts means the first stall
 * resumes once, and the next unanswered attempt finishes as an error.
 * An empty provider completion counts toward the same budget.
 */
export const MAX_UNANSWERED_RESUME_ATTEMPTS = 2;

/**
 * Whether this attempt may open another Cursor run.
 *
 * The counters are the values this attempt would take after it is counted.
 * A step that already delivered an answer keeps the checkpoint rule: a new
 * checkpoint may continue, and two attempts with none stop. A step with no
 * answer stops after {@link MAX_UNANSWERED_RESUME_ATTEMPTS} even when every
 * attempt brought a checkpoint.
 *
 * A tool-result writeback that ends with no user-visible answer is still
 * unanswered: sealing it as a completed turn left DSH conversations with an
 * empty body and no further step unless a goal round restarted the work. A
 * stall on that step resumes for the same reason.
 *
 * @param {{ dshHandoff: boolean, terminalErrorEmitted: boolean, upstreamAborted: boolean, hasPayload: boolean, providerCompleted: boolean, answerDelivered: boolean, attemptCheckpoint: boolean, unansweredResumes: number, barrenResumes: number, toolWriteback?: boolean, streamFailure?: string }} state
 * @returns {boolean}
 */
export function cursorResumeAllowed(state) {
	if (state.dshHandoff || state.terminalErrorEmitted || state.upstreamAborted || !state.hasPayload) return false;
	// A summarize_action is not a conversation turn. Once it finishes or returns
	// a checkpoint, another Run resumes that summary into the visible reply, and
	// text from that Run is counted as this summary's own text. A stream that
	// dies before either result can send the same summarize_action again.
	if (state.summarizing && (state.providerCompleted || state.summaryCaptured || state.summaryFailed || state.attemptCheckpoint)) return false;
	if (state.providerCompleted && state.answerDelivered) return false;
	if (!state.answerDelivered && state.unansweredResumes >= MAX_UNANSWERED_RESUME_ATTEMPTS) return false;
	if (!state.attemptCheckpoint && state.barrenResumes >= MAX_BARREN_RESUME_ATTEMPTS) return false;
	return true;
}

/**
 * The only decision for how one Cursor step ends.
 *
 * `stop` requires an answer the user can read, or a provider completion that
 * already delivered one. A DSH tool handoff ends as `tool-calls`. An empty
 * tool-result writeback is not a completed answer: it resumes while
 * {@link cursorResumeAllowed} says so, then finishes as an error. Native tool
 * notices, token deltas, heartbeats, and checkpoints are not inputs: they are
 * not an answer and not a handoff.
 *
 * @param {{ providerCompleted: boolean, answerDelivered: boolean, dshHandoff: boolean, terminalErrorEmitted: boolean, toolWriteback?: boolean, streamFailure?: string, grpcFailure?: { message: string, code: string }, canResume: boolean }} facts
 * @returns {{ type: "resume" } | { type: "finished" } | { type: "finish", reason: { kind: string, failure?: { message: string, code: string } } }}
 */
export function decideCursorStepOutcome(facts) {
	if (facts.terminalErrorEmitted) return { type: "finished" };
	if (facts.dshHandoff) return { type: "finish", reason: { kind: "tool-calls" } };
	if (facts.providerCompleted && facts.answerDelivered) return { type: "finish", reason: { kind: "stop" } };
	if (facts.canResume) return { type: "resume" };
	if (facts.providerCompleted) {
		return {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "Cursor ended the turn before producing an answer",
					code: "CURSOR_ERROR",
				},
			},
		};
	}
	if (!facts.answerDelivered) {
		if (facts.grpcFailure) return { type: "finish", reason: { kind: "error", failure: facts.grpcFailure } };
		if (facts.streamFailure) {
			return {
				type: "finish",
				reason: {
					kind: "error",
					failure: { message: facts.streamFailure, code: classifyCursorError(facts.streamFailure) },
				},
			};
		}
		return {
			type: "finish",
			reason: {
				kind: "error",
				failure: {
					message: "Cursor stream ended before the turn finished",
					code: "CURSOR_PROTOCOL",
				},
			},
		};
	}
	if (facts.grpcFailure) return { type: "finish", reason: { kind: "error", failure: facts.grpcFailure } };
	return { type: "finish", reason: { kind: "stop" } };
}
/**
 * How long a tool-call step keeps reading after `mcpArgs` for the frames that
 * close the burst (sibling calls, blob writes, checkpoint). Sibling calls of
 * one burst arrive within ~100 ms of each other.
 */
export const TOOL_CALL_SETTLE_MS = 500;
export const DEFAULT_RETRY_COUNT = 0;
export const DEFAULT_RETRY_INTERVAL_MS = 1000;
export const DEFAULT_RETRY_HTTP_STATUS_CODES = Object.freeze([408, 425, 429, 500, 502, 503, 504]);
/**
 * Extra connections after the HTTP/2 session dies before response headers.
 * `retryCount` applies only to HTTP statuses from a response that already
 * started, and its default is 0. This failure means the stream was still
 * pending, so Cursor never saw the request.
 */
export const CONNECT_FAILURE_RETRIES = 2;
/**
 * Rebuild the Cursor conversation from the DSH history on every step instead of
 * resuming the conversation Cursor keeps server-side.
 *
 * A plugin whose transport re-sends its own message history — as the standard
 * function-calling ones do — hands the model the same explicit history at every
 * step. Delegating that history to Cursor's server instead is what a Cursor turn
 * was observed to re-derive from: the step re-stated its goal, re-read its goal
 * and rewrote its plan while its tool calls kept succeeding. Off by default: a
 * rebuild re-sends the whole transcript each step, and Cursor has no
 * provider-side compaction to bound it.
 */
export const DEFAULT_REPLAY_HISTORY_EACH_STEP = false;
/**
 * Let Cursor run web search and page fetch on its own servers during a Run.
 * The model asks through `InteractionQuery`; approving delegates the work to
 * Cursor, which injects the sources back into the same turn. On by default.
 */
export const DEFAULT_WEB_SEARCH = true;
/**
 * Let Cursor generate an image on its own servers during a Run.
 * The model asks through `InteractionQuery` field 12; approving delegates the
 * draw to Cursor. Cursor refuses the draw when `workspace_paths` and
 * `project_folder` are both empty, then writes the file back through its own
 * file exec. The file is stored at the path Cursor asked for. The bytes also
 * go to the attachment service, and the reply gains an assistant image block.
 * On by default. There is no RequestContext flag for this tool.
 */
export const DEFAULT_IMAGE_GENERATION = true;
/**
 * Answer Cursor's own file, search, and shell calls through the matching DSH
 * tools. Cursor's model is trained on its native tools, so answering them (and
 * reading images and PDFs as bytes, which DSH's text-only `read` cannot) keeps
 * the model on the tools it already knows, at the price of stepping outside
 * DSH's standard tool system. Off restores the plain behaviour: every native
 * tool call is declined and the model is pointed at the DSH tools. On by
 * default.
 */
export const DEFAULT_NATIVE_TOOLS = true;
/**
 * Name the registered DSH tool in a declined native call's reason.
 * A completed simulation is left unchanged: success results have no spare
 * sentence, and file, command, and page bodies are not annotated. On by default.
 */
export const DEFAULT_GUIDE_TO_DSH_TOOLS = true;
/**
 * Settings namespace. DSH derives a plugin's settings section from its own
 * profile entry, so this has to keep matching the entry id in
 * `cordis.patch.yml`: it is the namespace `describe` and `update` are keyed by.
 */
export const SETTINGS_NAMESPACE = "cursor-subscription";
/**
 * Editable runtime settings. Every field is `.volatile()`: the Loader parses a
 * volatile field into a live reference that is updated in place when the
 * settings page saves, which is what carries a saved value into a Cursor run
 * that is already in flight. On DSH 0.1.7 a Config without a volatile field
 * produces no settings section at all, so none of these may lose the marker.
 */
export const Config = z.object({
	maxToolRounds: z.number().step(1).min(1).max(1000).default(MAX_TOOL_ROUNDS).volatile(),
	retryCount: z.number().step(1).min(0).max(10).default(DEFAULT_RETRY_COUNT).volatile(),
	retryIntervalMs: z.number().step(1).min(0).max(300_000).default(DEFAULT_RETRY_INTERVAL_MS).volatile(),
	retryHttpStatusCodes: z.array(z.number().step(1).min(400).max(599)).default([...DEFAULT_RETRY_HTTP_STATUS_CODES]).volatile(),
	replayHistoryEachStep: z.boolean().default(DEFAULT_REPLAY_HISTORY_EACH_STEP).volatile(),
	webSearch: z.boolean().default(DEFAULT_WEB_SEARCH).volatile(),
	imageGeneration: z.boolean().default(DEFAULT_IMAGE_GENERATION).volatile(),
	nativeTools: z.boolean().default(DEFAULT_NATIVE_TOOLS).volatile(),
	nativeRead: z.boolean().default(true).volatile(),
	nativeWrite: z.boolean().default(true).volatile(),
	nativeGrep: z.boolean().default(true).volatile(),
	nativeList: z.boolean().default(true).volatile(),
	nativeShell: z.boolean().default(true).volatile(),
	nativeFetch: z.boolean().default(true).volatile(),
	guideToDshTools: z.boolean().default(DEFAULT_GUIDE_TO_DSH_TOOLS).volatile(),
});
/** Refresh the access token this early before its JWT expiry. */
export const REFRESH_AHEAD_MS = 5 * 60 * 1000;
/** Default access-token lifetime when the JWT has no usable exp claim. */
export const DEFAULT_TOKEN_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * Context window assumed for a model until a checkpoint reports its real one
 * (`token_details.max_tokens`).
 */
export const DEFAULT_CONTEXT_WINDOW = 200000;
/**
 * Output DSH sets aside from the window when it decides to compact. Cursor's
 * agent protocol takes no output cap, so nothing is ever sent for it; the
 * figure only has to cover one reply, and a larger one just compacts sooner.
 */
export const DEFAULT_MAX_TOKENS = 16384;

/**
 * Read one Config field. DSH 0.1.7 delivers a `.volatile()` field to the plugin
 * as a reference whose `get()` returns the value the settings page last saved —
 * the Loader keeps that one object and writes into it, so reading it per call
 * is what makes a saved edit visible. Tests and the frozen fallback pass
 * ordinary values, so both shapes are accepted here.
 * @param value Config field as delivered by the Loader, or a plain value.
 * @returns The current plain value.
 */
function readConfigField(value) {
	return typeof value?.get === "function" ? value.get() : value;
}

export function resolveCursorSettings(input = {}) {
	const maxToolRounds = readConfigField(input.maxToolRounds) ?? MAX_TOOL_ROUNDS;
	const retryCount = readConfigField(input.retryCount) ?? DEFAULT_RETRY_COUNT;
	const retryIntervalMs = readConfigField(input.retryIntervalMs) ?? DEFAULT_RETRY_INTERVAL_MS;
	const retryHttpStatusCodes = readConfigField(input.retryHttpStatusCodes) ?? DEFAULT_RETRY_HTTP_STATUS_CODES;
	const replayHistoryEachStep = readConfigField(input.replayHistoryEachStep) ?? DEFAULT_REPLAY_HISTORY_EACH_STEP;
	const webSearch = readConfigField(input.webSearch) ?? DEFAULT_WEB_SEARCH;
	const imageGeneration = readConfigField(input.imageGeneration) ?? DEFAULT_IMAGE_GENERATION;
	const nativeTools = readConfigField(input.nativeTools) ?? DEFAULT_NATIVE_TOOLS;
	const nativeRead = readConfigField(input.nativeRead) ?? true;
	const nativeWrite = readConfigField(input.nativeWrite) ?? true;
	const nativeGrep = readConfigField(input.nativeGrep) ?? true;
	const nativeList = readConfigField(input.nativeList) ?? true;
	const nativeShell = readConfigField(input.nativeShell) ?? true;
	const nativeFetch = readConfigField(input.nativeFetch) ?? true;
	const guideToDshTools = readConfigField(input.guideToDshTools) ?? DEFAULT_GUIDE_TO_DSH_TOOLS;
	if (!Number.isSafeInteger(maxToolRounds) || maxToolRounds < 1 || maxToolRounds > 1000) {
		throw new Error("cursor-subscription: maxToolRounds must be an integer between 1 and 1000");
	}
	if (!Number.isSafeInteger(retryCount) || retryCount < 0 || retryCount > 10) {
		throw new Error("cursor-subscription: retryCount must be an integer between 0 and 10");
	}
	if (!Number.isSafeInteger(retryIntervalMs) || retryIntervalMs < 0 || retryIntervalMs > 300_000) {
		throw new Error("cursor-subscription: retryIntervalMs must be an integer between 0 and 300000");
	}
	if (!Array.isArray(retryHttpStatusCodes)
		|| retryHttpStatusCodes.some((status) => !Number.isSafeInteger(status) || status < 400 || status > 599)) {
		throw new Error("cursor-subscription: retryHttpStatusCodes must contain only HTTP status integers from 400 to 599");
	}
	if (new Set(retryHttpStatusCodes).size !== retryHttpStatusCodes.length) {
		throw new Error("cursor-subscription: retryHttpStatusCodes must not contain duplicates");
	}
	for (const [name, value] of Object.entries({
		replayHistoryEachStep,
		webSearch,
		imageGeneration,
		nativeTools,
		nativeRead,
		nativeWrite,
		nativeGrep,
		nativeList,
		nativeShell,
		nativeFetch,
		guideToDshTools,
	})) {
		if (typeof value !== "boolean") throw new Error(`cursor-subscription: ${name} must be a boolean`);
	}
	return Object.freeze({
		maxToolRounds,
		retryCount,
		retryIntervalMs,
		retryHttpStatusCodes: Object.freeze([...retryHttpStatusCodes]),
		replayHistoryEachStep,
		webSearch,
		imageGeneration,
		nativeTools,
		nativeRead,
		nativeWrite,
		nativeGrep,
		nativeList,
		nativeShell,
		nativeFetch,
		guideToDshTools,
	});
}

export function shouldRetryHttpStatus(status, retriesUsed, settings) {
	return retriesUsed < settings.retryCount && settings.retryHttpStatusCodes.includes(status);
}

/**
 * The AgentRun socket died before response headers.
 *
 * Node's `ERR_HTTP2_STREAM_CANCEL` says `The pending stream has been canceled`.
 * An empty `(caused by: )` means the session was destroyed with an error whose
 * message is blank. The request was not accepted, so another connection can
 * send it. A caller abort is not one of these.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isRetryableConnectFailure(error) {
	const code = typeof error === "object" && error !== null && typeof error.code === "string" ? error.code : "";
	if (code === "ERR_HTTP2_STREAM_CANCEL" || code === "ECONNRESET" || code === "ECONNREFUSED" || code === "EPIPE" || code === "ETIMEDOUT" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "ECONNABORTED") return true;
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /pending stream has been canceled|Cursor HTTP stream closed before response|workstream closed before accepting/i.test(message);
}

export function isSuccessfulAgentResponse(status, contentType) {
	return status === 200 && /^application\/connect\+proto(?:\s*;|\s*$)/i.test(contentType ?? "");
}

function abortableDelay(ms, signal) {
	if (signal.aborted) return Promise.reject(signal.reason ?? new Error("Cursor retry aborted"));
	if (ms === 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		const timer = setTimeout(done, ms);
		timer.unref?.();
		function done() {
			signal.removeEventListener("abort", aborted);
			resolve();
		}
		function aborted() {
			clearTimeout(timer);
			signal.removeEventListener("abort", aborted);
			reject(signal.reason ?? new Error("Cursor retry aborted"));
		}
		signal.addEventListener("abort", aborted, { once: true });
	});
}
//#endregion

//#region fallback models (used when GetUsableModels is unreachable)
const FALLBACK_MODELS = Object.freeze([
	{ id: "composer-2", name: "Composer 2", contextWindow: 200000 },
	{ id: "claude-4-sonnet", name: "Claude 4 Sonnet", contextWindow: 200000 },
	{ id: "claude-3.5-sonnet", name: "Claude 3.5 Sonnet", contextWindow: 200000 },
	{ id: "claude-sonnet-4", name: "Claude Sonnet 4", contextWindow: 200000 },
	{ id: "gpt-4o", name: "GPT-4o", contextWindow: 128000 },
	{ id: "gpt-4.1", name: "GPT-4.1", contextWindow: 1000000 },
	{ id: "o3", name: "o3", contextWindow: 200000 },
	{ id: "o4-mini", name: "o4-mini", contextWindow: 200000 },
	{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1000000 },
	{ id: "cursor-small", name: "Cursor Small", contextWindow: 200000 },
]);
//#endregion

//#region model ordering
/**
 * Cursor's `GetUsableModels` answers in its own order (newest family first),
 * and that order moves between releases, so the picker would reshuffle on its
 * own. Sort by display name instead, with the id as a tiebreak.
 *
 * The collation is pinned to `"en"` so one build lists the same order on every
 * host locale, and `numeric` so families keep their natural sequence
 * (`GPT-5` before `GPT-10`, `Composer 2` after `Composer 1.5`).
 */
const MODEL_NAME_COLLATOR = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Order model entries by name then id, without mutating the input. */
export function sortModelsByName(models) {
	return [...models].sort((a, b) => {
		const byName = MODEL_NAME_COLLATOR.compare(a?.name ?? "", b?.name ?? "");
		if (byName !== 0) return byName;
		return MODEL_NAME_COLLATOR.compare(a?.id ?? "", b?.id ?? "");
	});
}
//#endregion

//#region credential store
const clone = (value) => (value === undefined ? undefined : structuredClone(value));

function assertOAuthCredential(value) {
	if (value === undefined) return undefined;
	if (
		value === null ||
		typeof value !== "object" ||
		value.type !== "oauth" ||
		typeof value.access !== "string" ||
		value.access.length === 0 ||
		typeof value.refresh !== "string" ||
		value.refresh.length === 0 ||
		typeof value.expires !== "number" ||
		!Number.isFinite(value.expires)
	) {
		throw new Error("Cursor credential store received a malformed OAuth credential");
	}
	return clone(value);
}

function parseOAuthCredential(raw) {
	try {
		return assertOAuthCredential(JSON.parse(raw));
	} catch (error) {
		if (error?.message === "Cursor credential store received a malformed OAuth credential") throw error;
		throw new Error("Cursor credential store contains malformed OAuth JSON", { cause: error });
	}
}

/**
 * Adapt DSH's managed string credential service to Cursor's typed OAuth
 * credential. Write operations are serialized so an older refresh response
 * cannot overwrite a newer rotated token.
 */
export class CursorCredentialStore {
	#chain = Promise.resolve();

	constructor(credentials, ref) {
		if (credentials === undefined || credentials === null) {
			throw new Error("Cursor OAuth requires the DSH credentials service");
		}
		this.credentials = credentials;
		this.ref = ref;
	}

	#enqueue(operation) {
		const current = this.#chain.catch(() => undefined).then(operation);
		const tail = current.catch(() => undefined);
		this.#chain = tail;
		return current;
	}

	async read() {
		const hit = await this.credentials.resolve(this.ref);
		if (hit?.value === undefined || hit.value === "") return undefined;
		return parseOAuthCredential(hit.value);
	}

	async write(credential) {
		const validated = assertOAuthCredential(credential);
		if (validated === undefined) throw new Error("Cursor credential store cannot write an empty credential");
		await this.credentials.set(this.ref, JSON.stringify(validated));
		return clone(validated);
	}

	modify(update) {
		return this.#enqueue(async () => {
			const current = await this.read();
			const next = await update(clone(current));
			if (next === undefined) return current;
			return this.write(next);
		});
	}

	async clear() {
		await this.#enqueue(async () => {
			await this.credentials.unset(this.ref);
		});
	}
}
//#endregion

//#region token helpers
/**
 * Extract a JWT expiry (ms epoch) with a safety margin.
 * Falls back to a default lifetime when the token cannot be parsed.
 */
export function getTokenExpiry(token, now = Date.now) {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || !parts[1]) return now() + DEFAULT_TOKEN_LIFETIME_MS;
		const decoded = JSON.parse(
			Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"),
		);
		if (decoded && typeof decoded === "object" && typeof decoded.exp === "number") {
			return decoded.exp * 1000;
		}
	} catch {}
	return now() + DEFAULT_TOKEN_LIFETIME_MS;
}

/**
 * Decode the `sub` claim of an access token and strip the identity-provider
 * prefix (e.g. `github|user_...` → `user_...`), which is what the dashboard
 * session cookie and the `/api/usage?user=` parameter expect.
 */
export function getTokenSub(token) {
	try {
		const parts = token.split(".");
		if (parts.length !== 3 || !parts[1]) return undefined;
		const decoded = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
		if (typeof decoded?.sub !== "string" || decoded.sub.length === 0) return undefined;
		return decoded.sub.includes("|") ? decoded.sub.split("|").pop() : decoded.sub;
	} catch {
		return undefined;
	}
}
//#endregion

//#region pkce
async function generatePkce() {
	const verifierBytes = new Uint8Array(96);
	globalThis.crypto.getRandomValues(verifierBytes);
	const verifier = Buffer.from(verifierBytes).toString("base64url");
	const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	const challenge = Buffer.from(digest).toString("base64url");
	return { verifier, challenge };
}

/** Build the browser login URL for the PKCE flow. */
export function buildLoginUrl({ challenge, uuid }) {
	const params = new URLSearchParams({ challenge, uuid, mode: "login", redirectTarget: "cli" });
	return `${CURSOR_LOGIN_URL}?${params.toString()}`;
}
//#endregion

//#region external url
/** Validate the only external origin this plugin may launch. */
export function assertCursorAuthUrl(value) {
	let url;
	try {
		url = new URL(value);
	} catch {
		throw new Error("Cursor auth URL is invalid");
	}
	if (url.protocol !== "https:") throw new Error("Cursor auth URL must use HTTPS");
	if (url.origin !== CURSOR_AUTH_ORIGIN || url.username !== "" || url.password !== "") {
		throw new Error("Cursor auth URL must use the cursor.com origin");
	}
	return url.href;
}

/** Return a shell-free native opener command for the current desktop. */
export function commandForCursorAuthUrl(value, platform = process.platform) {
	const url = assertCursorAuthUrl(value);
	if (platform === "win32") return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url], shell: false };
	if (platform === "darwin") return { file: "open", args: [url], shell: false };
	if (platform === "linux") return { file: "xdg-open", args: [url], shell: false };
	throw new Error(`Cursor auth URL opener is unsupported on ${platform}`);
}

export function openCursorAuthUrl(value, options = {}) {
	const command = commandForCursorAuthUrl(value, options.platform);
	const spawnProcess = options.spawn ?? spawn;
	return new Promise((resolve, reject) => {
		const child = spawnProcess(command.file, command.args, {
			detached: true,
			stdio: "ignore",
			windowsHide: true,
			shell: command.shell,
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
//#endregion

//#region auth service
/**
 * Owns the Cursor OAuth lifecycle: PKCE login polling, refresh, and status.
 * Tokens live in the DSH credential store; the browser client only ever sees
 * `{ authenticated, provider, type, expiresAt }`.
 */
export class CursorAuthService {
	constructor(store, options = {}) {
		this.store = store;
		this.fetch = options.fetch ?? nativeFetch;
		this.now = options.now ?? Date.now;
		this.logger = options.logger;
	}

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async status({ signal } = {}) {
		signal?.throwIfAborted();
		const current = await this.store.read();
		if (current === undefined) return { authenticated: false, provider: PROVIDER };
		return {
			authenticated: true,
			provider: PROVIDER,
			type: "oauth",
			expiresAt: current.expires,
		};
	}

	/**
	 * Resolve a usable access token, refreshing first when the stored token is
	 * missing, expired, or about to expire.
	 * @returns {Promise<string>} the bearer token.
	 */
	async accessToken({ signal } = {}) {
		const credential = await this.credential({ signal });
		return credential.access;
	}

	/**
	 * Resolve the stored credential, refreshing first when its token is
	 * missing, expired, or about to expire.
	 * @returns {Promise<{access: string, refresh: string, expires: number}>}
	 */
	async credential({ signal } = {}) {
		signal?.throwIfAborted();
		const current = await this.store.read();
		if (current === undefined) {
			throw new LlmError("Cursor subscription is not signed in", "MISSING_CREDENTIAL");
		}
		if (current.expires - this.now() > REFRESH_AHEAD_MS) return current;
		const refreshed = await this.refresh(current, { signal });
		return refreshed;
	}

	async refresh(current, { signal } = {}) {
		const response = await this.fetch(`${CURSOR_BASE_URL}${CURSOR_REFRESH_PATH}`, {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: `Bearer ${current.refresh}`,
				"content-type": "application/json",
				accept: "application/json",
				"user-agent": "dsh-cursor-subscription/0.1.0",
			},
			body: "{}",
			signal,
		});
		if (!response.ok) {
			this.#log("warn", "token refresh failed (HTTP %s)", response.status);
			if (response.status === 401 || response.status === 403) {
				throw new LlmError("Cursor sign-in needs to be renewed", "INVALID_CREDENTIAL");
			}
			throw new LlmError(`Cursor token refresh failed (HTTP ${response.status})`, "AUTH_FAILED");
		}
		let data;
		try {
			data = await response.json();
		} catch (error) {
			throw new LlmError("Cursor returned an unreadable token response", "AUTH_FAILED", { cause: error });
		}
		if (typeof data?.accessToken !== "string" || data.accessToken.length === 0) {
			throw new LlmError("Cursor sign-in needs to be renewed", "INVALID_CREDENTIAL");
		}
		const next = {
			type: "oauth",
			access: data.accessToken,
			refresh: typeof data.refreshToken === "string" && data.refreshToken.length > 0 ? data.refreshToken : current.refresh,
			expires: getTokenExpiry(data.accessToken, this.now),
		};
		const stored = await this.store.modify((latest) => {
			// Only rotate when the stored credential is still the one we refreshed.
			if (latest === undefined || latest.refresh !== current.refresh) return latest;
			return next;
		});
		return stored ?? next;
	}

	/** Start a login and resolve once the browser flow completes. */
	async login({ interaction, signal }) {
		signal?.throwIfAborted();
		const { verifier, challenge } = await generatePkce();
		const uuid = randomUUID();
		const loginUrl = buildLoginUrl({ challenge, uuid });

		interaction.notify?.({
			type: "auth_url",
			url: assertCursorAuthUrl(loginUrl),
			instructions: "在浏览器中登录 Cursor 并授权后，此页面会自动完成登录。",
		});
		interaction.prompt?.({ type: "text", message: "等待浏览器登录完成…" }).catch(() => {});
		interaction.signal?.throwIfAborted();

		let delay = 1000;
		for (let attempt = 0; attempt < 150; attempt++) {
			await sleep(delay);
			signal?.throwIfAborted();
			interaction.signal?.throwIfAborted();
			let response;
			try {
				response = await this.fetch(`${CURSOR_BASE_URL}${CURSOR_POLL_PATH}?uuid=${encodeURIComponent(uuid)}&verifier=${encodeURIComponent(verifier)}`, {
					redirect: "error",
					headers: { accept: "application/json", "user-agent": "dsh-cursor-subscription/0.1.0" },
					signal,
				});
			} catch (error) {
				this.#log("warn", "login poll request failed on attempt %d: %s", attempt, error?.cause?.code ?? error?.message);
				throw new LlmError("Cursor login poll request failed", "AUTH_FAILED", { cause: error });
			}
			if (response.status === 404) {
				delay = Math.min(delay * 1.2, 10000);
				continue;
			}
			if (!response.ok) {
				this.#log("warn", "login poll returned HTTP %s on attempt %d", response.status, attempt);
				throw new LlmError(`Cursor login poll failed (HTTP ${response.status})`, "AUTH_FAILED");
			}
			const text = await Promise.resolve(response.text()).catch(() => "");
			this.#log("info", "login poll succeeded after %d attempts", attempt);
			let data;
			try {
				data = JSON.parse(text);
			} catch (error) {
				this.#log("warn", "login poll returned unreadable JSON: %s", text.slice(0, 200));
				throw new LlmError("Cursor login returned an unreadable response", "AUTH_FAILED", { cause: error });
			}
			if (typeof data?.accessToken !== "string" || data.accessToken.length === 0) {
				this.#log("warn", "login poll response had no accessToken");
				throw new LlmError("Cursor login returned no access token", "AUTH_FAILED");
			}
			const credential = {
				type: "oauth",
				access: data.accessToken,
				refresh: typeof data.refreshToken === "string" && data.refreshToken.length > 0 ? data.refreshToken : "",
				expires: getTokenExpiry(data.accessToken, this.now),
			};
			try {
				await this.store.modify(() => credential);
			} catch (error) {
				this.#log("error", "failed to store Cursor credential: %s", error?.message);
				throw new LlmError("Cursor login could not store the credential", "AUTH_FAILED", { cause: error });
			}
			return;
		}
		this.#log("warn", "login timed out after 150 poll attempts");
		throw new LlmError("Cursor login timed out", "AUTH_FAILED");
	}

	async logout({ signal } = {}) {
		signal?.throwIfAborted();
		await this.store.clear();
		return this.status({ signal });
	}
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}
//#endregion

//#region login coordinator
const TERMINAL_PHASES = new Set(["authenticated", "failed", "cancelled"]);
const publicClone = (value) => structuredClone(value);
const asObject = (value) => (value !== null && typeof value === "object" ? value : {});
const ok = (value) => ({ ok: true, value });
const badRequest = (message) => ({ ok: false, error: { code: "bad-request", message, details: { issues: [] } } });

const deferred = () => {
	let resolve;
	let reject;
	return {
		promise: new Promise((onResolve, onReject) => {
			resolve = onResolve;
			reject = onReject;
		}),
		resolve,
		reject,
	};
};

/** Own one host-side login without exposing tokens to the browser client. */
export class CursorLoginCoordinator {
	#sessions = new Map();
	#activeId;

	constructor(auth, options = {}) {
		this.auth = auth;
		this.createId = options.createId ?? (() => randomUUID());
		this.logger = options.logger;
	}

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async accountStatus(options) {
		return publicClone(await this.auth.status(options));
	}

	async start() {
		const active = this.#activeId === undefined ? undefined : this.#sessions.get(this.#activeId);
		if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) {
			throw new Error("a Cursor login is already active");
		}
		if (active !== undefined) this.#sessions.delete(active.view.id);
		const id = this.createId();
		const ready = deferred();
		const controller = new AbortController();
		const session = {
			controller,
			ready,
			view: { id, provider: PROVIDER, method: "browser", phase: "starting", authenticated: false },
		};
		this.#sessions.set(id, session);
		this.#activeId = id;
		const publishReady = () => ready.resolve(this.read(id));
		const interaction = {
			signal: controller.signal,
			prompt: async (prompt) => {
				controller.signal.throwIfAborted();
				const answer = deferred();
				session.prompt = answer;
				session.view = { ...session.view, phase: "waiting_input", prompt: publicPrompt(prompt) };
				const abortPrompt = () => answer.reject(controller.signal.reason ?? new Error("login cancelled"));
				controller.signal.addEventListener("abort", abortPrompt, { once: true });
				prompt.signal?.addEventListener("abort", abortPrompt, { once: true });
				publishReady();
				try {
					return await answer.promise;
				} finally {
					controller.signal.removeEventListener("abort", abortPrompt);
					prompt.signal?.removeEventListener("abort", abortPrompt);
					if (session.prompt === answer) session.prompt = undefined;
				}
			},
			notify: (event) => {
				if (controller.signal.aborted) return;
				if (event.type === "auth_url") {
					session.view = {
						...session.view,
						phase: "waiting_browser",
						authUrl: assertCursorAuthUrl(event.url),
						...typeof event.instructions === "string" ? { instructions: event.instructions } : {},
					};
				} else {
					session.view = { ...session.view, message: String(event.message ?? "") };
				}
				publishReady();
			},
		};
		session.run = Promise.resolve()
			.then(() => this.auth.login({ interaction, signal: controller.signal }))
			.then(async () => {
				if (controller.signal.aborted) return;
				const status = await this.auth.status();
				session.view = {
					id,
					provider: PROVIDER,
					method: "browser",
					phase: "authenticated",
					authenticated: status.authenticated === true,
					...typeof status.expiresAt === "number" ? { expiresAt: status.expiresAt } : {},
				};
			})
			.catch((error) => {
				if (controller.signal.aborted) {
					session.view = { id, provider: PROVIDER, method: "browser", phase: "cancelled", authenticated: false };
					return;
				}
				const message = error instanceof Error ? error.message : String(error);
				this.#log("warn", "login failed: %s", message);
				session.view = {
					id,
					provider: PROVIDER,
					method: "browser",
					phase: "failed",
					authenticated: false,
					error: "Cursor login failed",
					...(message ? { detail: message.slice(0, 500) } : {}),
				};
				session.hostError = error;
			})
			.finally(publishReady);
		return ready.promise;
	}

	read(id) {
		const session = this.#sessions.get(id);
		if (session === undefined) throw new Error("unknown Cursor login");
		return publicClone(session.view);
	}

	async cancel(id) {
		const session = this.#sessions.get(id);
		if (session === undefined) throw new Error("unknown Cursor login");
		if (!TERMINAL_PHASES.has(session.view.phase)) {
			session.view = { id, provider: PROVIDER, method: "browser", phase: "cancelled", authenticated: false };
			session.controller.abort(new Error("Cursor login cancelled"));
		}
		await Promise.resolve(session.run).catch(() => undefined);
		return this.read(id);
	}

	async logout(options) {
		if (this.#activeId !== undefined) {
			const active = this.#sessions.get(this.#activeId);
			if (active !== undefined && !TERMINAL_PHASES.has(active.view.phase)) await this.cancel(active.view.id);
		}
		await this.auth.logout(options);
		return this.accountStatus(options);
	}
}

const publicPrompt = (prompt) => ({
	type: prompt.type,
	message: String(prompt.message ?? ""),
	...typeof prompt.placeholder === "string" ? { placeholder: prompt.placeholder } : {},
});

/** Map the loopback-only DSH Connection channel onto the coordinator. */
export function createCursorRpcHandler(coordinator, options = {}) {
	const openExternal = options.openExternal;
	const usageReader = options.usageReader;
	const modelsProvider = options.modelsProvider;
	const settingsController = options.settings;
	const version = options.version ?? VERSION;
	const publicError = (code, message) => ({ ok: false, error: { code, message, details: { issues: [] } } });
	return async (endpoint, payload, signal) => {
		try {
			signal.throwIfAborted();
			const input = asObject(payload);
			// The panel labels itself with the build that is actually serving it, so the
			// version never has to be duplicated into the browser bundle.
			if (endpoint === "version") return ok({ version });
			if (endpoint === "settings") return ok(settingsController.read());
			if (endpoint === "settings/update") {
				if (!Number.isSafeInteger(input.revision) || input.revision < 0) throw new Error("invalid Cursor settings revision");
				const patch = {};
				for (const key of ["maxToolRounds", "retryCount", "retryIntervalMs", "retryHttpStatusCodes", "replayHistoryEachStep", "webSearch", "imageGeneration", "nativeTools", "nativeRead", "nativeWrite", "nativeGrep", "nativeList", "nativeShell", "nativeFetch", "guideToDshTools"]) {
					if (Object.hasOwn(input, key)) patch[key] = input[key];
				}
				return ok(await settingsController.update(patch, input.revision));
			}
			if (endpoint === "status") return ok(await coordinator.accountStatus({ signal }));
			if (endpoint === "usage") {
				try {
					return ok(await usageReader.read({ force: input.force === true, signal }));
				} catch (error) {
					const known = new Set(["Cursor subscription is not signed in", "Cursor sign-in needs to be renewed"]);
					if (error instanceof Error && known.has(error.message)) return publicError("internal", error.message);
					const raw = error instanceof Error ? error.message : "";
					const http = raw.match(/^HTTP (\d{3})\b/);
					const message = http ? `Could not read Cursor usage (HTTP ${http[1]})` : `Could not read Cursor usage: ${raw}`;
					return publicError("internal", message);
				}
			}
			if (endpoint === "models") {
				try {
					return ok({
						models: await modelsProvider.listModelsForRpc({ force: input.force === true, signal }),
						fetchedAt: Date.now(),
					});
				} catch (error) {
					return publicError("internal", error instanceof Error ? error.message : "Could not list Cursor models");
				}
			}
			if (endpoint === "login/start") {
				const started = await coordinator.start();
				if (input.openExternal !== true) return ok(started);
				const url = started.authUrl;
				if (typeof url !== "string" || openExternal === undefined) return ok({ ...started, externalOpened: false });
				try {
					await openExternal(url);
					return ok({ ...started, externalOpened: true });
				} catch {
					return ok({ ...started, externalOpened: false });
				}
			}
			if (endpoint === "login/status") return ok(coordinator.read(input.id));
			if (endpoint === "login/cancel") return ok(await coordinator.cancel(input.id));
			if (endpoint === "logout") {
				const result = await coordinator.logout({ signal });
				usageReader?.clear();
				return ok(result);
			}
			return badRequest(`unknown Cursor auth endpoint: ${endpoint}`);
		} catch (error) {
			if (signal.aborted) throw error;
			const message = error instanceof Error && /^(unknown|unsupported|a Cursor|Cursor login|Cursor auth URL)/.test(error.message)
				? error.message
				: "Cursor request failed";
			return badRequest(message);
		}
	};
}
//#endregion

//#region protobuf message builders (agent.v1 subset)
const textEncoder = new TextEncoder();

function bytesOf(value) {
	return value instanceof Uint8Array ? value : new Uint8Array(value);
}

/**
 * SelectedImage { uuid=2, path=3, dimension=4, mime_type=7, data=8 }.
 * Field 8 is the raw image bytes of the current user message. Conversation
 * history keeps image data as a string, and Cursor does not treat that string
 * as the picture attached to this turn.
 */
function encodeSelectedImage(image) {
	const writer = new Writer();
	if (typeof image.uuid === "string" && image.uuid.length > 0) writer.string(2, image.uuid);
	if (typeof image.path === "string" && image.path.length > 0) writer.string(3, image.path);
	if (Number.isInteger(image.width) && image.width > 0 && Number.isInteger(image.height) && image.height > 0) {
		writer.message(4, new Writer().varint(1, image.width).varint(2, image.height).finish());
	}
	if (typeof image.mimeType === "string" && image.mimeType.length > 0) writer.string(7, image.mimeType);
	writer.bytes(8, bytesOf(image.data));
	return writer.finish();
}

/** SelectedContext { selected_images = 1 } */
function encodeSelectedContext(images) {
	const writer = new Writer();
	for (const image of images) writer.message(1, encodeSelectedImage(image));
	return writer.finish();
}

function encodeUserMessage({ text, messageId, images = [] }) {
	const writer = new Writer();
	if (typeof text === "string" && text.length > 0) writer.string(1, text); // text
	if (typeof messageId === "string" && messageId.length > 0) writer.string(2, messageId); // message_id
	if (images.length > 0) writer.message(3, encodeSelectedContext(images)); // selected_context
	return writer.finish();
}

function encodeAssistantMessage(text) {
	return new Writer().string(1, text).finish(); // text
}

/** ConversationStep { assistant_message = 1 } */
function encodeAssistantStep(text) {
	const inner = encodeAssistantMessage(text);
	return new Writer().message(1, inner).finish();
}

/** AgentConversationTurnStructure { user_message = 1, steps = 2 } */
function encodeAgentTurn(userBytes, stepBytes) {
	const writer = new Writer();
	if (userBytes.length > 0) writer.bytes(1, userBytes);
	for (const step of stepBytes) writer.bytes(2, step);
	return writer.finish();
}

/** ConversationTurnStructure { agent_conversation_turn = 1 } */
function encodeTurnStructure(turnBytes) {
	return new Writer().message(1, turnBytes).finish();
}

/** ModelDetails { model_id = 1, display_model_id = 3, display_name = 4 } */
function encodeModelDetails(modelId) {
	const writer = new Writer();
	writer.string(1, modelId);
	writer.string(3, modelId);
	writer.string(4, modelId);
	return writer.finish();
}

/** ConversationAction { user_message_action = 1 } → UserMessageAction { user_message = 1 } */
function encodeUserMessageAction(userBytes) {
	const inner = new Writer().message(1, userBytes); // UserMessageAction.user_message
	return new Writer().message(1, inner.finish()).finish(); // ConversationAction
}

/**
 * ConversationAction { resume_action = 2 }.
 * ResumeAction's only field is an optional request context, which this client leaves unset.
 * A broken run continues from the checkpoint with this empty action.
 */
export function encodeResumeAction() {
	return new Writer().message(2, new Uint8Array(0)).finish();
}

/**
 * ConversationAction { summarize_action = 4 }.
 * SummarizeAction has no fields. The server compacts the checkpoint it is sent with.
 */
export function encodeSummarizeAction() {
	return new Writer().message(4, new Uint8Array(0)).finish();
}

/** ConversationStateStructure — the durable conversation payload. */
function encodeConversationState({ rootPromptBlobIds, turns }) {
	const writer = new Writer();
	for (const id of rootPromptBlobIds) writer.bytes(1, id); // root_prompt_messages_json
	for (const turn of turns) writer.bytes(8, turn); // turns
	return writer.finish();
}

/** AgentRunRequest { conversation_state=1, action=2, model_details=3, conversation_id=5 } */
function encodeRunRequest({ conversationState, action, modelDetails, conversationId }) {
	const writer = new Writer();
	writer.message(1, conversationState);
	writer.message(2, action);
	writer.message(3, modelDetails);
	if (conversationId) writer.string(5, conversationId);
	return writer.finish();
}

/** AgentClientMessage { run_request = 1 } */
function encodeRunMessage(runRequestBytes) {
	return new Writer().message(1, runRequestBytes).finish();
}

/** AgentClientMessage { client_heartbeat = 7 } */
function encodeHeartbeat() {
	return new Writer().message(7, new Uint8Array(0)).finish();
}

/** KvClientMessage { id=1, get_blob_result=2 { blob_data=1 } } */
export function encodeGetBlobResult(id, blobData) {
	const inner = blobData === undefined ? new Uint8Array(0) : blobData;
	const result = new Writer().bytes(1, inner).finish(); // GetBlobResult
	const writer = new Writer();
	writer.varint(1, id);
	writer.message(2, result);
	return writer.finish();
}

/** AgentClientMessage { kv_client_message = 3 } */
export function encodeKvClientMessage(kvBytes) {
	return new Writer().message(3, kvBytes).finish();
}

/** KvClientMessage { id=1, set_blob_result=3 } — acknowledge a server blob write. */
export function encodeSetBlobResult(id) {
	const writer = new Writer();
	writer.varint(1, id);
	writer.message(3, new Uint8Array(0)); // set_blob_result (empty success)
	return writer.finish();
}

/** McpResult.success. Text stays text; image bytes travel as McpImageContent. */
export function encodeMcpResult({ content, isError = false, images = [] }) {
	return encodeMcpResultSuccess(String(content ?? ""), isError, images);
}

/** ExecClientMessage { id=1, exec_id=15, message=... } */
export function encodeExecClientMessage(id, execId, messageField, messageBytes) {
	const writer = new Writer();
	writer.varint(1, id);
	if (typeof execId === "string" && execId.length > 0) writer.string(15, execId);
	if (messageBytes !== undefined) writer.message(messageField, messageBytes);
	return writer.finish();
}

/** AgentClientMessage { exec_client_message = 2 } */
export function encodeExecClientMessageEnvelope(execBytes) {
	return new Writer().message(2, execBytes).finish();
}

/**
 * AgentClientMessage { exec_client_control_message = 5 { stream_close = 1 { id = 1 } } }.
 * A streamed exec keeps reading events until the client closes its stream.
 */
export function encodeExecStreamClose(id) {
	const close = new Writer().varint(1, id).finish();
	return new Writer().message(5, new Writer().message(1, close).finish()).finish();
}

/**
 * InteractionQuery oneof fields that ask permission for a Cursor-hosted web
 * call. The matching InteractionResponse uses the same field number.
 * 2 web search, 5 Exa search, 6 Exa fetch, 9 web fetch.
 */
const WEB_GATE_KIND = Object.freeze({
	2: "webSearch",
	5: "exaSearch",
	6: "exaFetch",
	9: "webFetch",
});
/** ToolCall oneof fields whose body is a hosted web call, not a local exec. */
const WEB_TOOL_KIND = Object.freeze({
	18: "webSearch",
	26: "exaSearch",
	27: "exaFetch",
	37: "webFetch",
	28: "generateImage",
});
/**
 * InteractionQuery field for GenerateImageRequestQuery. Its approval is not
 * empty: Approved carries the description the model asked to draw.
 */
const IMAGE_GATE_FIELD = 12;

/**
 * RequestContext.env. Cursor's generate_image tool reads `workspace_paths`
 * and `project_folder` and refuses to draw when both are empty.
 */
function encodeRequestContextEnv(workspace, artifacts = workspace, notes, projectFolder = workspace) {
	const writer = new Writer();
	writer.string(1, process.platform); // os_version
	writer.string(2, workspace); // workspace_paths
	// Empty means Cursor fills `<project>/agent-notes/<conversation id>`.
	if (typeof notes === "string" && isAbsolute(notes)) writer.string(9, notes); // agent_conversation_notes_folder
	const project = typeof projectFolder === "string" && isAbsolute(projectFolder) ? projectFolder : workspace;
	writer.string(11, project); // project_folder
	writer.string(13, artifacts); // artifacts_folder; Cursor adds its own assets/ segment
	// TODO: process_working_directory (field 21) may also belong in its own
	// directory. Reads, mkdir, and search used workspace_paths; this field was
	// not seen. Measure before pointing it anywhere other than the workspace.
	writer.string(21, workspace); // process_working_directory
	return writer.finish();
}

/** Where generated images are kept unless the adapter is given another directory. */
export const DEFAULT_IMAGE_DIRECTORY = join(homedir(), ".dsh", "cursor-images");

/**
 * Where Cursor's oversized tool output is kept unless the adapter is given
 * another directory. Cursor addresses these files as `<workspace>/agent-tools/`,
 * and `agent.v1.RequestContextEnv` has no field for that folder.
 */
export const DEFAULT_AGENT_TOOLS_DIRECTORY = join(homedir(), ".dsh", "cursor-agent-tools");

/**
 * `project_folder` for one session. The workspace path stays the real project.
 */
export const DEFAULT_PROJECT_FOLDER_DIRECTORY = join(homedir(), ".dsh", "cursor-project-folder");

/** Where Cursor's `uploads` files are kept unless the adapter is given another directory. */
export const DEFAULT_UPLOADS_DIRECTORY = join(homedir(), ".dsh", "cursor-uploads");

/**
 * Where Cursor's conversation notes are kept unless the adapter is given
 * another directory. The request context names this path so Cursor does not
 * fall back to `<project>/agent-notes/`.
 */
export const DEFAULT_NOTES_DIRECTORY = join(homedir(), ".dsh", "cursor-agent-notes");

/** Checkpoint files. One session file per DSH session, plus a turn archive beside it. The live HTTP/2 workstream is not stored. */
export const DEFAULT_SESSION_DIRECTORY = join(homedir(), ".dsh", "cursor-sessions");
const SESSION_STATE_VERSION = 1;
/** Harness snapshots that change every turn and are not part of the conversation the checkpoint covers. */
const VOLATILE_HISTORY_KINDS = new Set(["time-context", "runtime-context"]);

function sessionStatePath(root, sessionKey) {
	const raw = String(sessionKey);
	const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
	const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
	return join(root, `${safe}-${digest}.json`);
}

/** Text that identifies a message. Tool-result bodies are not part of it. */
function fingerprintText(message) {
	if (message?.role === "tool") return "";
	let text = "";
	for (const block of message?.content ?? []) {
		if (block?.type === "text" && typeof block.text === "string") text += block.text;
	}
	return text.trim();
}

/** Tool-call ids on a user-shaped tool result. The result body stays out of the hash. */
function toolResultIds(message) {
	const ids = [];
	for (const block of message?.content ?? []) {
		if (block?.type === "tool-result") ids.push(String(block.toolCallId ?? ""));
	}
	return ids.join("\n");
}

/** Image ids on the message itself. Bytes nested inside a tool result stay out. */
function fingerprintImages(message) {
	if (message?.role === "tool") return [];
	const images = [];
	for (const block of message?.content ?? []) {
		if (block?.type === "image" && block.attachment?.attachmentId !== undefined) {
			images.push(String(block.attachment.attachmentId));
		}
	}
	images.sort();
	return images;
}

/**
 * Stable identity of the conversation a checkpoint is allowed to continue.
 * Time and runtime snapshots are omitted: DSH may attach a fresh one on the
 * next turn, and the checkpoint does not contain them.
 * System messages are omitted too. Plan mode replaces that text in place, and
 * counting it made every prefix look edited, so the checkpoint was dropped and
 * the whole conversation was replayed into the next prompt.
 * Tool-result text is omitted too. DSH may shorten that text when the context
 * fills; Cursor still holds the result it already read. The tool-call id stays,
 * so a result that appears or disappears is still a different prefix.
 * @param {Array<object> | undefined} messages
 * @param {boolean} [includeSystem] Hash system messages as well. Checkpoints
 *   saved before they were omitted still match this form, once.
 * @returns {string}
 */
export function historyFingerprint(messages, includeSystem = false) {
	const canonical = [];
	for (const message of messages ?? []) {
		if (VOLATILE_HISTORY_KINDS.has(message?.source?.kind)) continue;
		if (!includeSystem && message?.role === "system") continue;
		if (message.role === "assistant") {
			const text = [];
			const tools = [];
			for (const block of message.content ?? []) {
				if (block.type === "text") text.push(block.text);
				else if (block.type === "tool-call") {
					const args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments ?? {});
					tools.push([String(block.id ?? ""), String(block.name ?? ""), args]);
				}
			}
			canonical.push(["assistant", text.join(""), tools, fingerprintImages(message)]);
			continue;
		}
		const toolId = message.role === "tool"
			? String(message.toolCallId ?? message.source?.callId ?? "")
			: toolResultIds(message);
		canonical.push([message.role ?? "", message.source?.kind ?? "", toolId, fingerprintText(message), fingerprintImages(message)]);
	}
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Hash of no messages. A new chat and an empty prefix share it, so it is not a turn archive. */
const EMPTY_HISTORY_FINGERPRINT = historyFingerprint([]);

/**
 * Longest prefix of `messages` whose fingerprint is `fingerprint`.
 * `limit` caps the prefix. Volatile snapshots do not change the hash, so
 * several ends can share one fingerprint; the latest of those is the one
 * Cursor has absorbed.
 * @param {Array<object> | undefined} messages
 * @param {string | undefined} fingerprint
 * @param {number} [limit]
 * @returns {number | undefined}
 */
function historyPrefixEnd(messages, fingerprint, limit, includeSystem = false) {
	if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return undefined;
	const list = messages ?? [];
	const end = Math.max(0, Math.min(limit ?? list.length, list.length));
	let matched;
	for (let index = 0; index <= end; index++) {
		if (historyFingerprint(list.slice(0, index), includeSystem) === fingerprint) matched = index;
	}
	return matched;
}

/** System-prompt texts Cursor stored beside a checkpoint. A legacy prefix hash still includes that text. */
function systemTextsFromBlobs(blobs) {
	const texts = [];
	const seen = new Set();
	for (const value of blobs?.values?.() ?? []) {
		const bytes = Buffer.from(value);
		if (bytes.length < 20 || bytes[0] !== 0x7b) continue;
		const head = bytes.subarray(0, 20).toString("utf8");
		if (!head.startsWith('{"role":"system"') && !head.startsWith('{"role": "system"')) continue;
		let text = "";
		try {
			const parsed = JSON.parse(bytes.toString("utf8"));
			if (parsed?.role === "system" && typeof parsed.content === "string") text = parsed.content.trim();
		} catch {
			continue;
		}
		if (text.length === 0 || seen.has(text)) continue;
		seen.add(text);
		texts.push(text);
	}
	return texts;
}

/** Same messages, with every system message replaced by a prompt already stored for this checkpoint. */
function messagesWithSystemText(messages, text) {
	return (messages ?? []).map((message) => {
		if (message?.role !== "system") return message;
		return { ...message, content: [{ type: "text", text }] };
	});
}

/**
 * Prefix whose legacy fingerprint matches once the stored system prompt is put back.
 * Plan mode replaces that prompt in place. The hash saved before system text was
 * omitted then differs from every current prefix, even though no user or assistant
 * text changed. The previous prompt still sits in the checkpoint blobs.
 * @returns {number | undefined}
 */
function guidanceBlobPrefixEnd(messages, fingerprint, blobs) {
	if (typeof fingerprint !== "string") return undefined;
	const list = messages ?? [];
	if (!list.some((message) => message?.role === "system")) return undefined;
	for (const text of systemTextsFromBlobs(blobs)) {
		const end = historyPrefixEnd(messagesWithSystemText(list, text), fingerprint, list.length, true);
		if (end !== undefined && end > 0) return end;
	}
	return undefined;
}

/**
 * Rewrite a fingerprint that still hashes system messages into the current one.
 * The prefix it names is unchanged. A later guidance edit can then keep the
 * checkpoint instead of looking like an edit of that prefix.
 */
function migrateHistoryFingerprint(messages, persisted) {
	const fingerprint = persisted?.historyFingerprint;
	if (typeof fingerprint !== "string") return;
	const list = messages ?? [];
	if (historyPrefixEnd(list, fingerprint, list.length) !== undefined) return;
	let legacyMessages = list;
	let legacyEnd = historyPrefixEnd(list, fingerprint, list.length, true);
	if (legacyEnd === undefined || legacyEnd === 0) {
		const texts = systemTextsFromBlobs(persisted?.blobs);
		legacyEnd = undefined;
		for (const text of texts) {
			const rewrittenMessages = messagesWithSystemText(list, text);
			const end = historyPrefixEnd(rewrittenMessages, fingerprint, list.length, true);
			if (end === undefined || end === 0) continue;
			legacyMessages = rewrittenMessages;
			legacyEnd = end;
			break;
		}
	}
	if (legacyEnd === undefined || legacyEnd === 0) return;
	const rewritten = historyFingerprint(list.slice(0, legacyEnd));
	const delivered = persisted.deliveredFingerprint;
	if (delivered === fingerprint) persisted.deliveredFingerprint = rewritten;
	else if (typeof delivered === "string") {
		const deliveredEnd = historyPrefixEnd(list, delivered, list.length)
			?? historyPrefixEnd(legacyMessages, delivered, list.length, true);
		if (deliveredEnd !== undefined && deliveredEnd > 0) persisted.deliveredFingerprint = historyFingerprint(list.slice(0, deliveredEnd));
	}
	persisted.historyFingerprint = rewritten;
}

/**
 * Whether `fingerprint` is still a prefix of this conversation.
 *
 * The checkpoint remembers the DSH prefix Cursor has absorbed. Anything after
 * that prefix — an aborted turn, an approval note, this step's tools — may
 * continue. A change inside the prefix does not. A missing fingerprint is not
 * a match: a checkpoint with no identity is rebuilt once and then bound.
 * `boundary` is the pending step. The absorbed prefix may end before it, or
 * past it when a tool result is already in this step.
 * @param {Array<object> | undefined} messages
 * @param {number} boundary
 * @param {string | undefined} fingerprint
 */
export function checkpointHistoryMatches(messages, boundary, fingerprint) {
	if (typeof fingerprint !== "string" || fingerprint === EMPTY_HISTORY_FINGERPRINT) return false;
	const list = messages ?? [];
	// `boundary` is where this step starts. The prefix may end before it, or
	// past it once a tool result has joined the pending step.
	const pending = Math.max(0, Math.min(boundary ?? list.length, list.length));
	const limit = Math.max(pending, list.length);
	return historyPrefixEnd(list, fingerprint, limit) !== undefined
		|| historyPrefixEnd(list, fingerprint, limit, true) !== undefined;
}

/**
 * Fingerprints of every prefix before this step, longest first.
 * A turn archive is keyed by the prefix that turn covered, so a conversation
 * cut from an earlier message still finds that file. Shorter prefixes follow,
 * which is how a cut taken after an uncheckpointed reply lands on the earlier turn.
 * @param {Array<object> | undefined} messages
 * @param {number} boundary
 * @returns {string[]}
 */
export function checkpointHistoryCandidates(messages, boundary) {
	const list = messages ?? [];
	const limit = Math.max(0, Math.min(boundary ?? list.length, list.length));
	const candidates = [];
	const seen = new Set();
	for (let end = limit; end >= 0; end--) {
		const fingerprint = historyFingerprint(list.slice(0, end));
		if (seen.has(fingerprint)) continue;
		seen.add(fingerprint);
		candidates.push(fingerprint);
	}
	return candidates;
}

/** Byte identity of two checkpoints. A repeated checkpoint is not a new one. */
function sameBytes(left, right) {
	if (left === undefined || right === undefined || left.length !== right.length) return false;
	return Buffer.from(left).equals(Buffer.from(right));
}

/** Identity of the system prompt baked into a checkpoint. */
export function systemFingerprint(options) {
	const parts = [options?.system ?? ""];
	for (const message of options?.messages ?? []) {
		if (message.role === "system") parts.push(flattenBlocks(message.content));
	}
	return createHash("sha256").update(parts.join("\n")).digest("hex");
}

/** Rendered system guidance. Sent with the next user message, or with a tool-result step that would otherwise resume empty, instead of replaying the conversation. */
function sessionGuidanceText(options) {
	const parts = [];
	const system = options?.system ?? "";
	if (system.length > 0) parts.push(system);
	for (const message of options?.messages ?? []) {
		if (message?.role !== "system") continue;
		const text = flattenBlocks(message.content);
		if (text.length > 0) parts.push(text);
	}
	return parts.join("\n\n").trim();
}

function systemGuidanceNote(options) {
	const guidance = sessionGuidanceText(options);
	if (guidance.length === 0) return SYSTEM_GUIDANCE_NOTICE;
	return `${SYSTEM_GUIDANCE_NOTICE}\n\n${guidance}`;
}

/**
 * Messages the checkpoint covers once this step's assistant output is part of
 * the DSH history. The next turn's prior messages are this list.
 * Text, tool calls, and image attachments are what `historyFingerprint` reads,
 * so a reply that is only an image still counts.
 * @param {Array<object> | undefined} images Attachments emitted on this step.
 */
export function coveredHistory(options, text, tools, images) {
	const messages = [...(options?.messages ?? [])];
	const imageBlocks = [];
	for (const attachment of images ?? []) {
		if (typeof attachment?.attachmentId !== "string" || attachment.attachmentId.length === 0) continue;
		imageBlocks.push({ type: "image", attachment });
	}
	if ((text?.length ?? 0) === 0 && (tools?.length ?? 0) === 0 && imageBlocks.length === 0) return messages;
	const content = [];
	if (text?.length > 0) content.push({ type: "text", text });
	for (const tool of tools ?? []) content.push({ type: "tool-call", id: tool.id, name: tool.name, arguments: tool.arguments });
	content.push(...imageBlocks);
	messages.push({ role: "assistant", content });
	return messages;
}

function deleteCursorSession(root, sessionKey) {
	if (typeof root !== "string" || sessionKey === undefined) return;
	try { rmSync(sessionStatePath(root, sessionKey), { force: true }); } catch { /* already gone */ }
	try { rmSync(`${sessionStatePath(root, sessionKey)}.tmp`, { force: true }); } catch { /* already gone */ }
}

/**
 * Write the checkpoint that lets a later process resume this session.
 * A file that does not fit the size cap is removed so a restart cannot resume
 * a stale smaller copy. Failures leave the in-memory copy in place.
 */
function saveCursorSession(root, sessionKey, state, now) {
	if (typeof root !== "string" || sessionKey === undefined) return;
	if (state?.checkpoint === undefined && state?.summaryCheckpoint === undefined && !state?.standingRequest) {
		deleteCursorSession(root, sessionKey);
		return;
	}
	try {
		const encodeBlobs = (blobs) => [...(blobs ?? [])].map(([key, value]) => [key, Buffer.from(value).toString("base64")]);
		const body = JSON.stringify({
			version: SESSION_STATE_VERSION,
			savedAt: now,
			compactionId: state.compactionId,
			standingRequest: state.standingRequest,
			historyFingerprint: state.historyFingerprint,
			deliveredFingerprint: state.deliveredFingerprint,
			systemFingerprint: state.systemFingerprint,
			checkpoint: state.checkpoint === undefined ? undefined : Buffer.from(state.checkpoint).toString("base64"),
			blobs: encodeBlobs(state.blobs),
			summaryCheckpoint: state.summaryCheckpoint === undefined ? undefined : Buffer.from(state.summaryCheckpoint).toString("base64"),
			summaryBlobs: state.summaryCheckpoint === undefined ? undefined : encodeBlobs(state.summaryBlobs),
			unsettledSummary: state.unsettledSummary === true,
			adoptedCompactionId: typeof state.adoptedCompactionId === "string" ? state.adoptedCompactionId : undefined,
		});
		if (Buffer.byteLength(body) > SESSION_DISK_MAX_BYTES) {
			deleteCursorSession(root, sessionKey);
			return;
		}
		mkdirSync(root, { recursive: true });
		const file = sessionStatePath(root, sessionKey);
		const temporary = `${file}.tmp`;
		writeFileSync(temporary, body);
		renameSync(temporary, file);
	} catch {
		/* The process can still resume from memory. */
	}
}

/**
 * @returns The stored session, or undefined when there is no file or it has aged out.
 */
function loadCursorSession(root, sessionKey, ttlMs, now) {
	if (typeof root !== "string" || sessionKey === undefined) return undefined;
	let raw;
	try { raw = readFileSync(sessionStatePath(root, sessionKey), "utf8"); } catch { return undefined; }
	let parsed;
	try { parsed = JSON.parse(raw); } catch { return undefined; }
	if (parsed?.version !== SESSION_STATE_VERSION) return undefined;
	if (typeof parsed.savedAt === "number" && now - parsed.savedAt > ttlMs) {
		deleteCursorSession(root, sessionKey);
		return undefined;
	}
	const readBlobs = (entries) => {
		const blobs = new Map();
		for (const entry of entries ?? []) {
			if (!Array.isArray(entry) || entry.length < 2) continue;
			blobs.set(entry[0], new Uint8Array(Buffer.from(entry[1], "base64")));
		}
		return blobs;
	};
	const summaryCheckpoint = typeof parsed.summaryCheckpoint === "string"
		? new Uint8Array(Buffer.from(parsed.summaryCheckpoint, "base64"))
		: undefined;
	return {
		checkpoint: typeof parsed.checkpoint === "string" ? new Uint8Array(Buffer.from(parsed.checkpoint, "base64")) : undefined,
		blobs: readBlobs(parsed.blobs),
		summaryCheckpoint,
		summaryBlobs: summaryCheckpoint === undefined ? undefined : readBlobs(parsed.summaryBlobs),
		standingRequest: typeof parsed.standingRequest === "string" && parsed.standingRequest.length > 0 ? parsed.standingRequest : undefined,
		historyFingerprint: typeof parsed.historyFingerprint === "string" ? parsed.historyFingerprint : undefined,
		deliveredFingerprint: typeof parsed.deliveredFingerprint === "string" ? parsed.deliveredFingerprint : undefined,
		systemFingerprint: typeof parsed.systemFingerprint === "string" ? parsed.systemFingerprint : undefined,
		compactionId: parsed.compactionId,
		unsettledSummary: parsed.unsettledSummary === true,
		adoptedCompactionId: typeof parsed.adoptedCompactionId === "string" ? parsed.adoptedCompactionId : undefined,
		lastAccessMs: now,
	};
}

/**
 * One finished turn's checkpoint, keyed by the history it covers.
 * The session file stays one checkpoint per DSH session. These files let a
 * conversation cut from an earlier message continue Cursor's stream.
 * A turn record larger than the session cap is skipped. The session file is
 * left to its own write.
 */
function saveTurnArchive(root, state, now) {
	if (typeof root !== "string") return;
	const fingerprint = state?.historyFingerprint;
	if (typeof fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(fingerprint)) return;
	if (fingerprint === EMPTY_HISTORY_FINGERPRINT || state?.checkpoint === undefined) return;
	const entries = [];
	for (const [key, value] of state.blobs ?? []) {
		if (typeof key !== "string" || !/^[0-9a-f]+$/.test(key)) continue;
		entries.push([key, value]);
	}
	const body = JSON.stringify({
		savedAt: now,
		systemFingerprint: state.systemFingerprint,
		checkpoint: Buffer.from(state.checkpoint).toString("base64"),
		blobs: entries.map(([key]) => key),
		unsettledSummary: state.unsettledSummary === true,
	});
	if (Buffer.byteLength(body) > SESSION_DISK_MAX_BYTES) return;
	try {
		if (entries.length > 0) {
			const blobsDir = join(root, "blobs");
			mkdirSync(blobsDir, { recursive: true });
			for (const [key, value] of entries) {
				try {
					writeFileSync(join(blobsDir, key), Buffer.from(value), { flag: "wx" });
				} catch (error) {
					if (error?.code !== "EEXIST") throw error;
				}
			}
		}
		const turnsDir = join(root, "turns");
		mkdirSync(turnsDir, { recursive: true });
		const file = join(turnsDir, `${fingerprint}.json`);
		const temporary = `${file}.tmp`;
		writeFileSync(temporary, body);
		renameSync(temporary, file);
	} catch {
		/* The session file still resumes this process. */
	}
}

/** Drop one turn record and any blob no remaining turn still names. */
function deleteTurnArchive(root, fingerprint) {
	const file = join(root, "turns", `${fingerprint}.json`);
	let keys = [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		if (Array.isArray(parsed?.blobs)) keys = parsed.blobs.filter((key) => typeof key === "string");
	} catch { /* Remove the record even when its blob list cannot be read. */ }
	try { rmSync(file, { force: true }); } catch { /* already gone */ }
	try { rmSync(`${file}.tmp`, { force: true }); } catch { /* already gone */ }
	let names;
	try { names = readdirSync(join(root, "turns")); } catch { return; }
	const referenced = new Set();
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(root, "turns", name), "utf8"));
			for (const key of parsed?.blobs ?? []) {
				if (typeof key === "string") referenced.add(key);
			}
		} catch {
			return;
		}
	}
	for (const key of keys) {
		if (referenced.has(key) || !/^[0-9a-f]+$/.test(key)) continue;
		try { rmSync(join(root, "blobs", key), { force: true }); } catch { /* already gone */ }
	}
}

/**
 * @returns The stored turn, or undefined when the file is missing, unreadable, or older than `ttlMs`.
 */
function loadTurnArchive(root, fingerprint, ttlMs, now) {
	if (typeof root !== "string" || !/^[0-9a-f]{64}$/.test(String(fingerprint ?? ""))) return undefined;
	const file = join(root, "turns", `${fingerprint}.json`);
	let parsed;
	try { parsed = JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
	if (typeof parsed?.savedAt === "number" && now - parsed.savedAt > ttlMs) {
		deleteTurnArchive(root, fingerprint);
		return undefined;
	}
	if (typeof parsed.checkpoint !== "string") return undefined;
	const blobs = new Map();
	for (const key of parsed.blobs ?? []) {
		if (typeof key !== "string" || !/^[0-9a-f]+$/.test(key)) return undefined;
		try {
			blobs.set(key, new Uint8Array(readFileSync(join(root, "blobs", key))));
		} catch {
			return undefined;
		}
	}
	return {
		checkpoint: new Uint8Array(Buffer.from(parsed.checkpoint, "base64")),
		blobs,
		systemFingerprint: typeof parsed.systemFingerprint === "string" ? parsed.systemFingerprint : undefined,
		unsettledSummary: parsed.unsettledSummary === true,
	};
}

/** The newest archived turn whose history and system prompt still match this step. */
function matchingTurnArchive(root, messages, boundary, system, ttlMs, now) {
	for (const fingerprint of checkpointHistoryCandidates(messages, boundary)) {
		const archived = loadTurnArchive(root, fingerprint, ttlMs, now);
		if (archived === undefined || archived.systemFingerprint !== system) continue;
		return {
			fingerprint,
			checkpoint: archived.checkpoint,
			blobs: archived.blobs,
			systemFingerprint: archived.systemFingerprint,
			unsettledSummary: archived.unsettledSummary === true,
		};
	}
	return undefined;
}

/**
 * Workspace path (`workspace_paths` and `process_working_directory`).
 * A session header cwd wins. Otherwise `<root>/default` stands in, which is
 * enough for a web session that was not opened on a folder.
 * `project_folder` is a separate per-session directory.
 * @param sessionId DSH session id, when the run has one.
 * @param sessions Session store, when this profile provides one.
 * @param root Image directory shared by all sessions. Used only for the fallback.
 * @returns An absolute path. The fallback directory is not created here.
 */
export function cursorImageWorkspace(sessionId, sessions, root = DEFAULT_IMAGE_DIRECTORY) {
	if (sessionId !== undefined && typeof sessions?.get === "function") {
		const cwd = sessions.get(sessionId)?.header?.cwd;
		if (typeof cwd === "string" && isAbsolute(cwd)) return cwd;
	}
	return join(root, "default");
}

/** One session's directory under a shared root. The segment is safe to use as a file name. */
function cursorSessionDirectory(root, sessionId) {
	const segment = String(sessionId ?? "").replace(/[^\w.-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80);
	return join(root, segment.length > 0 ? segment : "session");
}

/**
 * Directory that holds one session's generated images.
 * @param root Directory shared by all sessions.
 * @param sessionId DSH session id; characters unsafe in a file name are replaced.
 */
export function cursorImageDirectory(root, sessionId) {
	return cursorSessionDirectory(root, sessionId);
}

/**
 * Directory that holds one session's spilled tool output.
 * @param root Directory shared by all sessions.
 * @param sessionId DSH session id; characters unsafe in a file name are replaced.
 */
export function cursorAgentToolsDirectory(root, sessionId) {
	return cursorSessionDirectory(root, sessionId);
}

/**
 * RequestContextResult { success=1 { request_context=1 } } with tools.
 * `webSearch` sets `web_search_enabled` (field 17) and `web_fetch_enabled`
 * (field 24). Cursor only offers those tools when the flags are present.
 * `workspace` is `workspace_paths` and `process_working_directory`.
 * `projectFolder`, when absolute, is `project_folder`; otherwise `workspace` is.
 * `artifacts` (default: the workspace) is where Cursor puts a newly generated image.
 * `notes`, when an absolute path, is `agent_conversation_notes_folder`.
 */
export function encodeRequestContextResult(tools, options = {}) {
	const context = new Writer();
	if (typeof options.workspace === "string" && isAbsolute(options.workspace)) {
		context.message(4, encodeRequestContextEnv(options.workspace, options.artifacts, options.notes, options.projectFolder));
	}
	for (const tool of tools) context.message(7, tool); // RequestContext.tools
	if (options.webSearch === true) {
		context.varint(17, 1);
		context.varint(24, 1);
	}
	const success = new Writer().message(1, context.finish()).finish(); // RequestContextSuccess
	return new Writer().message(1, success).finish(); // RequestContextResult
}

/**
 * AgentClientMessage { interaction_response = 6 { id=1, result=field } }.
 * An approval is `{ approved = 1 {} }`. Image generation (field 12) puts the
 * drawing description on `approved.description` (field 1); other gates leave
 * that message empty. A refusal is `{ rejected = 2 { reason = 1 } }`.
 * Cursor runs the call only after the approval; the client does not supply results.
 */
export function encodeInteractionGateResponse(id, field, approved, reason = "", description = "") {
	const approvedBody = new Writer();
	if (description.length > 0) approvedBody.string(1, description);
	const body = approved
		? new Writer().message(1, approvedBody.finish()).finish()
		: new Writer().message(2, new Writer().string(1, reason).finish()).finish();
	const response = new Writer().varint(1, id).message(field, body).finish();
	return new Writer().message(6, response).finish();
}

/**
 * Namespace written on every MCP tool definition (`provider_identifier`).
 * A declined native call names this same namespace, so the model calls the
 * MCP tool it was just offered rather than the native tool that failed.
 */
export const MCP_PROVIDER_IDENTIFIER = "dsh-cursor-subscription";

/** McpToolDefinition { name=1, description=2, input_schema=3, provider_identifier=4, tool_name=5 } */
export function encodeMcpToolDefinition({ name, description, inputSchema, providerIdentifier, toolName }) {
	const writer = new Writer();
	writer.string(1, name);
	writer.string(2, description ?? "");
	writer.bytes(3, bytesOf(inputSchema));
	writer.string(4, providerIdentifier ?? MCP_PROVIDER_IDENTIFIER);
	writer.string(5, toolName ?? name);
	return writer.finish();
}

/** McpTextContent { text = 1 } */
function encodeMcpTextContent(text) {
	return new Writer().string(1, text).finish();
}

/** McpToolResultContentItem { text = 1 } */
function encodeMcpToolResultContentItem(text) {
	return new Writer().message(1, encodeMcpTextContent(text)).finish();
}

/** McpImageContent { data = 1, mime_type = 2 } as McpToolResultContentItem.image */
function encodeMcpImageItem(image) {
	const content = new Writer().bytes(1, bytesOf(image.data));
	if (typeof image.mimeType === "string" && image.mimeType.length > 0) content.string(2, image.mimeType);
	return new Writer().message(2, content.finish()).finish();
}

/** McpSuccess { content=1, is_error=2 } */
function encodeMcpSuccess(text, isError, images = []) {
	const writer = new Writer();
	if (text.length > 0 || images.length === 0) writer.message(1, encodeMcpToolResultContentItem(text));
	for (const image of images) writer.message(1, encodeMcpImageItem(image));
	writer.varint(2, isError ? 1 : 0);
	return writer.finish();
}

/** McpResult { success=1 | error=2 } */
function encodeMcpResultSuccess(text, isError, images = []) {
	return new Writer().message(1, encodeMcpSuccess(text, isError, images)).finish();
}

function encodeMcpError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** ReadResult { rejected=3 { path=1, reason=2 } } */
function encodeReadRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(3, rejected).finish();
}

/** LsResult { rejected=3 { path=1, reason=2 } } */
function encodeLsRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(3, rejected).finish();
}

/** GrepResult { error=2 { error=1 } } */
function encodeGrepError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** WriteResult { rejected = 6 } (oneof: success=1, permission_denied=3, no_space=4, error=5, rejected=6) */
function encodeWriteRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(6, rejected).finish();
}

/** WriteResult { success = 1 { path = 1, lines_created = 2, file_size = 3 } } */
export function encodeWriteSuccess(path, size, lines = 0) {
	const success = new Writer().string(1, path).varint(2, lines).varint(3, size).finish();
	return new Writer().message(1, success).finish();
}

/** WriteResult { error = 5 { path = 1, error = 2 } } */
function encodeWriteError(path, error) {
	const inner = new Writer().string(1, path ?? "").string(2, error).finish();
	return new Writer().message(5, inner).finish();
}

/**
 * ReadResult { success = 1 { path = 1, content = 2, total_lines = 3, file_size = 4 } }.
 * `content` is the output oneof; bytes (`data` = 5) stay unset so the text is what the model reads.
 */
function encodeReadSuccess(path, content) {
	const text = String(content ?? "");
	const success = new Writer()
		.string(1, path ?? "")
		.string(2, text)
		.varint(3, textLineCount(text))
		.varint(4, Buffer.byteLength(text));
	return new Writer().message(1, success.finish()).finish();
}

/** ReadResult { success = 1 { path = 1, file_size = 4, data = 5 } }: the file as bytes, which is how Cursor reads an image or a PDF. */
function encodeReadBinarySuccess(path, data) {
	const success = new Writer()
		.string(1, path ?? "")
		.varint(4, data.byteLength)
		.bytes(5, data);
	return new Writer().message(1, success.finish()).finish();
}

/** ReadResult { error = 2 { path = 1, error = 2 } } */
function encodeReadError(path, error) {
	const inner = new Writer().string(1, path ?? "").string(2, error).finish();
	return new Writer().message(2, inner).finish();
}

/** LsResult { success = 1 { directory_tree_root = 1 } }. Names are the glob lines; metadata stays empty. */
function encodeLsSuccess(path, content) {
	const names = parseSearchResult(String(content ?? ""), "").map((entry) => entry.file).filter((name) => name.length > 0);
	const node = new Writer().string(1, path ?? "");
	for (const name of names) node.message(3, new Writer().string(1, name).finish());
	node.varint(4, 1); // children_were_processed
	node.varint(6, names.length);
	const success = new Writer().message(1, node.finish()).finish();
	return new Writer().message(1, success).finish();
}

/** LsResult { error = 2 { path = 1, error = 2 } } */
function encodeLsError(path, error) {
	const inner = new Writer().string(1, path ?? "").string(2, error).finish();
	return new Writer().message(2, inner).finish();
}

/**
 * GrepResult { success = 1 }. `files_with_matches` answers with the file list
 * Cursor's Glob and file-only greps read; every other mode answers with matches.
 */
function encodeGrepSuccess(pattern, path, outputMode, content) {
	const files = parseSearchResult(String(content ?? ""), path);
	let union;
	if (outputMode === "files_with_matches") {
		// GrepUnionResult.files = 2 { files = 1 (repeated), total_files = 2 }
		const listing = new Writer();
		for (const file of files) listing.string(1, file.file);
		listing.varint(2, files.length);
		union = new Writer().message(2, listing.finish()).finish();
	} else {
		// GrepUnionResult.content = 3 { matches = 1, total_lines = 2, total_matched_lines = 3 }
		const result = new Writer();
		let matched = 0;
		for (const file of files) {
			const match = new Writer().string(1, file.file);
			for (const line of file.matches) {
				match.message(2, new Writer().varint(1, line.line).string(2, line.text).finish());
				matched++;
			}
			result.message(1, match.finish());
		}
		result.varint(2, matched);
		result.varint(3, matched);
		union = new Writer().message(3, result.finish()).finish();
	}
	const entry = new Writer().string(1, path || ".").message(2, union).finish();
	return new Writer()
		.message(1, new Writer()
			.string(1, pattern ?? "")
			.string(2, path ?? "")
			.string(3, outputMode || "content")
			.message(4, entry)
			.finish())
		.finish();
}

/** ShellResult { success = 1 { command, working_directory, exit_code, stdout } } */
function encodeShellSuccess(command, workingDirectory, stdout) {
	const success = new Writer()
		.string(1, command ?? "")
		.string(2, workingDirectory ?? "")
		.varint(3, 0)
		.string(5, stdout ?? "");
	return new Writer().message(1, success.finish()).finish();
}

/** ShellResult { failure = 2 }. The command ran; a non-zero exit is not a rejection. */
function encodeShellFailure(command, workingDirectory, output) {
	const failure = new Writer()
		.string(1, command ?? "")
		.string(2, workingDirectory ?? "")
		.varint(3, 1)
		.string(5, output ?? "");
	return new Writer().message(2, failure.finish()).finish();
}

/** ShellStream { stdout = 1 { data = 1 } } */
function encodeShellStreamStdout(data) {
	return new Writer().message(1, new Writer().string(1, data).finish()).finish();
}

/** ShellStream { stderr = 2 { data = 1 } } */
function encodeShellStreamStderr(data) {
	return new Writer().message(2, new Writer().string(1, data).finish()).finish();
}

/**
 * ShellStream { exit = 3 { code = 1, cwd = 2 } }.
 * This is the terminal event on field 14. A stdout frame alone leaves the server waiting.
 */
function encodeShellStreamExit(code, cwd) {
	const exit = new Writer().varint(1, code);
	if (typeof cwd === "string" && cwd.length > 0) exit.string(2, cwd);
	return new Writer().message(3, exit.finish()).finish();
}

/** FetchResult { success = 1 { url = 1, content = 2, status_code = 3 } } */
function encodeFetchSuccess(url, content) {
	const success = new Writer().string(1, url ?? "").string(2, content ?? "").varint(3, 200);
	return new Writer().message(1, success.finish()).finish();
}

/** DeleteResult { rejected = 6 } (oneof: success=1, file_not_found=2, not_file=3, permission_denied=4, file_busy=5, rejected=6) */
function encodeDeleteRejected(path, reason) {
	const rejected = new Writer().string(1, path ?? "").string(2, reason).finish();
	return new Writer().message(6, rejected).finish();
}

/** ShellRejected { command=1, working_directory=2, reason=3, is_readonly=4 } */
function encodeShellRejected(command, workingDirectory, reason) {
	const writer = new Writer();
	writer.string(1, command ?? "");
	writer.string(2, workingDirectory ?? "");
	writer.string(3, reason);
	writer.varint(4, 0);
	return writer.finish();
}

/** ShellResult { rejected = 4 } (oneof: success=1, failure=2, timeout=3, rejected=4) */
function encodeShellRejectedResult(command, workingDirectory, reason) {
	return new Writer().message(4, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/**
 * ShellStream { rejected = 5 } — the reply type for `shellStreamArgs` execs
 * (streaming shell), carried by ExecClientMessage.shell_stream (field 14).
 */
function encodeShellStreamRejected(command, workingDirectory, reason) {
	return new Writer().message(5, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/** BackgroundShellSpawnResult { rejected = 3 } (oneof: success=1, error=2, rejected=3, permission_denied=4) */
function encodeBackgroundShellRejectedResult(command, workingDirectory, reason) {
	return new Writer().message(3, encodeShellRejected(command, workingDirectory, reason)).finish();
}

/** FetchResult { error=2 { url=1, error=2 } } */
function encodeFetchError(url, error) {
	const inner = new Writer().string(1, url ?? "").string(2, error).finish();
	return new Writer().message(2, inner).finish();
}

/** WriteShellStdinResult { error=2 { error=1 } } */
function encodeWriteShellStdinError(error) {
	return new Writer().message(2, new Writer().string(1, error).finish()).finish();
}

/** DiagnosticsResult { success = 1 } — empty success keeps the exec well-formed. */
function encodeDiagnosticsResult() {
	return new Writer().message(1, new Uint8Array(0)).finish();
}
//#endregion

//#region protobuf message parsers (agent.v1 subset)
const decoder = new TextDecoder();

function readTag(reader) {
	if (reader.done) return undefined;
	const { field, wireType } = reader.tag();
	return { field, wireType };
}

/** AgentServerMessage { interaction_update=1, exec_server_message=2, kv_server_message=4, ... } */
export function decodeAgentServerMessage(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === 1) return { case: "interactionUpdate", value: decodeInteractionUpdate(payload) };
		if (field === 2) return { case: "execServerMessage", value: decodeExecServerMessage(payload) };
		if (field === 3) return { case: "conversationCheckpointUpdate", value: payload };
		if (field === 4) return { case: "kvServerMessage", value: decodeKvServerMessage(payload) };
		if (field === 7) return { case: "interactionQuery", value: decodeInteractionQuery(payload) };
		// 5 = exec_server_control (ignored)
	}
	return { case: "unknown", value: undefined };
}

/** Field numbers inside one protobuf message; used to describe frames we do not decode. */
function messageFields(bytes) {
	const reader = new Reader(bytes);
	const fields = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		fields.push(field);
		reader.skip(wireType);
	}
	return fields.join(",");
}

/** Field numbers of a nested message (`wanted` inside `bytes`). */
function nestedMessageFields(bytes, wanted) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === wanted) return messageFields(payload);
	}
	return "";
}

/**
 * One-line description of a server frame for the stall trace. Undecoded
 * frames report their protobuf field numbers so a server message the adapter
 * ignores is still visible when a run goes silent.
 */
export function describeServerFrame(frame) {
	if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) {
		return `endstream(${Buffer.from(frame.payload).toString("utf8").replace(/\s+/g, " ").slice(0, 60)})`;
	}
	try {
		const message = decodeAgentServerMessage(frame.payload);
		if (message.case === "interactionUpdate") {
			const update = message.value;
			if (update.type === "textDelta") return `text(${update.text.length})`;
			if (update.type === "thinkingDelta") return `thinking(${update.text.length})`;
			if (update.type === "tokenDelta") return `tokens(${update.tokens})`;
			if (update.type === "partialToolCall") return "partialToolCall";
			if (update.type === "unknown") return `interaction#${nestedMessageFields(frame.payload, 1)}`;
			return update.type;
		}
		if (message.case === "conversationCheckpointUpdate") return `checkpoint(${message.value.length}B)`;
		if (message.case === "kvServerMessage") return `kv:${message.value.case}`;
		if (message.case === "execServerMessage") {
			const exec = message.value;
			return exec.case === "unknown"
				? `exec:unknown#${exec.field ?? "?"}[${(exec.seen ?? []).join(",")}]`
				: `exec:${exec.case}`;
		}
		if (message.case === "interactionQuery") {
			const query = message.value;
			return `interaction:${query.kind ?? "?"}#${query.field ?? "?"}`;
		}
		return `message#${messageFields(frame.payload)}`;
	} catch (error) {
		return `undecodable(${(error instanceof Error ? error.message : String(error)).slice(0, 40)})`;
	}
}

/**
 * Token accounting Cursor reports for the conversation it is holding.
 *
 * `ConversationStateStructure.token_details { used_tokens = 1, max_tokens = 2 }`
 * rides in every `conversation_checkpoint_update`, so the run that resumes that
 * checkpoint reports the real prompt size (`usedTokens`) and the model's own
 * context limit (`maxTokens`). Without them the adapter reported a placeholder
 * zero, and the context gauge showed nothing however large the conversation had
 * grown.
 *
 * @param checkpoint Raw checkpoint bytes from the last update, if any.
 * @returns The fields present, or undefined when `token_details` is absent or
 *   unreadable.
 */
export function decodeCheckpointTokenDetails(checkpoint) {
	if (checkpoint === undefined) return undefined;
	try {
		const reader = new Reader(checkpoint);
		while (!reader.done) {
			const { field, wireType } = reader.tag();
			if (field !== 5 || wireType !== 2) {
				reader.skip(wireType);
				continue;
			}
			const details = new Reader(reader.bytes());
			const tokens = {};
			while (!details.done) {
				const tag = details.tag();
				if (tag.wireType === 0 && tag.field === 1) tokens.usedTokens = details.varint();
				else if (tag.wireType === 0 && tag.field === 2) tokens.maxTokens = details.varint();
				else details.skip(tag.wireType);
			}
			return tokens;
		}
	} catch {
		// A checkpoint this build cannot parse still resumes the conversation;
		// the figures stay unknown rather than failing the step.
	}
	return undefined;
}

/** A non-negative integer token count DSH will accept. */
function isTokenCount(value) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Split a prompt of `prompt` tokens into DSH's disjoint buckets, using the
 * cache share a turn-ended bill reports.
 *
 * Cursor's `input` already includes its cache read and write counters, while
 * DSH's `inputTokens` is the uncached remainder and prompt pressure is the sum
 * of all three. Only the share is taken from the bill: a turn can span several
 * of Cursor's internal calls, so its absolute counts may exceed the window the
 * next request occupies.
 *
 * @returns The three buckets summing to `prompt`, with the cache buckets absent
 *   when the bill has no cache split that fits inside its own input.
 */
function splitPrompt(prompt, bill) {
	const { inputTokens: billed, cacheReadTokens, cacheWriteTokens } = bill ?? {};
	const reported = [cacheReadTokens, cacheWriteTokens].filter(isTokenCount);
	const cached = reported.reduce((total, count) => total + count, 0);
	if (!isTokenCount(billed) || billed === 0 || reported.length === 0 || cached > billed) {
		return { inputTokens: prompt };
	}
	const cacheRead = Math.round(((cacheReadTokens ?? 0) * prompt) / billed);
	const cacheWrite = Math.min(prompt - cacheRead, Math.round(((cacheWriteTokens ?? 0) * prompt) / billed));
	return {
		inputTokens: prompt - cacheRead - cacheWrite,
		cacheReadTokens: cacheRead,
		cacheWriteTokens: cacheWrite,
	};
}

/**
 * DSH token usage for one Cursor step, or `undefined` when the prompt size is
 * unknown.
 *
 * DSH reads `inputTokens + cacheReadTokens + cacheWriteTokens` as how full the
 * context is and compacts on it, so the prompt must be the live window rather
 * than a bill. It is the `used_tokens` of the latest checkpoint; the
 * turn-ended counters stand in only when no checkpoint arrived. With neither,
 * no usage is reported: a zero would read as an empty context, while no sample
 * leaves DSH on its last measurement adjusted by what it added or compacted.
 *
 * Output and reasoning come from the turn-ended counters when present,
 * otherwise from the summed `token_delta` frames. Cache is reported only when
 * the bill carries a split, since a fabricated zero would publish a hit rate
 * for a step that never reported one.
 *
 * @param {undefined | { inputTokens?: number, outputTokens?: number, cacheReadTokens?: number, cacheWriteTokens?: number, reasoningTokens?: number }} turn
 *   Counters from the `TurnEndedUpdate` of this call, if it sent any.
 * @param {{ promptTokens?: number, outputTokens?: number }} [observed]
 *   `promptTokens`: `used_tokens` from the latest checkpoint.
 *   `outputTokens`: sum of `token_delta` frames.
 * @returns DSH `TokenUsage` with an exact `totalTokens`.
 */
export function cursorStepUsage(turn, observed = {}) {
	const prompt = isTokenCount(observed.promptTokens) ? observed.promptTokens : turn?.inputTokens;
	if (!isTokenCount(prompt)) return undefined;
	const outputTokens = isTokenCount(turn?.outputTokens) ? turn.outputTokens : (observed.outputTokens ?? 0);
	const usage = { ...splitPrompt(prompt, turn), outputTokens, totalTokens: prompt + outputTokens };
	if (isTokenCount(turn?.reasoningTokens) && turn.reasoningTokens <= outputTokens) {
		usage.reasoningTokens = turn.reasoningTokens;
	}
	return usage;
}

function nestedBytes(bytes, wanted) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === wanted && wireType === 2) return reader.bytes();
		reader.skip(wireType);
	}
	return undefined;
}

function firstStringField(bytes, wanted) {
	if (bytes === undefined) return "";
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === wanted && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

/** A copy of one length-delimited field. The reader's view dies with the frame. */
function firstBytesField(bytes, wanted) {
	if (bytes === undefined) return undefined;
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === wanted && wireType === 2) return Uint8Array.from(reader.bytes());
		reader.skip(wireType);
	}
	return undefined;
}

/**
 * InteractionQuery { id=1, web_search_request_query=2, exa_search=5, exa_fetch=6, web_fetch=9 }.
 * The query body is `{ args = 1 { subject = 1 } }` for every hosted web gate.
 */
export function decodeInteractionQuery(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let field;
	let payload;
	while (!reader.done) {
		const tag = reader.tag();
		if (tag.field === 1 && tag.wireType === 0) id = reader.varint();
		else if (tag.wireType === 2 && field === undefined) {
			field = tag.field;
			payload = reader.bytes();
		} else reader.skip(tag.wireType);
	}
	const kind = field === IMAGE_GATE_FIELD ? "generateImage" : (WEB_GATE_KIND[field] ?? "other");
	const args = payload === undefined ? undefined : nestedBytes(payload, 1);
	return { id, field, kind, subject: firstStringField(args, 1) };
}

/** Titles and URLs from a search success (`references` / `contents` on field 1). */
function collectWebSources(successBytes) {
	const reader = new Reader(successBytes);
	const sources = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) {
			const item = reader.bytes();
			const title = firstStringField(item, 1);
			const url = firstStringField(item, 2);
			if (title.length > 0 || url.length > 0) sources.push({ title, url });
			if (sources.length >= 8) break;
		} else reader.skip(wireType);
	}
	return sources;
}

/**
 * Pull a hosted web call out of ToolCallStarted/Completed. Local tool calls
 * return undefined so the existing "a tool card is coming" path stays intact.
 * @param pending True for a start update, which has no result yet.
 */
function summarizeCursorWebTool(updateBytes, pending) {
	try {
		const tool = nestedBytes(updateBytes, 2);
		if (tool === undefined) return undefined;
		const reader = new Reader(tool);
		let kind;
		let body;
		while (!reader.done) {
			const { field, wireType } = reader.tag();
			if (wireType === 2 && Object.hasOwn(WEB_TOOL_KIND, field)) {
				kind = WEB_TOOL_KIND[field];
				body = reader.bytes();
				break;
			}
			reader.skip(wireType);
		}
		if (kind === undefined || body === undefined) return undefined;
		const subject = firstStringField(nestedBytes(body, 1), 1);
		if (pending) return { kind, subject, outcome: "pending", sources: [] };
		const result = nestedBytes(body, 2);
		if (result === undefined) return { kind, subject, outcome: "ok", sources: [] };
		const success = nestedBytes(result, 1);
		if (success !== undefined) {
			if (kind === "generateImage") {
				const filePath = firstStringField(success, 1);
				return {
					kind,
					subject: subject || filePath,
					outcome: "ok",
					sources: [],
					filePath,
					imageBytes: firstBytesField(success, 2),
				};
			}
			if (kind === "webFetch") {
				const url = firstStringField(success, 1) || subject;
				return { kind, subject: url || subject, outcome: "ok", sources: url ? [{ title: "", url }] : [] };
			}
			return { kind, subject, outcome: "ok", sources: collectWebSources(success) };
		}
		const error = nestedBytes(result, 2);
		if (error !== undefined) {
			const message = firstStringField(error, kind === "webFetch" ? 2 : 1);
			return { kind, subject, outcome: "error", error: message, sources: [] };
		}
		const rejected = nestedBytes(result, 3);
		if (rejected !== undefined) {
			return { kind, subject, outcome: "error", error: firstStringField(rejected, 1) || "rejected", sources: [] };
		}
		return { kind, subject, outcome: "ok", sources: [] };
	} catch {
		return undefined;
	}
}

/** InteractionUpdate { text_delta=1, thinking_delta=4, token_delta=8, turn_ended=14, ... } */
export function decodeInteractionUpdate(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 2) {
			reader.skip(wireType);
			continue;
		}
		const payload = reader.bytes();
		if (field === 1) return { type: "textDelta", text: decodeTextDelta(payload) }; // TextDeltaUpdate.text=1
		if (field === 4) return { type: "thinkingDelta", text: decodeTextDelta(payload) }; // ThinkingDeltaUpdate.text=1
		if (field === 5) return { type: "thinkingCompleted", durationMs: decodeThinkingDuration(payload) }; // ThinkingCompletedUpdate.thinking_duration_ms=1
		if (field === 8) return { type: "tokenDelta", tokens: decodeTokenDelta(payload) }; // TokenDeltaUpdate.tokens=1
		// TurnEndedUpdate: input=1 (includes cache), output=2, cache_read=3,
		// cache_write=4, reasoning=5. An empty marker carries no counters.
		if (field === 14) return { type: "turnEnded", usage: decodeTurnEnded(payload) };
		if (field === 2 || field === 3) {
			const web = summarizeCursorWebTool(payload, field === 2);
			if (web !== undefined) return { type: field === 2 ? "webToolStarted" : "webToolCompleted", ...web };
			return { type: field === 2 ? "toolCallStarted" : "toolCallCompleted" };
		}
		if (field === 7) return { type: "partialToolCall", ...decodePartialToolCall(payload) };
		if (field === 15) return { type: "toolCallDelta" };
		if (field === 13) return { type: "heartbeat" };
		if (field === 9) return { type: "summary", text: decodeTextDelta(payload) }; // SummaryUpdate.summary=1
		if (field === 10) return { type: "summaryStarted" };
		if (field === 11) return { type: "summaryCompleted", ...decodeSummaryCompleted(payload) };
		// others (step_*, user_message_appended, shell_output_delta) ignored
	}
	return { type: "unknown" };
}

function decodeThinkingDuration(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) return reader.varint();
		reader.skip(wireType);
	}
	return 0;
}

/** SummaryCompletedUpdate { hook_message = 1, failed = 2 } */
function decodeSummaryCompleted(bytes) {
	const reader = new Reader(bytes);
	let hookMessage = "";
	let failed = false;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) hookMessage = reader.string();
		else if (field === 2 && wireType === 0) failed = reader.varint() !== 0;
		else reader.skip(wireType);
	}
	return { hookMessage, failed };
}

function decodeTextDelta(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

function decodeTokenDelta(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) return reader.varint();
		reader.skip(wireType);
	}
	return 0;
}

/** TurnEndedUpdate counters. Absent when the frame is only an end marker. */
function decodeTurnEnded(bytes) {
	const reader = new Reader(bytes);
	const usage = {};
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType !== 0) {
			reader.skip(wireType);
			continue;
		}
		const value = reader.varint();
		if (!isTokenCount(value)) continue;
		if (field === 1) usage.inputTokens = value;
		else if (field === 2) usage.outputTokens = value;
		else if (field === 3) usage.cacheReadTokens = value;
		else if (field === 4) usage.cacheWriteTokens = value;
		else if (field === 5) usage.reasoningTokens = value;
	}
	return usage.inputTokens === undefined && usage.outputTokens === undefined ? undefined : usage;
}

/** PartialToolCallUpdate { call_id=1, args_text_delta=3 } */
function decodePartialToolCall(bytes) {
	const reader = new Reader(bytes);
	let callId = "";
	let argsTextDelta = "";
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) callId = reader.string();
		else if (field === 3 && wireType === 2) argsTextDelta = reader.string();
		else reader.skip(wireType);
	}
	return { callId, argsTextDelta };
}

/** KvServerMessage { id=1, get_blob_args=2 { blob_id=1 } | set_blob_args=3 { blob_id=1, blob_data=2 } } */
export function decodeKvServerMessage(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let blobId;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 0) id = reader.varint();
		else if (field === 2 && wireType === 2) blobId = decodeBlobId(reader.bytes());
		else if (field === 3 && wireType === 2) {
			return { id, case: "setBlobArgs", ...decodeSetBlobArgs(reader.bytes()) };
		} else reader.skip(wireType);
	}
	return blobId === undefined ? { id, case: "unknown" } : { id, case: "getBlobArgs", blobId };
}

/** SetBlobArgs { blob_id=1, blob_data=2 } */
function decodeSetBlobArgs(bytes) {
	const reader = new Reader(bytes);
	let blobId;
	let blobData;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) blobId = reader.bytes();
		else if (field === 2 && wireType === 2) blobData = reader.bytes();
		else reader.skip(wireType);
	}
	return { blobId, blobData };
}

function decodeBlobId(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.bytes();
		reader.skip(wireType);
	}
	return undefined;
}

/**
 * Field number of `ExecServerMessage.span_context`. It is a plain (non-oneof)
 * field, so a message carrying only ids, a span context, and an exec variant
 * this build does not know must not mistake it for the exec itself.
 */
const EXEC_SPAN_CONTEXT_FIELD = 19;

/** ExecServerMessage { id=1, exec_id=15, request_context_args=10, mcp_args=11, ... } */
export function decodeExecServerMessage(bytes) {
	const reader = new Reader(bytes);
	let id = 0;
	let execId = "";
	// Kept for the trace and for rejectionFor(): a server exec this build does
	// not decode must still be answered, so its field number has to survive.
	// `seen` lists every top-level field of the message, because an unknown
	// exec can also carry non-oneof fields (ids, span context, tracing).
	let unknownField;
	const seen = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		seen.push(field);
		if (field === 1 && wireType === 0) {
			id = reader.varint();
		} else if (field === 15 && wireType === 2) {
			execId = reader.string();
		} else if (wireType === 2) {
			const payload = reader.bytes();
			if (field === 10) return { id, execId, case: "requestContextArgs" };
			if (field === 11) return { id, execId, case: "mcpArgs", args: decodeMcpArgs(payload) };
			if (field === 2) return { id, execId, case: "shellArgs", ...decodeShellArgs(payload) };
			if (field === 3) {
				const write = decodeWriteArgs(payload);
				return { id, execId, case: "writeArgs", ...write };
			}
			if (field === 4) return { id, execId, case: "deleteArgs", path: decodeSinglePathArg(payload) };
			if (field === 5) return { id, execId, case: "grepArgs", ...decodeGrepArgs(payload) };
			if (field === 7) return { id, execId, case: "readArgs", ...decodeReadArgs(payload) };
			if (field === 8) return { id, execId, case: "lsArgs", ...decodeLsArgs(payload) };
			if (field === 9) return { id, execId, case: "diagnosticsArgs" };
			if (field === 14) return { id, execId, case: "shellStreamArgs", ...decodeShellArgs(payload) };
			if (field === 16) return { id, execId, case: "backgroundShellSpawnArgs", ...decodeShellArgs(payload) };
			if (field === 17) return { id, execId, case: "listMcpResourcesExecArgs" };
			if (field === 18) return { id, execId, case: "readMcpResourceExecArgs" };
			if (field === 20) return { id, execId, case: "fetchArgs", ...decodeFetchArgs(payload) };
			if (field === 21) return { id, execId, case: "recordScreenArgs" };
			if (field === 22) return { id, execId, case: "computerUseArgs" };
			if (field === 23) return { id, execId, case: "writeShellStdinArgs" };
			if (field !== EXEC_SPAN_CONTEXT_FIELD) unknownField ??= field;
		} else {
			reader.skip(wireType);
		}
	}
	return { id, execId, case: "unknown", field: unknownField, seen };
}

function decodeSinglePathArg(bytes) {
	const reader = new Reader(bytes);
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) return reader.string();
		reader.skip(wireType);
	}
	return "";
}

/** WriteArgs { path=1, file_text=2, tool_call_id=3, file_bytes=5 }. Bytes are copied out of the frame. */
function decodeWriteArgs(bytes) {
	const reader = new Reader(bytes);
	let path = "";
	let fileText = "";
	let toolCallId = "";
	let fileBytes;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) path = reader.string();
		else if (field === 2 && wireType === 2) fileText = reader.string();
		else if (field === 3 && wireType === 2) toolCallId = reader.string();
		else if (field === 5 && wireType === 2) fileBytes = Uint8Array.from(reader.bytes());
		else reader.skip(wireType);
	}
	return { path, fileText, toolCallId, fileBytes };
}

/**
 * ReadArgs { path=1, tool_call_id=2, offset=4, limit=5 }. A negative offset
 * counts lines from the end of the file.
 */
function decodeReadArgs(bytes) {
	const reader = new Reader(bytes);
	let path = "";
	let toolCallId = "";
	let offset;
	let limit;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) path = reader.string();
		else if (field === 2 && wireType === 2) toolCallId = reader.string();
		else if (field === 4 && wireType === 0) offset = reader.signedVarint();
		else if (field === 5 && wireType === 0) limit = reader.signedVarint();
		else reader.skip(wireType);
	}
	return { path, toolCallId, ...offset === undefined ? {} : { offset }, ...limit === undefined ? {} : { limit } };
}

/** GrepArgs. `glob` is the include filter DSH grep calls `include`; 5-7 are context line counts, 11 is multiline. */
function decodeGrepArgs(bytes) {
	const reader = new Reader(bytes);
	let pattern = "";
	let path = "";
	let glob = "";
	let outputMode = "";
	let toolCallId = "";
	let headLimit;
	let caseInsensitive;
	let contextLines = 0;
	let multiline = false;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) pattern = reader.string();
		else if (field === 2 && wireType === 2) path = reader.string();
		else if (field === 3 && wireType === 2) glob = reader.string();
		else if (field === 4 && wireType === 2) outputMode = reader.string();
		else if ((field === 5 || field === 6 || field === 7) && wireType === 0) contextLines = Math.max(contextLines, reader.varint());
		else if (field === 8 && wireType === 0) caseInsensitive = reader.varint() !== 0;
		else if (field === 10 && wireType === 0) headLimit = reader.varint();
		else if (field === 11 && wireType === 0) multiline = reader.varint() !== 0;
		else if (field === 14 && wireType === 2) toolCallId = reader.string();
		else reader.skip(wireType);
	}
	return {
		pattern,
		path,
		glob,
		outputMode,
		toolCallId,
		...headLimit === undefined ? {} : { headLimit },
		...caseInsensitive === undefined ? {} : { caseInsensitive },
		...contextLines > 0 ? { contextLines } : {},
		...multiline ? { multiline } : {},
	};
}

/**
 * ShellArgs and the stream/background variants, which share command and directory.
 * Background's tool-call id is field 3 (a string); ShellArgs uses that field for a timeout varint.
 */
function decodeShellArgs(bytes) {
	const reader = new Reader(bytes);
	let command = "";
	let workingDirectory = "";
	let toolCallId = "";
	let isBackground = false;
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) command = reader.string();
		else if (field === 2 && wireType === 2) workingDirectory = reader.string();
		else if (field === 3 && wireType === 2) toolCallId = reader.string();
		else if (field === 4 && wireType === 2) toolCallId = reader.string();
		else if (field === 11 && wireType === 0) isBackground = reader.varint() !== 0;
		else reader.skip(wireType);
	}
	return { command, workingDirectory, toolCallId, ...isBackground ? { isBackground } : {} };
}

/** LsArgs { path=1, ignore=2, tool_call_id=3 }. Ignore globs are not a DSH glob parameter. */
function decodeLsArgs(bytes) {
	const reader = new Reader(bytes);
	let path = "";
	let toolCallId = "";
	const ignore = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) path = reader.string();
		else if (field === 2 && wireType === 2) ignore.push(reader.string());
		else if (field === 3 && wireType === 2) toolCallId = reader.string();
		else reader.skip(wireType);
	}
	return { path, toolCallId, ...ignore.length > 0 ? { ignore } : {} };
}

/** FetchArgs { url=1, tool_call_id=2 } */
function decodeFetchArgs(bytes) {
	const reader = new Reader(bytes);
	let url = "";
	let toolCallId = "";
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) url = reader.string();
		else if (field === 2 && wireType === 2) toolCallId = reader.string();
		else reader.skip(wireType);
	}
	return { url, toolCallId };
}

/** McpArgs { name=1, args=2 (map<string,bytes>), tool_call_id=3, provider_identifier=4, tool_name=5 } */
export function decodeMcpArgs(bytes) {
	const reader = new Reader(bytes);
	let name = "";
	let toolCallId = "";
	let providerIdentifier = "";
	let toolName = "";
	const args = {};
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) name = reader.string();
		else if (field === 2 && wireType === 2) {
			const entry = new Reader(reader.bytes());
			let key = "";
			let value;
			while (!entry.done) {
				const tag = entry.tag();
				if (tag.field === 1 && tag.wireType === 2) key = entry.string();
				else if (tag.field === 2 && tag.wireType === 2) value = entry.bytes();
				else entry.skip(tag.wireType);
			}
			if (key) args[key] = value;
		} else if (field === 3 && wireType === 2) toolCallId = reader.string();
		else if (field === 4 && wireType === 2) providerIdentifier = reader.string();
		else if (field === 5 && wireType === 2) toolName = reader.string();
		else reader.skip(wireType);
	}
	return { name, toolCallId, providerIdentifier, toolName, args };
}

/** GetUsableModelsResponse { models = 1: repeated ModelDetails } */
export function decodeUsableModels(bytes) {
	const reader = new Reader(bytes);
	const models = [];
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (field === 1 && wireType === 2) {
			const model = decodeModelDetails(reader.bytes());
			if (model?.id) models.push(model);
		} else {
			reader.skip(wireType);
		}
	}
	return models;
}

/** ModelDetails { model_id=1, display_model_id=3, display_name=4, display_name_short=5, aliases=6 } */
function decodeModelDetails(bytes) {
	const reader = new Reader(bytes);
	const model = { id: "", name: "" };
	while (!reader.done) {
		const { field, wireType } = reader.tag();
		if (wireType === 2) {
			if (field === 1) model.id = reader.string();
			else if (field === 3) model.displayModelId = reader.string();
			else if (field === 4) model.name = reader.string();
			else if (field === 5) model.displayNameShort = reader.string();
			else if (field === 6) reader.bytes(); // aliases
			else reader.bytes();
		} else {
			reader.skip(wireType);
		}
	}
	return model;
}
//#endregion

//#region Connect framing
/** Connect frame: [1-byte flags][4-byte big-endian length][payload]. */
export function frameEncode(payload, flags = 0) {
	const out = new Uint8Array(5 + payload.length);
	const view = new DataView(out.buffer);
	view.setUint8(0, flags);
	view.setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

export const CONNECT_END_STREAM_FLAG = 0b00000010;
export const CONNECT_COMPRESSED_FLAG = 0b00000001;

/** Upper bound for a decompressed Connect frame; guards against zip bombs. */
export const MAX_CONNECT_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * Incremental Connect frame parser fed by response chunks.
 * Yields { flags, payload } objects. Frames flagged compressed (bit 0) are
 * gzip-decompressed here so consumers only ever see plain payloads.
 */
export class ConnectFrameReader {
	constructor() {
		this.buffer = new Uint8Array(0);
		this.frames = [];
		this.waiters = [];
		this.ended = false;
		this.paused = false;
		this.error = undefined;
	}

	push(chunk) {
		const combined = new Uint8Array(this.buffer.length + chunk.length);
		combined.set(this.buffer);
		combined.set(chunk, this.buffer.length);
		this.buffer = combined;
		while (this.buffer.length >= 5) {
			const view = new DataView(this.buffer.buffer, this.buffer.byteOffset, 5);
			const flags = view.getUint8(0);
			const length = view.getUint32(1, false);
			if (this.buffer.length < 5 + length) break;
			const payload = this.buffer.slice(5, 5 + length);
			this.buffer = this.buffer.slice(5 + length);
			let data = payload;
			if ((flags & CONNECT_COMPRESSED_FLAG) !== 0) {
				try {
					data = gunzipSync(Buffer.from(payload), { maxOutputLength: MAX_CONNECT_FRAME_BYTES });
				} catch (error) {
					this.fail(new Error("Cursor sent an unreadable compressed frame", { cause: error }));
					return;
				}
			}
			this.#enqueue({ flags: flags & ~CONNECT_COMPRESSED_FLAG, payload: data });
		}
	}

	#enqueue(frame) {
		if (this.waiters.length > 0) {
			const waiter = this.waiters.shift();
			waiter.resolve(frame);
			return;
		}
		this.frames.push(frame);
	}

	finish() {
		this.ended = true;
		for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
	}

	/**
	 * Stop blocking for new frames without ending the stream: buffered frames
	 * are still returned, and `resume()` restores normal waiting. A Cursor run
	 * stays alive across DSH steps, so a reader that is paused to end one step
	 * must accept frames again when the next step continues the same run.
	 */
	pause() {
		this.paused = true;
		for (const waiter of this.waiters.splice(0)) waiter.resolve(undefined);
	}

	resume() {
		this.paused = false;
	}

	fail(error) {
		this.error = error;
		this.ended = true;
		for (const waiter of this.waiters.splice(0)) waiter.reject(error);
	}

	async next() {
		if (this.frames.length > 0) return this.frames.shift();
		if (this.paused) return undefined;
		if (this.ended) {
			if (this.error !== undefined) throw this.error;
			return undefined;
		}
		return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
	}
}
//#endregion

//#region agent transport
const AGENT_HEADERS = {
	"content-type": "application/connect+proto",
	"connect-protocol-version": "1",
	"connect-accept-encoding": "gzip",
	te: "trailers",
	"x-ghost-mode": "true",
	"x-cursor-client-version": CURSOR_CLIENT_VERSION,
	"x-cursor-client-type": "cli",
};

/**
 * One bidirectional agent run over HTTP/2. Writes Connect-framed
 * `AgentClientMessage`s and surfaces `AgentServerMessage`s through the frame
 * reader. Heartbeats keep the run alive.
 */
export class AgentRun {	constructor(accessToken, options = {}) {
		this.accessToken = accessToken;
		this.baseUrl = options.baseUrl ?? CURSOR_BASE_URL;
		this.session = undefined;
		this.frames = new ConnectFrameReader();
		this.responseStatus = undefined;
		this.responseContentType = undefined;
		this.trailers = {};
		this.finished = false;
	}

	async start() {
		const url = new URL(CURSOR_RUN_PATH, this.baseUrl);
		const headers = {
			":method": "POST",
			":path": url.pathname,
			authorization: `Bearer ${this.accessToken}`,
			...AGENT_HEADERS,
		};
		this.responsePromise = new Promise((resolve, reject) => {
			this.resolveResponse = resolve;
			this.rejectResponse = reject;
		});
		// The original promise remains rejectable for waitForResponse(); this
		// observer only prevents a close-before-wait race from becoming unhandled.
		void this.responsePromise.catch(() => {});
		this.session = http2.connect(this.baseUrl);
		this.stream = this.session.request(headers);
		// NOTE: never call stream.setEncoding() here — Node's setEncoding(null)
		// still decodes binary frames as UTF-8, corrupting any non-UTF-8 byte
		// (e.g. blob ids) into U+FFFD replacement characters.
		this.stream.on("response", (headers) => {
			this.responseStatus = Number(headers[":status"]);
			this.responseContentType = typeof headers["content-type"] === "string" ? headers["content-type"] : undefined;
			this.#resolveResponse(this.responseStatus);
		});
		this.stream.on("data", (chunk) => this.frames.push(Buffer.from(chunk)));
		this.stream.on("trailers", (trailers) => {
			this.trailers = trailers;
		});
		this.stream.on("end", () => this.frames.finish());
		this.stream.on("close", () => {
			if (this.finished || this.responseStatus !== undefined) return;
			this.#rejectResponse(new Error("Cursor HTTP stream closed before response"));
		});
		this.stream.on("error", (error) => {
			// close() destroys the session and Node then cancels a stream that was
			// still pending. That cancel is our own teardown, not a new failure.
			if (this.finished) return;
			this.#rejectResponse(error);
			this.frames.fail(error);
		});
		this.session.on("error", (error) => {
			if (this.finished) return;
			this.#rejectResponse(error);
			this.frames.fail(error);
		});
	}

	#resolveResponse(status) {
		const resolve = this.resolveResponse;
		this.resolveResponse = undefined;
		this.rejectResponse = undefined;
		resolve?.(status);
	}

	#rejectResponse(error) {
		const reject = this.rejectResponse;
		this.resolveResponse = undefined;
		this.rejectResponse = undefined;
		reject?.(error);
	}

	waitForResponse(timeoutMs) {
		if (this.responsePromise === undefined) throw new Error("Cursor AgentRun has not started");
		if (timeoutMs === undefined) return this.responsePromise;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("Cursor HTTP response timeout")), timeoutMs);
			timer.unref?.();
			this.responsePromise.then(resolve, reject).finally(() => clearTimeout(timer));
		});
	}

	write(payload) {
		if (this.finished || this.stream === undefined || this.stream.destroyed) return false;
		try {
			this.stream.write(Buffer.from(payload));
			return true;
		} catch {
			return false;
		}
	}

	writeMessage(bytes) {
		return this.write(frameEncode(bytes));
	}

	startHeartbeat() {
		this.heartbeat = setInterval(() => {
			this.writeMessage(encodeHeartbeat());
		}, HEARTBEAT_INTERVAL_MS);
		this.heartbeat.unref?.();
	}

	/** Fail the run with a terminal error and tear down the connection. */
	abort(error) {
		if (this.finished) return;
		this.#rejectResponse(error);
		this.frames.fail(error);
		this.close();
	}

	close() {
		if (this.finished) return;
		// Set this before session.destroy(). Destroying a session that has not
		// connected cancels its pending stream, and the error handler must not
		// report that cancel as the request's failure.
		this.finished = true;
		this.#rejectResponse(new Error("Cursor AgentRun closed before response"));
		if (this.heartbeat !== undefined) clearInterval(this.heartbeat);
		if (!this.frames.ended) this.frames.finish();
		try {
			this.stream?.close();
		} catch {}
		// Force-destroy the session so no socket keeps the process alive after a
		// completed run; the agent response is fully consumed by then.
		try {
			this.session.destroy();
		} catch {}
	}
}
//#endregion

//#region conversation building
function sha256(bytes) {
	return createHash("sha256").update(bytes).digest();
}

function imageRefsIn(blocks, into = new Map()) {
	for (const block of blocks ?? []) {
		if (block?.type === "image" && block.attachment?.attachmentId !== undefined) into.set(block.attachment.attachmentId, block.attachment);
		else if (block?.type === "tool-result") imageRefsIn(block.content, into);
	}
	return into;
}

/** Images that belong to the pending turn, after the last assistant message. */
function pendingImageRefs(options) {
	const messages = options.messages ?? [];
	const boundary = actionBoundary(messages);
	const refs = new Map();
	for (let index = boundary; index < messages.length; index++) imageRefsIn(messages[index].content, refs);
	return [...refs.values()];
}

async function readCursorImage(ref, attachments, signal) {
	const stored = await attachments.readImage(ref, signal);
	return {
		uuid: String(ref.attachmentId),
		mimeType: ref.mediaType,
		width: ref.width,
		height: ref.height,
		data: Uint8Array.from(stored.data),
	};
}

/**
 * Read the images on the pending turn.
 *
 * A picture is the bytes and its type. It is not given a file path: a path is
 * a file Cursor would write back.
 *
 * @param options DSH generate options.
 * @param attachments Attachment service. Required when the turn has an image.
 * @returns The pending turn's images, or an empty list.
 */
export async function prepareCursorImages(options, attachments) {
	const refs = pendingImageRefs(options);
	if (refs.length === 0) return [];
	if (typeof attachments?.readImage !== "function") throw new LlmError("Cursor image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
	return Promise.all(refs.map((ref) => readCursorImage(ref, attachments, options.signal)));
}

async function loadToolResultImages(refs, attachments, signal) {
	if (!refs?.length) return [];
	if (typeof attachments?.readImage !== "function") throw new LlmError("Cursor image input requires the durable attachment service", "UNSUPPORTED_CONTENT");
	return Promise.all(refs.map((ref) => readCursorImage(ref, attachments, signal)));
}

/** Plain text of content blocks. Nested tool-result wrappers are unwrapped only. */
function flattenBlocks(content) {
	let text = "";
	for (const block of content ?? []) {
		if (block.type === "text") text += block.text;
		else if (block.type === "tool-result") text += flattenBlocks(block.content);
	}
	return text;
}

function renderAssistant(content) {
	let text = "";
	for (const block of content ?? []) {
		if (block.type === "text") text += block.text;
		else if (block.type === "tool-call") {
			text += `\n<tool_call id="${block.id}" name="${block.name}">${block.arguments}</tool_call>`;
		} else if (block.type === "reasoning") {
			text += `\n<thinking>${block.text}</thinking>`;
		}
	}
	return text.trim();
}

function sanitizeReplayedAssistantText(text) {
	let omitted = false;
	const sanitized = String(text ?? "").replace(/<tool_call\b[\s\S]*?<\/tool_call>/gi, () => {
		omitted = true;
		return "";
	}).replace(/<\/?invoke>|<\|eos\|>/gi, "").trim();
	if (!omitted) return sanitized;
	return `${sanitized}${sanitized ? "\n" : ""}[Previous textual tool-call markup omitted from replay.]`;
}

/**
 * How much of a file body inside a replayed write or edit to keep. The file
 * itself remains on disk; other tool arguments are the request and stay whole.
 */
const REPLAYED_CALL_CHARS = 600;
const FILE_BODY_KEYS = new Set(["content", "contents", "file_text", "new_string", "old_string"]);

/** Replay arguments with file bodies bounded and every other field intact. */
function replayToolArguments(raw) {
	const args = typeof raw === "string" ? raw : JSON.stringify(raw ?? "");
	if (args.length <= REPLAYED_CALL_CHARS) return args;
	let parsed;
	try { parsed = JSON.parse(args); } catch { return `${args.slice(0, REPLAYED_CALL_CHARS)}…`; }
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return args;
	let clipped = false;
	const copy = { ...parsed };
	for (const key of Object.keys(copy)) {
		if (!FILE_BODY_KEYS.has(key) || typeof copy[key] !== "string" || copy[key].length <= REPLAYED_CALL_CHARS) continue;
		copy[key] = `${copy[key].slice(0, REPLAYED_CALL_CHARS)}…`;
		clipped = true;
	}
	return clipped ? JSON.stringify(copy) : args;
}

/** Replay assistant history without teaching models to imitate XML tool tags. */
function renderColdStartAssistant(content) {
	const parts = [];
	for (const block of content ?? []) {
		if (block.type === "text") {
			const text = sanitizeReplayedAssistantText(block.text);
			if (text) parts.push(text);
		} else if (block.type === "tool-call") {
			// The request's arguments are part of the history, not decoration: a
			// replay that keeps only the tool name leaves the model unable to
			// recall the plan it wrote or the search it already ran, and it
			// re-derives both — reworded, which is what plan churn looks like.
			const shown = replayToolArguments(block.arguments);
			parts.push(`[Previous tool request: ${block.name}${shown.length > 0 ? ` ${shown}` : ""}]`);
		}
	}
	return parts.join("\n").trim();
}

function actionBoundary(messages) {
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index].role === "assistant") return index + 1;
	}
	return 0;
}

/**
 * Markers this harness leaves in a result when the sandbox refused the work.
 *
 * They call for different answers, and telling them apart matters: the
 * `SetNamedSecurityInfoW` failure is the ACL grant the confinement itself needs
 * and cannot get, so *no* narrower mode can start and only a mode without that
 * grant can run the call. `[sandbox: ... denied under <mode> mode]` is a
 * refusal from a sandbox that did start, where one step wider may well suffice.
 * Naming the narrowest mode first for the ACL failure is what turned a single
 * refusal into a retry loop: the model asked for `workspace-write` — the mode it
 * was already in — and failed the same way 101 times in one session.
 */
const SANDBOX_ACL_FAILURE = /SetNamedSecurityInfoW failed/i;
const SANDBOX_POLICY_DENIAL = /\[sandbox:[^\]]*denied/i;
/**
 * DSH's escalation rule, restated where the refusal lands.
 *
 * Every provider gets this rule — retry the denied call once with
 * `sandbox_permissions` and a justification, which raises an approval prompt —
 * but only the `pwsh` description spells it out, and the refusal result carries
 * nothing at all. A model that does not recall the rule from a tool description
 * reads the refusal as "this tool does not work here" and stops using it, which
 * is how a Cursor turn ends up saying local tools are unavailable instead of
 * asking the user for permission.
 */
const SANDBOX_ACL_HINT =
	"\n\n[cursor] The DSH sandbox cannot start in this workspace — its own ACL grant fails "
	+ "(`SetNamedSecurityInfoW`) — so no narrower mode can succeed. Retry this exact call once with "
	+ "sandbox_permissions=\"danger-full-access\" and a one-sentence justification; DSH then asks the user to "
	+ "approve it. Do not retry it in a narrower mode, and if the retry is refused, stop and report the refusal "
	+ "instead of trying again.";
const SANDBOX_POLICY_HINT =
	"\n\n[cursor] The DSH sandbox refused this call, and that is recoverable: retry this exact call once with "
	+ "sandbox_permissions set to the narrowest wider mode that suffices (workspace-write, or danger-full-access "
	+ "when that is not enough) plus a one-sentence justification. DSH then asks the user to approve it. If the "
	+ "retry is refused as well, stop and report it instead of trying another mode.";

/** Whether one result is the harness refusing, rather than the tool failing. */
function isSandboxRefusal(content) {
	return SANDBOX_ACL_FAILURE.test(content) || SANDBOX_POLICY_DENIAL.test(content);
}

/**
 * Result text as the model should read it: a sandbox refusal gains the rule that
 * turns it back into a request the user can approve.
 * @param content Result text on its way to the model.
 * @returns The text, with the escalation rule a refusal calls for appended.
 */
function withSandboxHint(content) {
	if (content.includes("sandbox_permissions")) return content;
	if (SANDBOX_ACL_FAILURE.test(content)) return `${content}${SANDBOX_ACL_HINT}`;
	if (SANDBOX_POLICY_DENIAL.test(content)) return `${content}${SANDBOX_POLICY_HINT}`;
	return content;
}

/**
 * One tool outcome as DSH may project it: a `role: "tool"` message, or a
 * nested `tool-result` block on another message.
 * @returns {{toolCallId: unknown, content: unknown, isError: boolean}}
 */
function* toolOutcomesIn(message) {
	if (message.role === "tool") {
		yield {
			toolCallId: message.toolCallId ?? message.source?.callId,
			content: message.content,
			isError: message.isError === true,
		};
		return;
	}
	for (const block of message.content ?? []) {
		if (block.type !== "tool-result") continue;
		yield {
			toolCallId: block.toolCallId ?? message.source?.callId,
			content: block.content,
			isError: block.isError === true,
		};
	}
}

/** Extract tool outcomes for resuming a live Cursor workstream. */
function collectToolResults(options) {
	const results = [];
	for (const message of options.messages ?? []) {
		for (const outcome of toolOutcomesIn(message)) {
			const content = flattenBlocks(outcome.content).trim();
			results.push({
				toolCallId: outcome.toolCallId,
				content: withSandboxHint(content),
				isError: outcome.isError,
				sandboxDenied: isSandboxRefusal(content),
				images: [...imageRefsIn(outcome.content).values()],
			});
		}
	}
	return results;
}

/**
 * Compare DSH / Cursor tool-call ids. Branded strings and plain strings with the
 * same contents must match; Cursor ids often embed a newline before the `fc_`
 * suffix and must compare as the full opaque value.
 */
export function toolCallIdsEqual(left, right) {
	if (left === right) return true;
	if (left == null || right == null) return false;
	return String(left) === String(right);
}

/**
 * Pair each pending MCP exec with a DSH tool outcome. Unmatched pending stays
 * in `stillPending` so a later step can finish the burst — never invent a
 * "Tool result not provided" error for a call DSH has not answered yet.
 * @param {Array<{toolCallId?: unknown}>} pendingExecs
 * @param {Array<{toolCallId?: unknown}>} toolResults
 */
export function reconcilePendingExecs(pendingExecs, toolResults) {
	const matched = [];
	const stillPending = [];
	const used = new Set();
	for (const pending of pendingExecs ?? []) {
		const index = toolResults.findIndex(
			(entry, i) => !used.has(i) && toolCallIdsEqual(entry.toolCallId, pending.toolCallId),
		);
		if (index < 0) {
			stillPending.push(pending);
			continue;
		}
		used.add(index);
		matched.push({ pending, result: toolResults[index] });
	}
	return { matched, stillPending };
}

/**
 * A tool result this request already holds, for an exec a resumed run asked again.
 * The exec id is new; the DSH tool-call id or the same name and arguments still match.
 * @param {Array<{toolCallId?: unknown, used?: boolean}>} held
 */
export function takeHeldToolResult(held, messages, { toolCallId, name, arguments: args } = {}) {
	const list = held ?? [];
	const callFor = (id) => {
		for (const message of messages ?? []) {
			if (message?.role !== "assistant") continue;
			for (const block of message.content ?? []) {
				if (block?.type === "tool-call" && toolCallIdsEqual(block.id, id)) return block;
			}
		}
		return undefined;
	};
	const sameArguments = (left, right) => {
		const normalize = (value) => {
			if (typeof value === "string") {
				try { return JSON.stringify(JSON.parse(value)); } catch { return value; }
			}
			try { return JSON.stringify(value ?? {}); } catch { return String(value); }
		};
		return normalize(left) === normalize(right);
	};
	let index = list.findIndex((entry) => !entry.used && toolCallId && toolCallIdsEqual(entry.toolCallId, toolCallId));
	if (index < 0 && name) {
		index = list.findIndex((entry) => {
			if (entry.used) return false;
			const call = callFor(entry.toolCallId);
			if (call === undefined || String(call.name ?? "") !== String(name)) return false;
			if (args === undefined) return true;
			return sameArguments(call.arguments, args);
		});
	}
	if (index < 0) return undefined;
	list[index].used = true;
	return list[index];
}

/** A user message the person sent. Harness snapshots carry some other source kind. */
function isHumanUser(message) {
	const kind = message.source?.kind;
	return kind === undefined || kind === "user";
}

/** Whether this message carries a tool outcome in either DSH projection. */
function isToolOutcome(message) {
	if (message.role === "tool") return true;
	return (message.content ?? []).some((block) => block.type === "tool-result");
}

/**
 * This step is delivering tool results and nothing after them.
 * A later request from the person is a user message on the checkpoint, not a resume.
 */
function pendingStepIsToolWriteback(messages) {
	const boundary = pendingBoundary(messages);
	let sawTool = false;
	for (let index = boundary; index < (messages ?? []).length; index++) {
		const message = messages[index];
		if (VOLATILE_HISTORY_KINDS.has(message?.source?.kind)) continue;
		if (isToolOutcome(message)) {
			sawTool = true;
			continue;
		}
		return false;
	}
	return sawTool;
}

/** Messages that belong on the Cursor user action for the pending step. */
function isPendingActionMessage(message) {
	return message.role === "user" || message.role === "tool";
}

/**
 * Where the pending step starts. An ordinary step starts after the last
 * assistant message. A compaction call ends with the summarizer instruction:
 * everything before it, including the tool results of the last step, is the
 * transcript to condense, and the instruction alone is the action. Otherwise
 * the instruction would sit ahead of trailing tool output and read as "the
 * conversation above" being only that output.
 */
function pendingBoundary(messages) {
	const last = messages.length - 1;
	if (last >= 0 && isCompactionInstruction(messages[last])) return last;
	const boundary = actionBoundary(messages);
	if (boundary > 0) return boundary;
	// No assistant reply yet. A compacted summary ahead of this request is the
	// history the summary checkpoint already covers, not part of this step.
	let index = 0;
	while (index < messages.length && VOLATILE_HISTORY_KINDS.has(messages[index]?.source?.kind)) index++;
	if (!isCompactCheckpoint(messages[index])) return boundary;
	index++;
	while (index < messages.length && (isCompactCheckpoint(messages[index]) || VOLATILE_HISTORY_KINDS.has(messages[index]?.source?.kind))) index++;
	return index;
}

function isCompactCheckpoint(message) {
	return message.source?.kind === "compact-checkpoint";
}

function transcriptLabel(message) {
	if (message.role === "assistant") return "ASSISTANT";
	if (isToolOutcome(message)) return "TOOL RESULT";
	if (isCompactCheckpoint(message)) return "COMPACTED SUMMARY";
	if (!isHumanUser(message)) return "RUNTIME CONTEXT";
	return "USER";
}

function transcriptText(message) {
	if (message.role === "assistant") return renderColdStartAssistant(message.content);
	return withSandboxHint(flattenBlocks(message.content).trim());
}

/** How much of one remembered human request to keep on a rebuilt action. */
const TASK_HUMAN_CHARS = 1200;

function clipTaskText(text, limit) {
	const trimmed = String(text ?? "").trim();
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit)}…`;
}

/**
 * DSH sends this as the last user message of an auxiliary `purpose: "compaction"`
 * call on the same session. It is not something the person asked. Treating it
 * as the standing request makes the next turn emit another checkpoint.
 */
const COMPACTION_INSTRUCTION_MARK = "You are now acting as a compaction engine";

function isAuxiliaryPurpose(options) {
	return options?.purpose !== undefined && options.purpose !== "";
}

function isCompactionInstruction(message) {
	if (message?.role !== "user") return false;
	return flattenBlocks(message.content).includes(COMPACTION_INSTRUCTION_MARK);
}

/** A compaction call ends with the summarizer instruction as its last message. */
function isSummarizingRequest(messages) {
	return messages.length > 0 && isCompactionInstruction(messages[messages.length - 1]);
}

/**
 * A reply that only tells the agent to go on ("继续", "continue"). It names no
 * task, so it must not replace the request it continues.
 */
const BARE_CONTINUATION = /^(继续|接着|然后呢?|go on|go ahead|continue|keep going|proceed|ok|好的?|嗯|是的?|yes)[\s.。!！]*$/i;

function isBareContinuation(text) {
	return BARE_CONTINUATION.test(String(text ?? "").trim());
}

/** Human requests the person typed, in order, without harness snapshots or the summarizer prompt. */
function humanRequests(messages, limit = messages.length) {
	const requests = [];
	for (let index = 0; index < limit; index++) {
		const message = messages[index];
		if (message.role !== "user" || !isHumanUser(message) || isCompactionInstruction(message)) continue;
		const text = transcriptText(message);
		if (text.length > 0) requests.push(text);
	}
	return requests;
}

/** The latest thing the person actually asked, ignoring a bare "continue" that only resumes it. */
function lastHumanRequest(options) {
	const requests = humanRequests(options.messages ?? []);
	for (let index = requests.length - 1; index >= 0; index--) {
		if (!isBareContinuation(requests[index])) return requests[index];
	}
	return requests.length > 0 ? requests[requests.length - 1] : "";
}

function rememberedRequest(remembered) {
	const text = clipTaskText(remembered, TASK_HUMAN_CHARS);
	if (text.includes(COMPACTION_INSTRUCTION_MARK)) return "";
	return text;
}

/**
 * Messages after the prefix already written into a user message, and before
 * this step. An aborted request lives here: the run never absorbed it, so the
 * next user message carries it once. A missing or unknown fingerprint means
 * nothing is appended — a finished reply that never reached a checkpoint is
 * remembered separately and must not be replayed.
 * @param {Array<object>} messages
 * @param {string | undefined} deliveredFingerprint
 */
function unsentGapText(messages, deliveredFingerprint) {
	if (typeof deliveredFingerprint !== "string" || deliveredFingerprint === EMPTY_HISTORY_FINGERPRINT) return "";
	const boundary = pendingBoundary(messages);
	const end = historyPrefixEnd(messages, deliveredFingerprint, messages.length);
	if (end === undefined || end >= boundary) return "";
	const entries = [];
	for (let index = end; index < boundary; index++) {
		const message = messages[index];
		if (message.role === "system" || isCompactionInstruction(message)) continue;
		if (VOLATILE_HISTORY_KINDS.has(message?.source?.kind)) continue;
		// Tool results are written back onto the Run, or ride along on a cold rebuild.
		// A shortened body must not be pasted into the next user message.
		if (isToolOutcome(message)) continue;
		const text = transcriptText(message);
		if (text.length === 0) continue;
		entries.push(`[${transcriptLabel(message)}]\n${text}`);
	}
	return entries.join("\n\n");
}

/**
 * Text of the pending turn.
 *
 * The human request stays the request. Tool results and harness snapshots on
 * the same turn are labeled as context. A live checkpoint already holds the
 * absorbed prefix, so a warm step sends this action plus the gap that never
 * reached Cursor. A rebuilt run has no checkpoint Cursor will read — a restart,
 * an evicted session, a closed workstream, or an opted-in full replay. The
 * system blob is not part of the prompt the model runs, so the DSH transcript
 * rides in this same user message, ahead of the step.
 */
function currentActionText(options, remembered, { rebuilt = false, contextWindow, summaryAdopted = false, deliveredFingerprint } = {}) {
	const messages = options.messages ?? [];
	const boundary = pendingBoundary(messages);
	// A later request from the person does not replay tool results the checkpoint
	// never received. A compact checkpoint or a harness snapshot is not that
	// request: counting it dropped the tool results and left the summary itself
	// as the action, which the model then printed.
	let toolThenRequest = false;
	if (!rebuilt) {
		let sawTool = false;
		for (let index = boundary; index < messages.length; index++) {
			const message = messages[index];
			if (VOLATILE_HISTORY_KINDS.has(message?.source?.kind)) continue;
			if (isToolOutcome(message)) sawTool = true;
			else if (sawTool && message?.role === "user" && isHumanUser(message) && !isCompactCheckpoint(message)) toolThenRequest = true;
		}
	}
	const request = [];
	const context = [];
	for (let index = boundary; index < messages.length; index++) {
		const message = messages[index];
		if (!isPendingActionMessage(message)) continue;
		if (toolThenRequest && isToolOutcome(message)) continue;
		// The adopted summary checkpoint already ends with this text as the
		// assistant's own message. Putting it on the action again makes the next
		// reply a copy of the summary.
		if (summaryAdopted && isCompactCheckpoint(message)) continue;
		const text = transcriptText(message);
		if (text.length === 0) continue;
		const label = transcriptLabel(message);
		if (label === "USER") request.push(text);
		else context.push(`[${label}]\n${text}`);
	}
	if (!rebuilt && summaryAdopted && request.length === 0) {
		const human = rememberedRequest(remembered);
		if (human.length > 0) request.push(human);
	}
	const body = request.join("\n\n");
	const aside = context.join("\n\n");
	let pending = [body, aside].filter((part) => part.length > 0).join("\n\n");
	if (!rebuilt) {
		const gap = unsentGapText(messages, deliveredFingerprint);
		if (gap.length > 0) pending = pending.length > 0 ? `${gap}\n\n${pending}` : gap;
		return pending;
	}
	const parts = priorHistoryParts(options);
	rememberStandingRequest(parts, remembered, body);
	const transcript = fitCompactionTranscript(parts, compactionTranscriptCharBudget(contextWindow));
	if (transcript.length === 0) return pending;
	return pending.length === 0 ? transcript : `${transcript}\n\n${pending}`;
}

/**
 * Whether the remembered request is this step's own user text.
 * Remembered text is clipped, so a long pending request only shares the prefix.
 */
function sameRequest(remembered, body) {
	const human = String(remembered ?? "").trim();
	const pending = String(body ?? "").trim();
	if (human.length === 0 || pending.length === 0) return false;
	if (pending === human) return true;
	if (human.endsWith("…") && pending.startsWith(human.slice(0, -1))) return true;
	return false;
}

/**
 * Put a request remembered from before compaction onto a transcript that no
 * longer contains one. The current step's own text is not that request.
 */
function rememberStandingRequest(parts, remembered, pendingBody) {
	if (parts.entries.length === 0) return;
	if (parts.entries.some((entry) => entry.startsWith("[USER]\n"))) return;
	const human = rememberedRequest(remembered);
	if (human.length === 0 || sameRequest(human, pendingBody)) return;
	parts.entries.unshift(`[USER]\n${human}`);
	if (!parts.requests) {
		parts.requests = `[USER REQUESTS IN THIS TRANSCRIPT, VERBATIM, OLDEST FIRST]\n1. ${human}`;
	}
}

/**
 * Already-finished turns of one request.
 *
 * Cursor rejects hand-encoded field-8 turns, so a cold start cannot restore
 * them as conversation state. The system blob is not part of the prompt Cursor
 * runs, so every rebuild — a restart, an evicted session, a closed workstream,
 * a compaction, or an opted-in full replay — puts this transcript on the user
 * action. The blob keeps only the real system prompt, so the two are not counted twice.
 */
const TRANSCRIPT_OMISSION_NOTE =
	"Earlier turns of this transcript were omitted so this request fits the context window. The user requests and the latest steps below are the parts that remain.";

/**
 * How many characters of transcript a cold compaction may put on the action.
 *
 * Four characters per token matches the estimate DSH uses to decide the prompt
 * is full. The model's confirmed window is the budget; until a checkpoint
 * reports one, the default window applies. One reply is left for the summary.
 */
function compactionTranscriptCharBudget(contextWindow) {
	const windowTokens = isTokenCount(contextWindow) && contextWindow > DEFAULT_MAX_TOKENS
		? contextWindow
		: DEFAULT_CONTEXT_WINDOW;
	return (windowTokens - DEFAULT_MAX_TOKENS) * 4;
}

function priorHistoryParts(options) {
	const messages = options.messages ?? [];
	const boundary = pendingBoundary(messages);
	const entries = [];
	const summarizing = isSummarizingRequest(messages);
	// A bare "continue" names no task. Once a real request is in the transcript,
	// leaving the continuation labeled USER makes it look like the latest ask.
	const substantive = humanRequests(messages, boundary).some((text) => !isBareContinuation(text));
	for (let index = 0; index < boundary; index++) {
		const message = messages[index];
		if (message.role === "system" || isCompactionInstruction(message)) continue;
		if (substantive && message.role === "user" && isHumanUser(message) && isBareContinuation(transcriptText(message))) continue;
		const text = transcriptText(message);
		if (text.length === 0) continue;
		entries.push(`[${transcriptLabel(message)}]\n${text}`);
	}
	let requests = "";
	if (entries.length > 0) {
		// The tail of a trimmed transcript is what the model reads. Keep what the
		// person typed, verbatim, so neither a summary nor a later step reports
		// that no goal was stated.
		const typed = humanRequests(messages, boundary).filter((text) => !isBareContinuation(text));
		if (typed.length > 0) {
			const listed = typed.slice(-6).map((text, index) => `${index + 1}. ${clipTaskText(text, TASK_HUMAN_CHARS)}`);
			requests = `[USER REQUESTS IN THIS TRANSCRIPT, VERBATIM, OLDEST FIRST]\n${listed.join("\n")}`;
		}
	}
	const compacted = messages.slice(0, boundary).some(isCompactCheckpoint);
	const lead = summarizing
		? "The transcript below is the conversation to condense. USER lines are what the person asked and must be kept in the checkpoint. The compaction instruction after this transcript asks for that checkpoint; it is not a new task, and it must not be answered by calling tools."
		: compacted
			? "Earlier turns were condensed into the compacted summary below. That summary is the standing task, not a reply to send. Continue it from the latest step; do not restate the summary, do not treat tool results as a new request, and do not repeat tool calls that already have results."
			: "Earlier turns in this DSH conversation already happened. Treat them as context only; do not repeat their tool calls.";
	return { lead, entries, requests, keepRequestList: summarizing };
}

function renderPriorHistory(parts) {
	if (parts.entries.length === 0) return "";
	const chunks = [parts.lead, ...parts.entries];
	if (parts.requests) chunks.push(parts.requests);
	return chunks.join("\n\n");
}

/**
 * Shorten a rebuilt transcript to the context budget.
 *
 * A transcript that fits is sent as-is. A compaction always keeps the verbatim
 * request list; any other rebuild adds that list only once turns are dropped,
 * so a short follow-up does not repeat every user line. The latest steps stay.
 * Turns dropped from the middle are named, so the tail is not the whole conversation.
 */
function fitCompactionTranscript(parts, budget) {
	const shown = parts.keepRequestList ? parts : { ...parts, requests: "" };
	const full = renderPriorHistory(shown);
	if (full.length <= budget || parts.entries.length === 0) return full;
	const glue = "\n\n";
	const kept = [];
	let used = parts.lead.length + glue.length + TRANSCRIPT_OMISSION_NOTE.length;
	if (parts.requests) used += glue.length + parts.requests.length;
	for (let index = parts.entries.length - 1; index >= 0; index--) {
		const entry = parts.entries[index];
		const extra = glue.length + entry.length;
		if (used + extra > budget) {
			if (kept.length === 0) {
				const room = budget - used - glue.length;
				if (room > 80) kept.push(`…${entry.slice(entry.length - (room - 1))}`);
			}
			break;
		}
		kept.push(entry);
		used += extra;
	}
	kept.reverse();
	const chunks = [parts.lead, TRANSCRIPT_OMISSION_NOTE, ...kept];
	if (parts.requests) chunks.push(parts.requests);
	let text = chunks.join(glue);
	if (text.length > budget) text = `…${text.slice(text.length - (budget - 1))}`;
	return text;
}

/**
 * Told to the model when the Cursor workstream died while DSH still held tool
 * results for it (long approval, remote close, and the like). The model then
 * chooses whether to finish, ask the user, or continue with those results.
 */
export const WORKSTREAM_CLOSED_NOTICE =
	"The previous Cursor run closed while waiting for tool results. The results below still apply. Decide whether to finish this turn, ask the user, or continue with further tools.";

/**
 * Told to the model when the next step continues a summarizer checkpoint.
 * That checkpoint's last assistant message is the compacted summary. An empty
 * resume continues it into the visible reply; this note is the user action
 * that replaces that resume.
 */
export const SUMMARY_CHECKPOINT_NOTICE =
	"The previous assistant message is an internal compacted summary of this conversation. Do not repeat it, quote it, or continue it as the reply. Use it only as background and continue the person's task.";

/**
 * Told to the model when plan mode or another rendered guidance edit keeps the
 * existing checkpoint. The conversation stays where it is; only this guidance
 * is new. A tool-result step sends it on that same checkpoint, because an
 * empty resume cannot carry the new prompt.
 */
export const SYSTEM_GUIDANCE_NOTICE =
	"The session guidance changed. Follow the guidance below from this step on. It is not a new request, and the conversation already in the checkpoint stays.";

/**
 * The compaction DSH applied to the history carried by one request, if any.
 *
 * DSH frees context by replacing a span of the conversation with a summary and
 * marking that message `source.kind = "compact-checkpoint"` with the id of the
 * compaction. The adapter compares that id with the one its persisted Cursor
 * conversation was built from: equal means the checkpoint still describes the
 * history DSH is sending. A different id, or an id on only one of the two
 * sides, means DSH has rewritten that history. The id is taken from the
 * messages of this request; a missing marker is not filled in from the
 * stored session.
 *
 * @param options The DSH request whose message history is being sent.
 * @returns The newest compaction id in the history, or undefined when it has none.
 */
function compactionIdOf(options) {
	let id;
	for (const message of options.messages ?? []) {
		if (message.source?.kind !== "compact-checkpoint") continue;
		id = message.source.compactionId ?? "compact-checkpoint";
	}
	return id;
}

function decodeXmlText(value) {
	return String(value ?? "")
		.replace(/&quot;/gi, '"')
		.replace(/&apos;/gi, "'")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&amp;/gi, "&");
}

function parseTagAttributes(source) {
	const attributes = {};
	const pattern = /([A-Za-z_][\w-]*)\s*=\s*"([\s\S]*?)"/g;
	for (let match; (match = pattern.exec(source)) !== null;) attributes[match[1]] = decodeXmlText(match[2]);
	return attributes;
}

function resolveTextTool(candidate, tools) {
	const available = tools ?? [];
	const normalized = String(candidate ?? "").toLowerCase();
	let tool = available.find((entry) => {
		const name = String(entry.name).toLowerCase();
		return normalized === name || normalized.endsWith(`_${name}`);
	});
	if (tool !== undefined) return tool;
	const aliases = {
		shell: ["pwsh", "bash"],
		read: ["read"],
		glob: ["glob"],
		grep: ["grep"],
		write: ["write"],
		edit: ["edit"],
	};
	for (const name of aliases[normalized] ?? []) {
		tool = available.find((entry) => String(entry.name).toLowerCase() === name);
		if (tool !== undefined) return tool;
	}
	return undefined;
}

/**
 * DSH's shell tools reject a call before it runs when `description` is required
 * and the model omits it. The field is only the label shown on the tool card,
 * so a missing or blank one is filled from the command instead of failing the step.
 */
function fillRequiredDescription(tool, args) {
	const required = tool.parameters?.required;
	if (!Array.isArray(required) || !required.includes("description")) return;
	if (typeof args.description === "string" && args.description.trim().length > 0) return;
	const command = typeof args.command === "string" ? args.command.split("\n", 1)[0] : "";
	args.description = command.trim().length > 0 ? clipText(command, 80) : `Run ${tool.name}`;
}

function normalizeTextToolArguments(tool, raw) {
	const args = { ...raw };
	if (tool.name === "read" && args.file_path === undefined && args.path !== undefined) {
		args.file_path = args.path;
		delete args.path;
	}
	if (tool.name === "glob") {
		if (args.pattern === undefined && args.glob_pattern !== undefined) args.pattern = args.glob_pattern;
		if (args.path === undefined && args.target_directory !== undefined) args.path = args.target_directory;
		delete args.glob_pattern;
		delete args.target_directory;
	}
	for (const [key, value] of Object.entries(args)) {
		const type = tool.parameters?.properties?.[key]?.type;
		if ((type === "number" || type === "integer") && typeof value === "string" && value.trim() !== "") {
			const number = Number(value);
			if (Number.isFinite(number)) args[key] = number;
		} else if (type === "boolean" && typeof value === "string") {
			if (value.toLowerCase() === "true") args[key] = true;
			else if (value.toLowerCase() === "false") args[key] = false;
		} else if ((type === "object" || type === "array") && typeof value === "string") {
			try { args[key] = JSON.parse(value); } catch {}
		}
	}
	fillRequiredDescription(tool, args);
	return args;
}

/**
 * Recover Cursor models that print tool-call XML as text instead of emitting
 * an execServerMessage.mcpArgs frame. This is a fallback for contaminated or
 * compacted conversations; protocol-native MCP calls remain the primary path.
 */
export function parseTextToolCalls(text, tools) {
	const calls = [];
	const pattern = /<tool_call\b([^>]*)>([\s\S]*?)<\/tool_call>/gi;
	for (let match; (match = pattern.exec(String(text ?? ""))) !== null;) {
		const attributes = parseTagAttributes(match[1]);
		const tool = resolveTextTool(attributes.name ?? attributes.id, tools);
		if (tool === undefined) continue;
		const rawArgs = {};
		const parameterPattern = /<parameter\s+name="([^"]+)"\s*>([\s\S]*?)<\/parameter>/gi;
		for (let parameter; (parameter = parameterPattern.exec(match[2])) !== null;) {
			rawArgs[parameter[1]] = decodeXmlText(parameter[2].trim());
		}
		for (const [key, value] of Object.entries(attributes)) {
			if (key !== "id" && key !== "name") rawArgs[key] = value;
		}
		if (Object.keys(rawArgs).length === 0) {
			const body = decodeXmlText(match[2]).trim();
			if (body.startsWith("{")) {
				try { Object.assign(rawArgs, JSON.parse(body)); } catch {}
			}
		}
		calls.push({
			id: `text-tool-${crypto.randomUUID()}`,
			name: tool.name,
			arguments: JSON.stringify(normalizeTextToolArguments(tool, rawArgs)),
		});
	}
	return calls;
}

/**
 * Build a fresh state with root prompt blobs only. Current Cursor servers reject
 * hand-encoded field-8 turns, and a system blob is not the prompt the model
 * runs. Earlier turns stay out of this blob; the rebuilt user action carries
 * them. The blob is only the real system prompt.
 */
export function buildInitialConversationState(options) {
	const systemParts = [options.system ?? ""];
	for (const message of options.messages ?? []) {
		if (message.role === "system") systemParts.push(flattenBlocks(message.content));
	}
	const systemText = systemParts.filter((part) => part.length > 0).join("\n\n").trim();
	const blobStore = new Map();
	const rootPromptBlobIds = [];
	if (systemText.length > 0) {
		const payload = textEncoder.encode(JSON.stringify({ role: "system", content: systemText }));
		const id = sha256(payload);
		blobStore.set(Buffer.from(id).toString("hex"), payload);
		rootPromptBlobIds.push(id);
	}
	return {
		conversationState: encodeConversationState({ rootPromptBlobIds, turns: [], systemText }),
		blobStore,
		systemText,
	};
}

/**
 * Fold DSH history into Cursor's turn-based conversation state.
 *
 * The last user message becomes the new `ConversationAction`; everything
 * before it is the durable turn history. Tool results are rendered as user
 * messages so a follow-up run after DSH executes a tool carries the result
 * back to the model. The system prompt travels as a blob referenced by
 * `rootPromptMessagesJson`; the server fetches it through the KV handshake.
 */
export function buildConversationState(options) {
	const systemParts = [options.system ?? ""];
	const turns = [];
	let currentUser = null;
	let currentSteps = [];

	const flushTurn = () => {
		if (currentUser !== null) {
			const userBytes = encodeUserMessage({ text: currentUser, messageId: randomUUID() });
			const turnBytes = encodeAgentTurn(userBytes, currentSteps);
			turns.push(encodeTurnStructure(turnBytes));
		}
		currentUser = null;
		currentSteps = [];
	};

	for (const message of options.messages ?? []) {
		if (message.role === "system") {
			systemParts.push(flattenBlocks(message.content));
			continue;
		}
		if (message.role === "user") {
			flushTurn();
			currentUser = flattenBlocks(message.content);
			continue;
		}
		if (message.role === "tool") {
			// Same place a nested tool-result user message would sit: close the
			// assistant turn, then let the outcome become the next action text.
			flushTurn();
			currentUser = flattenBlocks(message.content);
			continue;
		}
		if (message.role === "assistant") {
			const text = renderAssistant(message.content);
			if (currentUser === null) currentUser = ""; // assistant-first history: implicit turn
			if (text.length > 0) currentSteps.push(encodeAssistantStep(text));
		}
	}

	// The final pending user message is the action, not part of history.
	let actionText = "";
	if (currentUser !== null) {
		actionText = currentUser;
	}
	currentUser = null;
	currentSteps = [];

	const systemText = systemParts.filter((part) => part.length > 0).join("\n").trim();
	const blobStore = new Map();
	const rootPromptBlobIds = [];
	if (systemText.length > 0) {
		const payload = textEncoder.encode(JSON.stringify({ role: "system", content: systemText }));
		const id = sha256(payload);
		blobStore.set(Buffer.from(id).toString("hex"), payload);
		rootPromptBlobIds.push(id);
	}

	const conversationState = encodeConversationState({ rootPromptBlobIds, turns, systemText });
	const userBytes = encodeUserMessage({ text: actionText, messageId: randomUUID() });
	const action = encodeUserMessageAction(userBytes);
	return { conversationState, action, blobStore, systemText };
}

/**
 * Build the full `AgentClientMessage` payload for one run.
 *
 * When a persisted checkpoint for this conversation exists (captured from a
 * previous run's `conversation_checkpoint_update`), it becomes the
 * conversation state and its referenced blobs are served from the persisted
 * blob store. The user action is only this step. With no checkpoint, earlier
 * turns go on the user action and the system blob is only the system prompt.
 * `actionNote` prefixes that action when the Cursor workstream had to be abandoned.
 * `extras.actionKind` selects `resume` or `summarize` instead of a user message.
 * Both require the checkpoint already in `persisted`.
 */
export function buildRunPayload(options, modelId, persisted, images = [], extras = {}) {
	const actionKind = extras.actionKind === "resume" || extras.actionKind === "summarize" ? extras.actionKind : "user";
	if (actionKind !== "user" && persisted?.checkpoint !== undefined) {
		const action = actionKind === "resume" ? encodeResumeAction() : encodeSummarizeAction();
		const runRequest = encodeRunRequest({
			conversationState: persisted.checkpoint,
			action,
			modelDetails: encodeModelDetails(modelId),
			conversationId: randomUUID(),
		});
		return { payload: encodeRunMessage(runRequest), blobStore: new Map(persisted.blobs ?? []) };
	}
	let conversationState;
	let blobStore;
	let actionText;
	if (persisted?.checkpoint !== undefined) {
		// The checkpoint already encodes prior turns. DSH may append both the
		// human request and a runtime-context user message, so combine the whole
		// trailing user group rather than selecting only the final message.
		conversationState = persisted.checkpoint;
		blobStore = persisted.blobs ?? new Map();
		actionText = currentActionText(options, extras.standingRequest, {
			summaryAdopted: extras.summaryAdopted === true,
			deliveredFingerprint: persisted?.deliveredFingerprint,
		});
	} else {
		// On first use, or after a restart, eviction, or lost workstream, there is
		// no server checkpoint. Never hand-encode field-8 turns: current Cursor
		// servers treat them as blob ids. History rides on the action.
		const built = buildInitialConversationState(options);
		conversationState = built.conversationState;
		blobStore = built.blobStore;
		actionText = currentActionText(options, extras.standingRequest, {
			rebuilt: true,
			contextWindow: extras.contextWindow,
		});
	}
	const note = typeof extras.actionNote === "string" ? extras.actionNote.trim() : "";
	if (note.length > 0) {
		const labeled = `[RUNTIME CONTEXT]\n${note}`;
		actionText = actionText.length > 0 ? `${labeled}\n\n${actionText}` : labeled;
	}
	const selected = Array.isArray(images) ? images : [];
	const text = actionText.length > 0 || selected.length === 0 ? actionText : "The user attached an image.";
	const userBytes = encodeUserMessage({ text, messageId: randomUUID(), images: selected });
	const action = encodeUserMessageAction(userBytes);
	const modelDetails = encodeModelDetails(modelId);
	const runRequest = encodeRunRequest({
		conversationState,
		action,
		modelDetails,
		conversationId: randomUUID(),
	});
	return { payload: encodeRunMessage(runRequest), blobStore };
}

//#endregion

//#region models discovery
/**
 * Fetch usable models from Cursor's unary `GetUsableModels` endpoint.
 * The request body is the raw (unframed) empty protobuf message.
 */
export async function fetchUsableModels(accessToken, options = {}) {
	const fetchImpl = options.fetch ?? nativeFetch;
	const response = await fetchImpl(`${CURSOR_BASE_URL}${CURSOR_MODELS_PATH}`, {
		method: "POST",
		redirect: "error",
		headers: {
			"content-type": "application/proto",
			authorization: `Bearer ${accessToken}`,
			"x-ghost-mode": "true",
			"x-cursor-client-version": CURSOR_CLIENT_VERSION,
			"x-cursor-client-type": "cli",
			"user-agent": "dsh-cursor-subscription/0.1.0",
		},
		body: new Uint8Array(0),
		signal: options.signal,
	});
	if (!response.ok) throw new Error(`Cursor model discovery failed (HTTP ${response.status})`);
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.length === 0) throw new Error("Cursor model discovery returned an empty response");
	// The body may be raw protobuf or Connect-framed; try both.
	const models = decodeUsableModels(bytes);
	if (models.length > 0) return models;
	const frameReader = new ConnectFrameReader();
	frameReader.push(bytes);
	frameReader.finish();
	const framed = [];
	for (;;) {
		const frame = await frameReader.next();
		if (frame === undefined) break;
		if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) break;
		framed.push(...decodeUsableModels(frame.payload));
	}
	return framed;
}
//#endregion

//#region usage
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Extract the legacy request bucket from the `/api/usage` model map. Cursor's
 * dashboard hardcodes the `"gpt-4"` entry for the legacy quota; when absent we
 * fall back to the quota-bearing bucket with the largest limit.
 */
export function parseLegacyBucket(json) {
	if (!record(json)) return undefined;
	const gpt4 = json["gpt-4"];
	if (record(gpt4) && typeof gpt4.numRequests === "number") {
		return { numRequests: gpt4.numRequests, maxRequestUsage: gpt4.maxRequestUsage };
	}
	let best;
	let bestLimit = 0;
	for (const value of Object.values(json)) {
		if (record(value) && typeof value.numRequests === "number") {
			const limit = typeof value.maxRequestUsage === "number" ? value.maxRequestUsage : 0;
			if (limit > bestLimit) {
				bestLimit = limit;
				best = { numRequests: value.numRequests, maxRequestUsage: value.maxRequestUsage };
			}
		}
	}
	return best;
}

/** Cursor converts included on-plan spend (cents) to requests at ~4 cents each. */
export function getRequestCountFromSpendCents(cents) {
	return typeof cents === "number" && cents > 0 ? Math.ceil(cents / 4) : 0;
}

/**
 * Compute included-request usage the way Cursor's dashboard does:
 * `used = team ? ceil(spendCents/4) : legacy.numRequests`,
 * `limit = team ? 500 * requestQuotaPerSeat : legacy.maxRequestUsage`.
 */
export function computeIncludedRequests({ legacy, isTeam, planUsedCents, requestQuotaPerSeat }) {
	const usedFromSpend =
		typeof planUsedCents === "number" && planUsedCents > 0 ? getRequestCountFromSpendCents(planUsedCents) : undefined;
	const used = isTeam ? usedFromSpend ?? legacy?.numRequests : legacy?.numRequests;
	const limit = isTeam && typeof requestQuotaPerSeat === "number" ? 500 * requestQuotaPerSeat : legacy?.maxRequestUsage;
	if (typeof used !== "number" || typeof limit !== "number" || limit <= 0) return undefined;
	return {
		used,
		limit,
		remaining: Math.max(0, limit - used),
		pct: Math.round((used / limit) * 1000) / 10,
	};
}

function centsToDollars(cents) {
	return typeof cents === "number" && Number.isFinite(cents) ? Math.round((cents / 100) * 100) / 100 : undefined;
}

function asFiniteNumber(value) {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		if (Number.isFinite(n)) return n;
	}
	return undefined;
}

function firstFinite(...values) {
	for (const value of values) {
		const n = asFiniteNumber(value);
		if (n !== undefined) return n;
	}
	return undefined;
}

function percentFromUsageMessage(message) {
	if (typeof message !== "string") return undefined;
	const match = message.match(/(\d+(?:\.\d+)?)\s*%/);
	return match ? asFiniteNumber(match[1]) : undefined;
}

/** Project `/api/usage-summary` into browser-safe usage facts. */
export function parseUsageSummary(json) {
	if (!record(json)) return {};
	const out = {};
	if (typeof json.membershipType === "string") out.membershipType = json.membershipType;
	if (typeof json.isUnlimited === "boolean") out.isUnlimited = json.isUnlimited;
	if (typeof json.billingCycleStart === "string") out.billingCycleStart = json.billingCycleStart;
	if (typeof json.billingCycleEnd === "string") out.billingCycleEnd = json.billingCycleEnd;
	if (json.limitType === "team") out.isTeam = true;
	const individualPlan = record(json.individualUsage?.plan) ? json.individualUsage.plan : undefined;
	const teamPlan = record(json.teamUsage?.plan) ? json.teamUsage.plan : undefined;
	if (individualPlan !== undefined || teamPlan !== undefined) {
		const used = firstFinite(individualPlan?.used, teamPlan?.used);
		const limit = firstFinite(individualPlan?.limit, teamPlan?.limit);
		const totalPercentUsed = firstFinite(individualPlan?.totalPercentUsed, teamPlan?.totalPercentUsed);
		const autoPercentUsed = firstFinite(individualPlan?.autoPercentUsed, teamPlan?.autoPercentUsed);
		let apiPercentUsed = firstFinite(individualPlan?.apiPercentUsed, teamPlan?.apiPercentUsed);
		if (apiPercentUsed === undefined) {
			apiPercentUsed = percentFromUsageMessage(json.namedModelSelectedDisplayMessage);
		}
		if (used !== undefined) out.planUsedCents = used;
		if (limit !== undefined) out.planLimitCents = limit;
		if (totalPercentUsed !== undefined) out.totalPercentUsed = totalPercentUsed;
		if (autoPercentUsed !== undefined) out.autoPercentUsed = autoPercentUsed;
		if (apiPercentUsed !== undefined) out.apiPercentUsed = apiPercentUsed;
	}
	const onDemand = json.individualUsage?.onDemand;
	if (record(onDemand)) {
		const usedDollars = centsToDollars(onDemand.used);
		const limitDollars = centsToDollars(onDemand.limit);
		const remainingDollars = centsToDollars(onDemand.remaining);
		if (usedDollars !== undefined || limitDollars !== undefined) {
			out.individualOnDemand = {
				...usedDollars === undefined ? {} : { usedDollars },
				...limitDollars === undefined ? {} : { limitDollars },
				...remainingDollars === undefined ? {} : { remainingDollars },
			};
		}
	}
	const teamOnDemand = json.teamUsage?.onDemand;
	if (record(teamOnDemand)) {
		const usedDollars = centsToDollars(teamOnDemand.used);
		const limitDollars = centsToDollars(teamOnDemand.limit);
		const remainingDollars = centsToDollars(teamOnDemand.remaining);
		if (usedDollars !== undefined || limitDollars !== undefined) {
			out.teamOnDemand = {
				...usedDollars === undefined ? {} : { usedDollars },
				...limitDollars === undefined ? {} : { limitDollars },
				...remainingDollars === undefined ? {} : { remainingDollars },
			};
		}
	}
	return out;
}

/**
 * Classify one aggregation row into the included-usage pool whose percentage
 * it draws on. Cursor's own usage table splits rows with the same `tier`
 * field: tier 2 is the Cursor Models (Auto + Composer) pool, and every other
 * row — named models, plus `default` rows at tier 1 that the dashboard labels
 * "auto (overflow)" — is billed to the Other Models (API) pool.
 */
export function usageModelPool(entry) {
	const intent = typeof entry?.modelIntent === "string" ? entry.modelIntent.trim() : "";
	const tier = asFiniteNumber(entry?.tier);
	if (tier === 2) return "auto";
	if (tier === undefined && intent === "default") return "auto";
	return "api";
}

/** Token counts one aggregation row reports; a row with none stays unknown. */
function aggregationTokens(entry) {
	let total;
	for (const field of ["inputTokens", "outputTokens", "cacheWriteTokens", "cacheReadTokens"]) {
		const value = asFiniteNumber(entry?.[field]);
		if (value === undefined) continue;
		total = (total ?? 0) + value;
	}
	return total;
}

/**
 * Read the aggregation rows into the pool subtotals both projections need.
 * Rows are classified exactly like the dashboard's usage table, and a
 * `default` row at tier 1 is Auto usage that spilled out of the Cursor Models
 * pool and is billed to Other Models.
 */
function collectModelUsage(json) {
	const rows = [];
	const poolCents = { auto: 0, api: 0 };
	const poolTokens = { auto: 0, api: 0 };
	if (!record(json) || !Array.isArray(json.aggregations)) return { rows, poolCents, poolTokens };
	for (const entry of json.aggregations) {
		if (!record(entry) || typeof entry.modelIntent !== "string") continue;
		const id = entry.modelIntent.trim();
		if (!id) continue;
		const cents = asFiniteNumber(entry.totalCents);
		if (cents === undefined || cents <= 0) continue;
		const pool = usageModelPool(entry);
		const tokens = aggregationTokens(entry);
		rows.push({
			id,
			cents,
			pool,
			overflow: id === "default" && pool === "api" && asFiniteNumber(entry.tier) === 1,
			...tokens === undefined ? {} : { tokens },
		});
		poolCents[pool] += cents;
		poolTokens[pool] += tokens ?? 0;
	}
	rows.sort((a, b) => b.cents - a.cents);
	return { rows, poolCents, poolTokens };
}

/**
 * Project one aggregation payload into the per-model rows plus the pool
 * token totals.
 *
 * `pct` is what Cursor's own usage table prints for a model row: the model's
 * share of its pool's spend times that pool's reported percentage, so one
 * Other Models model reads the same percentage as the pool row above it. A
 * model whose pool percentage was not reported carries no `pct` at all.
 */
function projectModelUsage(json, options = {}) {
	const limit = options.limit ?? MAX_USAGE_MODELS;
	const { rows, poolCents, poolTokens } = collectModelUsage(json);
	const poolPercent = {
		auto: asFiniteNumber(options.autoPercentUsed),
		api: asFiniteNumber(options.apiPercentUsed),
	};
	const cap = Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), rows.length) : rows.length;
	const models = [];
	for (let index = 0; index < cap; index++) {
		const row = rows[index];
		const model = {
			id: row.id,
			pool: row.pool,
			spentDollars: Math.round((row.cents / 100) * 100) / 100,
		};
		if (row.tokens !== undefined) model.tokens = row.tokens;
		if (row.overflow === true) model.overflow = true;
		const percent = poolPercent[row.pool];
		if (percent !== undefined && poolCents[row.pool] > 0) {
			model.pct = Math.round((row.cents / poolCents[row.pool]) * percent * 10) / 10;
		}
		models.push(model);
	}
	return { models, pools: { auto: { tokens: poolTokens.auto }, api: { tokens: poolTokens.api } } };
}

/**
 * Project `/api/dashboard/get-aggregated-usage-events` into a browser-safe
 * per-model list. Cursor's named/API models (Claude, Grok, GPT, …) live here;
 * `/api/usage` only exposes the legacy `gpt-4` quota bucket.
 */
export function parseModelAggregations(json, options = {}) {
	return projectModelUsage(json, options).models;
}

/** The full projection the settings panel's included-usage table renders. */
export function parseModelUsage(json, options = {}) {
	return projectModelUsage(json, options);
}

/**
 * Pool facts for the panel's included-usage table: Cursor's reported pool
 * percentage, plus the pool's token total when the aggregated read succeeded.
 * A pool with neither is left out, so the panel never prints an empty row.
 */
export function usagePools(parsed, modelUsage) {
	const pools = {};
	for (const [pool, percent] of [["auto", parsed?.autoPercentUsed], ["api", parsed?.apiPercentUsed]]) {
		const facts = {};
		const pct = asFiniteNumber(percent);
		if (pct !== undefined) facts.pct = pct;
		if (modelUsage !== undefined) facts.tokens = modelUsage.pools[pool].tokens;
		if (Object.keys(facts).length > 0) pools[pool] = facts;
	}
	return pools;
}

/** Pull `requestQuotaPerSeat` for the active team from `/api/dashboard/teams`. */
export function parseRequestQuotaPerSeat(json, teamId) {
	if (!record(json) || !Array.isArray(json.teams)) return undefined;
	const match = (teamId ? json.teams.find((t) => String(t?.id) === String(teamId)) : undefined) ?? json.teams[0];
	const quota = match?.requestQuotaPerSeat ?? match?.request_quota_per_seat;
	return typeof quota === "number" && Number.isFinite(quota) ? quota : undefined;
}

function usageDaysLeft(billingCycleEnd, now) {
	const end = new Date(billingCycleEnd).getTime();
	if (!Number.isFinite(end)) return undefined;
	return Math.max(0, Math.ceil((end - now) / (24 * 60 * 60 * 1000)));
}

/**
 * Read usage from Cursor's dashboard endpoints using the same session cookie
 * the web dashboard sends. The browser receives only the parsed projection;
 * the access token and cookie are request-local host values. Concurrent polls
 * share one in-flight request; successful reads are cached for a short TTL.
 */
export class CursorUsageReader {
	constructor(auth, options = {}) {
		this.auth = auth;
		this.fetch = options.fetch ?? nativeFetch;
		this.now = options.now ?? Date.now;
		this.ttlMs = options.ttlMs ?? USAGE_TTL_MS;
		this.logger = options.logger;
		this.#cache = { at: 0, value: undefined };
	}

	#cache;

	#log(level, message, ...args) {
		try {
			this.logger?.[level]?.(`cursor-subscription: ${message}`, ...args);
		} catch {}
	}

	async #request(url, cookie, options = {}) {
		const response = await this.fetch(url, {
			method: options.method ?? "GET",
			// Same-host only: nativeFetch will not carry this cookie to another host.
			redirect: "follow",
			headers: {
				accept: "application/json",
				origin: USAGE_API_ORIGIN,
				referer: "https://cursor.com/dashboard",
				cookie,
				"user-agent": "dsh-cursor-subscription/0.2.0",
				...(options.body === undefined ? {} : { "content-type": "application/json" }),
			},
			...options.body === undefined ? {} : { body: JSON.stringify(options.body) },
			signal: options.signal,
		});
		if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
		const text = await response.text();
		try {
			return JSON.parse(text);
		} catch (error) {
			throw new Error(`unreadable JSON from ${url}`, { cause: error });
		}
	}

	async #tryRequest(url, cookie, options = {}) {
		try {
			return { ok: true, value: await this.#request(url, cookie, options) };
		} catch (error) {
			this.#log("warn", "usage request failed: %s", error instanceof Error ? error.message : error);
			return { ok: false, error };
		}
	}

	#mergeSignals(signal, timeoutMs) {
		const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 && typeof AbortSignal.timeout === "function"
			? AbortSignal.timeout(timeoutMs)
			: undefined;
		if (signal === undefined) return timeout;
		if (timeout === undefined) return signal;
		return typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : signal;
	}

	async read({ force = false, signal } = {}) {
		const now = this.now();
		if (!force && this.#cache.value !== undefined && now - this.#cache.at < this.ttlMs) {
			return structuredClone(this.#cache.value);
		}
		const credential = await this.auth.credential({ signal });
		const userSub = getTokenSub(credential.access);
		if (userSub === undefined) throw new Error("Cursor session token has no usable user identity");
		const cookie = `WorkosCursorSessionToken=${userSub}::${credential.access}`;

		const [usageResult, summaryResult, teamsResult] = await Promise.all([
			this.#tryRequest(`${USAGE_URL}?user=${encodeURIComponent(userSub)}`, cookie, { signal }),
			this.#tryRequest(USAGE_SUMMARY_URL, cookie, { signal }),
			this.#tryRequest(USAGE_TEAMS_URL, cookie, { method: "POST", body: { activeOnly: false }, signal }),
		]);
		if (!usageResult.ok && !summaryResult.ok) {
			const failed = summaryResult.error ?? usageResult.error;
			throw failed instanceof Error ? failed : new Error("Could not read Cursor usage");
		}
		const usage = usageResult.ok ? usageResult.value : undefined;
		const summary = summaryResult.ok ? summaryResult.value : undefined;
		const teams = teamsResult.ok ? teamsResult.value : undefined;

		const legacy = parseLegacyBucket(usage);
		const parsed = parseUsageSummary(summary);
		const requestQuotaPerSeat = parseRequestQuotaPerSeat(teams);
		const includedRequests =
			computeIncludedRequests({
				legacy,
				isTeam: parsed.isTeam === true,
				planUsedCents: parsed.planUsedCents,
				requestQuotaPerSeat,
			}) ?? (legacy !== undefined ? computeIncludedRequests({ legacy, isTeam: false }) : undefined);

		const modelUsage = await this.#readModelUsage(cookie, parsed, now, signal);
		const hasPlan =
			parsed.totalPercentUsed !== undefined || parsed.autoPercentUsed !== undefined || parsed.apiPercentUsed !== undefined;

		const value = {
			fetchedAt: now,
			membershipType: parsed.membershipType,
			isUnlimited: parsed.isUnlimited,
			isTeam: parsed.isTeam,
			billingCycle: parsed.billingCycleEnd === undefined ? undefined : {
				start: parsed.billingCycleStart,
				end: parsed.billingCycleEnd,
				daysLeft: usageDaysLeft(parsed.billingCycleEnd, now),
			},
			plan: hasPlan ? {
				...parsed.totalPercentUsed === undefined ? {} : { totalPercentUsed: parsed.totalPercentUsed },
				...parsed.autoPercentUsed === undefined ? {} : { autoPercentUsed: parsed.autoPercentUsed },
				...parsed.apiPercentUsed === undefined ? {} : { apiPercentUsed: parsed.apiPercentUsed },
			} : undefined,
			includedRequests,
			individualOnDemand: parsed.individualOnDemand,
			teamOnDemand: parsed.teamOnDemand,
			pools: usagePools(parsed, modelUsage),
			models: modelUsage?.models ?? [],
		};
		this.#cache = { at: now, value };
		this.#log("info", "usage read: %s", JSON.stringify({ membershipType: value.membershipType, includedRequests: value.includedRequests, models: value.models.length, apiPercentUsed: value.plan?.apiPercentUsed }));
		return structuredClone(value);
	}

	/**
	 * Read the per-model aggregation for the billing window. Returns the model
	 * rows plus the pool token totals, or undefined when the read failed — the
	 * panel then keeps the pool percentages from `/api/usage-summary` and shows
	 * the token cells as unavailable.
	 */
	async #readModelUsage(cookie, parsed, now, signal) {
		const start = parsed.billingCycleStart !== undefined ? new Date(parsed.billingCycleStart).getTime() : now - 32 * 24 * 60 * 60 * 1000;
		const end = parsed.billingCycleEnd !== undefined ? new Date(parsed.billingCycleEnd).getTime() : now;
		if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
		try {
			const aggregated = await this.#request(USAGE_AGGREGATED_URL, cookie, {
				method: "POST",
				body: { teamId: 0, startDate: start, endDate: end },
				signal: this.#mergeSignals(signal, 8_000),
			});
			return parseModelUsage(aggregated, {
				autoPercentUsed: parsed.autoPercentUsed,
				apiPercentUsed: parsed.apiPercentUsed,
			});
		} catch (error) {
			this.#log("warn", "aggregated model usage unavailable: %s", error instanceof Error ? error.message : error);
			return undefined;
		}
	}

	clear() {
		this.#cache = { at: 0, value: undefined };
	}
}
//#endregion

//#region adapter
/** Native Cursor tools stay refused for the rest of the conversation. */
function nativeToolsClosed() {
	return "Native tools will not work from now on; do not call them again.";
}

/** Keep calling MCP tools in the namespace this plugin advertises. */
function useMcpFromNowOn() {
	return `From now on, use the MCP tools in the \`${MCP_PROVIDER_IDENTIFIER}\` namespace, not native tools.`;
}

/** One registered tool, addressed as that namespace's MCP tool. */
function mcpTool(name) {
	return `the \`${name}\` MCP tool in the \`${MCP_PROVIDER_IDENTIFIER}\` namespace`;
}

/**
 * Reason text for a declined native exec.
 * The general form names the namespace. A guided form replaces the middle
 * clause with the registered counterpart.
 * @param {string} [instruction]
 */
function declineReasonText(instruction) {
	const step = instruction ?? `Use the MCP tools in the \`${MCP_PROVIDER_IDENTIFIER}\` namespace instead.`;
	return `Tool not available in this environment. ${nativeToolsClosed()} ${step} ${useMcpFromNowOn()}`;
}

export const TOOL_REJECT_REASON = declineReasonText();

/** Block indices are fixed per type so the assembler keeps blocks distinct. */
const TEXT_BLOCK_INDEX = 0;
const REASONING_BLOCK_INDEX = 1;
const TOOL_BLOCK_INDEX = 2;
/**
 * Progress notes ride their own reasoning block, so the model's own thinking
 * stays exactly what the model produced. Reasoning is the only channel an
 * adapter has for showing work that is not answer text, and a Cursor step
 * otherwise reduces to one sentence plus a tool card: the protocol round trips
 * that cost the turn most of its wall clock — a declined native tool call, a
 * tool-schema fetch — are invisible, and a turn of them reads as the same
 * request being submitted again and again.
 */
export const PROGRESS_BLOCK_INDEX = 3;
/**
 * First block index for an assistant image. Tool-call indexes start at 2 and
 * the progress line stays on 3, so generated images begin well above both.
 */
export const IMAGE_BLOCK_INDEX = 1000;

/**
 * One reader-visible progress line.
 * @param text What just happened, in one clause.
 * @returns A reasoning delta the conversation view renders as process.
 */
function cursorProgress(text) {
	return { type: "reasoning-delta", index: PROGRESS_BLOCK_INDEX, text: `[cursor] ${text}\n` };
}

const WEB_ACTIVITY_LABEL = Object.freeze({
	webSearch: "web search",
	exaSearch: "Exa search",
	exaFetch: "Exa fetch",
	webFetch: "web fetch",
	generateImage: "image generation",
});

function clipText(value, max) {
	const text = String(value ?? "").replace(/\s+/g, " ").trim();
	if (text.length <= max) return text;
	return `${text.slice(0, max - 1)}…`;
}

/** One progress line for a hosted web gate or the sources Cursor returned. */
function formatWebActivity(activity) {
	const label = WEB_ACTIVITY_LABEL[activity.kind] ?? "web search";
	const subject = clipText(activity.subject, 120);
	if (activity.outcome === "pending" || activity.outcome === undefined) {
		return subject.length > 0 ? `Cursor ${label}: ${subject}` : `Cursor ${label} approved`;
	}
	if (activity.outcome === "error") {
		const detail = clipText(activity.error, 160);
		return detail.length > 0 ? `Cursor ${label} failed: ${detail}` : `Cursor ${label} failed`;
	}
	const sources = activity.sources ?? [];
	if (sources.length > 0) {
		const listed = sources.slice(0, 4).map((source) => {
			if (source.title && source.url) return `${source.title} (${source.url})`;
			return source.title || source.url;
		}).join("; ");
		return `Cursor ${label} returned ${sources.length}: ${clipText(listed, 280)}`;
	}
	return subject.length > 0 ? `Cursor ${label} finished: ${subject}` : `Cursor ${label} finished`;
}

const IMAGE_SIGNATURES = Object.freeze([
	{ mediaType: "image/png", extension: "png", match: (data) => data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 },
	{ mediaType: "image/jpeg", extension: "jpg", match: (data) => data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff },
	{ mediaType: "image/gif", extension: "gif", match: (data) => data.length >= 6 && data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x38 },
	{ mediaType: "image/webp", extension: "webp", match: (data) => data.length >= 12 && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50 },
]);

/**
 * Turn Cursor's GenerateImageSuccess payload into bytes the attachment service
 * accepts. The field is a string, usually base64 or a data URL; a length-delimited
 * payload that is already a PNG, JPEG, GIF, or WebP is used as-is.
 * @param value Raw field bytes, or the decoded base64 text.
 * @returns `{ data, mediaType, extension }`, or undefined when the payload is not one of those images.
 */
export function decodeCursorImagePayload(value) {
	if (value instanceof Uint8Array) {
		const direct = IMAGE_SIGNATURES.find((entry) => entry.match(value));
		if (direct !== undefined) {
			return { data: Uint8Array.from(value), mediaType: direct.mediaType, extension: direct.extension };
		}
		value = new TextDecoder().decode(value);
	}
	const text = String(value ?? "").trim();
	if (text.length === 0) return undefined;
	const dataUrl = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(text);
	const encoded = (dataUrl ? dataUrl[2] : text).replace(/\s+/g, "");
	if (encoded.length < 8 || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return undefined;
	const data = new Uint8Array(Buffer.from(encoded, "base64"));
	const signature = IMAGE_SIGNATURES.find((entry) => entry.match(data));
	if (signature === undefined) return undefined;
	return { data, mediaType: signature.mediaType, extension: signature.extension };
}

/** Safe image leaf, or undefined when the name is not already one. */
function imageLeaf(filePath) {
	const leaf = String(filePath ?? "").split(/[\\/]/).pop() ?? "";
	const cleaned = leaf.replace(/[^\w.-]+/g, "-").replace(/^-+/, "").replace(/^\.+/, "");
	if (/^[-\w.]{1,120}\.(?:png|jpe?g|gif|webp)$/i.test(cleaned)) return cleaned;
	return undefined;
}

function imageFileName(filePath, extension) {
	return imageLeaf(filePath) ?? `cursor-image.${extension}`;
}

/**
 * Persist one generated image before the assistant block that names it.
 * A missing service or a payload that is not an image becomes a progress note;
 * the Run itself has already finished the draw.
 * @param update Completed generate-image summary.
 * @param attachments DSH attachment service, if this profile mounted one.
 * @returns `{ block, note }` when stored, otherwise `{ note }`.
 */
function rememberImagePath(stored, workspace, path) {
	if (typeof path !== "string" || path.length === 0) return;
	stored.add(path);
	stored.add(isAbsolute(path) ? resolve(path) : resolve(workspace, path));
}

function imageAlreadyStored(stored, workspace, path) {
	if (typeof path !== "string" || path.length === 0) return false;
	if (stored.has(path)) return true;
	const full = isAbsolute(path) ? resolve(path) : resolve(workspace, path);
	return stored.has(full);
}

/** Whether `candidate` is `directory` itself or lies below it. */
function isWithin(directory, candidate) {
	const rel = relative(resolve(directory), candidate);
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** Largest tool-output file returned in one read. A larger file is cut, and the note tells the model to read a range. */
const AGENT_TOOLS_READ_MAX_BYTES = 1024 * 1024;

/**
 * File name of a Cursor spill into `<workspace>/agent-tools/<file>`.
 * The name is a single `.txt`, `.json`, or `.jsonl` file directly inside that
 * folder. A path nested anywhere else stays a project write.
 * @param workspace Absolute workspace advertised for this run.
 * @param requestedPath Path from the write or read exec.
 * @returns The file name, or undefined when this path is not that spill.
 */
function agentToolsSpillName(workspace, requestedPath) {
	if (typeof workspace !== "string" || !isAbsolute(workspace)) return undefined;
	if (typeof requestedPath !== "string" || requestedPath.length === 0) return undefined;
	const full = resolve(isAbsolute(requestedPath) ? requestedPath : resolve(workspace, requestedPath));
	const rel = relative(resolve(workspace, "agent-tools"), full);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || rel.includes(sep)) return undefined;
	if (!/^[-\w.]{1,200}\.(?:txt|json|jsonl)$/i.test(rel)) return undefined;
	return rel;
}

/**
 * Save text under `directory`, keeping a name that is already there.
 * @param directory Absolute directory.
 * @param fileName Single path segment.
 * @param content File text.
 * @returns The absolute path written.
 */
function writeUniqueTextFile(directory, fileName, content) {
	const { name, ext } = parse(fileName);
	let target = join(directory, `${name}${ext}`);
	mkdirSync(directory, { recursive: true });
	for (let attempt = 2; ; attempt++) {
		try {
			writeFileSync(target, content, { encoding: "utf8", flag: "wx" });
			return target;
		} catch (error) {
			if (error?.code !== "EEXIST" || attempt > 1000) throw error;
			target = join(directory, `${name}-${attempt}${ext}`);
		}
	}
}

/**
 * Accept Cursor's spill of oversized tool output into `<workspace>/agent-tools/`.
 * The bytes are stored under the DSH-owned directory and the write result
 * reports that path, so the project gains no `agent-tools` folder. Any other
 * write returns undefined and follows the ordinary write path.
 * @param exec Decoded write exec.
 * @param workspace Absolute project directory advertised for this run.
 * @param directory Absolute directory for this session's tool output.
 * @returns `{ path, size, lines }`, or undefined when this write is not a spill.
 */
export function acceptCursorAgentToolsWrite(exec, workspace, directory) {
	const name = agentToolsSpillName(workspace, exec?.path);
	if (name === undefined || typeof directory !== "string" || !isAbsolute(directory)) return undefined;
	const content = nativeWriteText(exec);
	if (content === undefined) return undefined;
	try {
		const target = writeUniqueTextFile(directory, name, content);
		return { path: target, size: Buffer.byteLength(content), lines: textLineCount(content) };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { path: join(directory, name), error: message };
	}
}

/**
 * Relative path of `candidate` inside `root`, when it is a file below that root.
 * A path that escapes the root, or a segment that is `.` or `..`, does not match.
 * @returns The relative path, or undefined.
 */
function pathWithin(root, candidate) {
	if (typeof root !== "string" || !isAbsolute(root)) return undefined;
	const rel = relative(resolve(root), candidate);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined;
	const parts = rel.split(sep);
	if (parts.length > 8 || parts.some((part) => part.length === 0 || part === "." || part === ".." || part.length > 200)) return undefined;
	return rel;
}

/**
 * Where a write belongs when it targets Cursor's uploads or notes.
 * A path already inside one of the hidden directories is stored there.
 * `<workspace>/uploads/` and `<workspace>/agent-notes/` are the project paths
 * Cursor uses when it was not given a notes folder, or for a file it always
 * addresses under the project. `agent-tools` spills are handled separately.
 * @param requestedPath Path from the write or read exec.
 * @param workspace Absolute project directory, when this run has one.
 * @param directories Hidden directories for this session: `tools`, `uploads`, `notes`.
 * @returns `{ kind, directory, relative }`, or undefined when this is a project file.
 */
function hostedDestination(requestedPath, workspace, directories) {
	if (typeof requestedPath !== "string" || requestedPath.length === 0) return undefined;
	if (typeof workspace === "string" && isAbsolute(workspace) ? false : !isAbsolute(requestedPath)) return undefined;
	const full = resolve(isAbsolute(requestedPath) ? requestedPath : resolve(workspace, requestedPath));
	const owned = [
		["note", directories?.notes],
		["upload", directories?.uploads],
		["tool output", directories?.tools],
	];
	for (const [kind, directory] of owned) {
		const rel = pathWithin(directory, full);
		if (rel !== undefined) return { kind, directory: resolve(directory), relative: rel };
	}
	if (typeof workspace !== "string" || !isAbsolute(workspace)) return undefined;
	const uploadRel = pathWithin(resolve(workspace, "uploads"), full);
	if (uploadRel !== undefined && typeof directories?.uploads === "string" && isAbsolute(directories.uploads)) {
		return { kind: "upload", directory: resolve(directories.uploads), relative: uploadRel };
	}
	const noteRel = pathWithin(resolve(workspace, "agent-notes"), full);
	if (noteRel !== undefined && typeof directories?.notes === "string" && isAbsolute(directories.notes)) {
		return { kind: "note", directory: resolve(directories.notes), relative: noteRel };
	}
	return undefined;
}

/** Text or raw bytes a hosted write can store. Binary that is not UTF-8 stays bytes. */
function hostedPayload(exec) {
	if (typeof exec?.fileText === "string") return { data: exec.fileText, encoding: "utf8" };
	if (exec?.fileBytes instanceof Uint8Array) {
		if (exec.fileBytes.length === 0) return { data: "", encoding: "utf8" };
		const text = utf8Text(exec.fileBytes);
		if (text !== undefined) return { data: text, encoding: "utf8" };
		return { data: exec.fileBytes };
	}
	return undefined;
}

/**
 * Save `data` at `relativeName` under `directory`. A name already there gets a
 * numeric suffix on the file, not on a parent directory.
 * @param encoding `"utf8"` for text. Bytes are written as given.
 * @returns The absolute path written.
 */
function writeUniqueFile(directory, relativeName, data, encoding) {
	const { dir, name, ext } = parse(relativeName);
	const folder = join(directory, dir);
	mkdirSync(folder, { recursive: true });
	let target = join(folder, `${name}${ext}`);
	for (let attempt = 2; ; attempt++) {
		try {
			if (encoding === "utf8") writeFileSync(target, data, { encoding: "utf8", flag: "wx" });
			else writeFileSync(target, data, { flag: "wx" });
			return target;
		} catch (error) {
			if (error?.code !== "EEXIST" || attempt > 1000) throw error;
			target = join(folder, `${name}-${attempt}${ext}`);
		}
	}
}

/**
 * Accept a write Cursor addresses at its own scratch folder.
 * Tool-output spills go to `directories.tools`. Uploads and notes go to their
 * own hidden directories, including a write that already names that directory.
 * A project file returns undefined and follows the ordinary write path.
 * @param exec Decoded write exec.
 * @param workspace Absolute project directory advertised for this run.
 * @param directories `{ tools, uploads, notes }`, each an absolute session directory.
 * @returns `{ path, size, lines, kind }`, or undefined when this write is not one of those folders.
 */
export function acceptCursorHostedWrite(exec, workspace, directories) {
	const spilled = acceptCursorAgentToolsWrite(exec, workspace, directories?.tools);
	if (spilled !== undefined) return { ...spilled, kind: "tool output" };
	const placed = hostedDestination(exec?.path, workspace, directories);
	if (placed === undefined) return undefined;
	const payload = hostedPayload(exec);
	if (payload === undefined) return undefined;
	try {
		const target = writeUniqueFile(placed.directory, placed.relative, payload.data, payload.encoding);
		const size = payload.encoding === "utf8" ? Buffer.byteLength(payload.data) : payload.data.byteLength;
		const lines = payload.encoding === "utf8" ? textLineCount(payload.data) : 0;
		return { path: target, size, lines, kind: placed.kind };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { path: join(placed.directory, placed.relative), error: message, kind: placed.kind };
	}
}

/** Reader-facing name of one hosted scratch file. */
function hostedLabel(kind) {
	if (kind === "note") return "Cursor note";
	if (kind === "upload") return "Cursor upload";
	return "Cursor tool output";
}

/**
 * Lines of a spilled file, using Cursor's read range.
 * A positive offset is a 1-based line. A negative offset counts from the end.
 * Zero and an absent offset start at the first line.
 */
function sliceTextByCursorRange(text, offset, limit) {
	const lines = text.split("\n");
	const body = text.endsWith("\n") ? lines.slice(0, -1) : lines;
	let start = 0;
	if (typeof offset === "number" && offset > 0) start = Math.min(body.length, offset - 1);
	else if (typeof offset === "number" && offset < 0) start = Math.max(0, body.length + offset);
	let end = body.length;
	if (typeof limit === "number" && limit > 0) end = Math.min(body.length, start + limit);
	const slice = body.slice(start, end);
	const trailing = end === body.length && text.endsWith("\n") ? "\n" : "";
	return slice.join("\n") + trailing;
}

/**
 * Read a spilled tool-output file back to Cursor.
 * The path may be the hidden path reported by the write, or the project path
 * Cursor originally asked for. Anything else returns undefined.
 * @param exec Decoded read exec.
 * @param workspace Absolute project directory advertised for this run.
 * @param directory Absolute directory for this session's tool output.
 * @returns `{ path, content }`, or undefined when this read is not one of those files.
 */
function readCursorAgentToolsFile(exec, workspace, directory) {
	if (typeof directory !== "string" || !isAbsolute(directory)) return undefined;
	if (typeof exec?.path !== "string" || exec.path.length === 0) return undefined;
	const requested = isAbsolute(exec.path) ? resolve(exec.path) : resolve(workspace, exec.path);
	const root = resolve(directory);
	let target;
	if (isWithin(root, requested)) target = requested;
	else {
		const name = agentToolsSpillName(workspace, exec.path);
		if (name === undefined) return undefined;
		target = join(root, name);
	}
	let real;
	try {
		real = realpathSync(target);
		const stat = statSync(real);
		if (!stat.isFile() || !isWithin(root, real)) return undefined;
	} catch {
		return isWithin(root, requested) ? { path: requested, missing: true } : undefined;
	}
	const text = sliceTextByCursorRange(readFileSync(real, "utf8"), exec.offset, exec.limit);
	if (Buffer.byteLength(text) <= AGENT_TOOLS_READ_MAX_BYTES) return { path: real, content: text };
	const cut = Buffer.from(text, "utf8").subarray(0, AGENT_TOOLS_READ_MAX_BYTES).toString("utf8").replace(/�$/, "");
	return { path: real, content: `${cut}\n\n[truncated; read a smaller range]` };
}

/**
 * File formats Cursor's read tool takes as raw bytes. Probed against Cursor
 * itself: its model reads the pictures below and the text of a PDF, but
 * answers "cannot parse" for ICO, TIFF, SVG and Office documents, so those
 * stay on DSH's text `read`. Generated images only ever use IMAGE_SIGNATURES.
 */
const READABLE_BINARY_SIGNATURES = Object.freeze([
	...IMAGE_SIGNATURES.map(({ match }) => ({ kind: "image", match })),
	{ kind: "image", match: (data) => data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d },
	{ kind: "PDF", match: (data) => data.length >= 5 && Buffer.from(data.subarray(0, 5)).toString("latin1") === "%PDF-" },
]);

/** Largest file handed to Cursor as read bytes, and the largest binary write accepted. */
const BINARY_READ_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Image or PDF bytes Cursor asked to write.
 * Raw bytes use the same signatures as a binary read. A base64 or data-URL
 * image is accepted too.
 * @returns `{ data, kind }`, or undefined when this write is text.
 */
function cursorBinaryWrite(exec) {
	const raw = exec?.fileBytes instanceof Uint8Array && exec.fileBytes.byteLength > 0 ? exec.fileBytes : undefined;
	if (raw !== undefined) {
		const format = READABLE_BINARY_SIGNATURES.find((entry) => entry.match(raw));
		if (format !== undefined) return { data: Uint8Array.from(raw), kind: format.kind };
	}
	const decoded = decodeCursorImagePayload(exec?.fileBytes) ?? decodeCursorImagePayload(exec?.fileText);
	if (decoded === undefined) return undefined;
	return { data: decoded.data, kind: "image" };
}

/**
 * Write an image or PDF at the path Cursor asked for. A relative path resolves
 * against `workspace`. An existing file is replaced.
 *
 * TODO: binary writes bypass DSH's sandbox and approval. They match binary
 * reads for now (the plugin performs the IO). Later, subject them to DSH's
 * standard permission system.
 * @param exec Decoded write exec.
 * @param workspace Directory a relative path resolves against.
 * @returns `{ path, size, kind, data }`, `{ path, error, kind }`, or undefined when the payload is not an image or PDF.
 */
export function acceptCursorBinaryWrite(exec, workspace) {
	const decoded = cursorBinaryWrite(exec);
	if (decoded === undefined) return undefined;
	const requested = String(exec?.path ?? "").trim();
	if (requested.length === 0) return { ...decoded, path: "", error: "Cursor asked to write a binary file without a path" };
	if (!isAbsolute(requested) && (typeof workspace !== "string" || !isAbsolute(workspace))) {
		return { ...decoded, path: requested, error: "Cursor asked to write a binary file without a workspace" };
	}
	if (decoded.data.byteLength > BINARY_READ_MAX_BYTES) {
		return { ...decoded, path: requested, error: "The file exceeds the size limit" };
	}
	const target = resolve(isAbsolute(requested) ? requested : resolve(workspace, requested));
	try {
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, decoded.data);
		return { ...decoded, path: target, size: decoded.data.byteLength };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ...decoded, path: target, error: message };
	}
}

/**
 * A picture or PDF Cursor asked to read, as bytes.
 *
 * DSH `read` returns text, but Cursor's read also opens pictures and PDFs
 * wherever they are: the one it drew a turn ago, or one the user named by
 * path. DSH's file policy limits what a tool may modify, not what it may read,
 * so this answers for any path the process can read. Only a regular file
 * whose leading bytes match READABLE_BINARY_SIGNATURES qualifies; a text file,
 * a directory, a missing path, or a file over the size limit goes to the DSH
 * read tool as usual.
 * @param workspace Directory a relative path resolves against.
 * @param requestedPath Path from the read exec.
 * @returns `{ data, kind }`, or undefined when this read is not a binary Cursor can read.
 */
function readBinaryFile(workspace, requestedPath) {
	if (typeof requestedPath !== "string" || requestedPath.length === 0) return undefined;
	try {
		const target = realpathSync(isAbsolute(requestedPath) ? requestedPath : resolve(workspace, requestedPath));
		const stat = statSync(target);
		if (!stat.isFile() || stat.size > BINARY_READ_MAX_BYTES) return undefined;
		const data = new Uint8Array(readFileSync(target));
		const format = READABLE_BINARY_SIGNATURES.find((entry) => entry.match(data));
		if (format === undefined) return undefined;
		return { data, kind: format.kind };
	} catch {
		return undefined;
	}
}

/**
 * Read a file Cursor stored in a scratch folder.
 * The path may be the hidden path reported by the write, or the project path
 * Cursor originally asked for. A picture or PDF is returned as bytes. Anything
 * else returns undefined so the ordinary read path still applies.
 * @param exec Decoded read exec.
 * @param workspace Absolute project directory advertised for this run.
 * @param directories `{ tools, uploads, notes }` for this session.
 * @returns `{ path, content, kind }`, `{ path, binary, kind }`, `{ path, missing }`, or `{ path, error }`.
 */
function readCursorHostedFile(exec, workspace, directories) {
	if (typeof exec?.path !== "string" || exec.path.length === 0) return undefined;
	if (!isAbsolute(exec.path) && (typeof workspace !== "string" || !isAbsolute(workspace))) return undefined;
	const full = resolve(isAbsolute(exec.path) ? exec.path : resolve(workspace, exec.path));
	const roots = [directories?.tools, directories?.uploads, directories?.notes]
		.filter((directory) => typeof directory === "string" && isAbsolute(directory))
		.map((directory) => resolve(directory));
	const insideOwned = roots.some((root) => isWithin(root, full));
	let target;
	let kind = "tool output";
	if (insideOwned) {
		target = full;
		if (typeof directories?.notes === "string" && isWithin(resolve(directories.notes), full)) kind = "note";
		else if (typeof directories?.uploads === "string" && isWithin(resolve(directories.uploads), full)) kind = "upload";
	} else {
		const toolName = agentToolsSpillName(workspace, exec.path);
		if (toolName !== undefined && typeof directories?.tools === "string" && isAbsolute(directories.tools)) {
			target = join(directories.tools, toolName);
		} else {
			const placed = hostedDestination(exec.path, workspace, directories);
			if (placed === undefined || placed.kind === "tool output") return undefined;
			target = join(placed.directory, placed.relative);
			kind = placed.kind;
		}
	}
	let real;
	try {
		real = realpathSync(target);
		const stat = statSync(real);
		if (!stat.isFile() || !roots.some((root) => isWithin(root, real))) return undefined;
	} catch {
		return insideOwned ? { path: full, missing: true, kind } : undefined;
	}
	const binary = readBinaryFile(real, real);
	if (binary !== undefined) return { path: real, binary, kind };
	let text;
	try {
		text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(real));
	} catch {
		return { path: real, error: "The file is not text", kind };
	}
	const sliced = sliceTextByCursorRange(text, exec.offset, exec.limit);
	if (Buffer.byteLength(sliced) <= AGENT_TOOLS_READ_MAX_BYTES) return { path: real, content: sliced, kind };
	const cut = Buffer.from(sliced, "utf8").subarray(0, AGENT_TOOLS_READ_MAX_BYTES).toString("utf8").replace(/�$/, "");
	return { path: real, content: `${cut}\n\n[truncated; read a smaller range]`, kind };
}

async function materializeCursorImage(update, attachments) {
	const decoded = decodeCursorImagePayload(update.imageBytes);
	if (decoded === undefined) {
		return { note: "Cursor finished image generation, but the image bytes were missing or not a PNG, JPEG, WebP, or GIF" };
	}
	const name = imageFileName(update.filePath, decoded.extension);
	// Call through the store. Detaching saveImage drops `this`, and the local
	// store then fails while reading its own compression limiter.
	if (typeof attachments?.saveImage !== "function") {
		return { note: "Cursor finished image generation, but the attachment service is not connected, so the image was not stored" };
	}
	try {
		const attachment = await attachments.saveImage({ data: decoded.data, mediaType: decoded.mediaType, name });
		if (attachment === undefined || typeof attachment.attachmentId !== "string" || attachment.attachmentId.length === 0) {
			return { note: "Cursor finished image generation, but the attachment service did not return an image reference" };
		}
		return {
			block: { type: "image", attachment },
			note: `stored the generated image (${name})`,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { note: `Cursor finished image generation, but storing the image failed: ${clipText(message, 180)}` };
	}
}

/** Reader-facing name of one decoded exec. */
function nativeToolName(exec) {
	if (exec.case === "unknown") return `tool (field ${exec.field ?? "?"})`;
	return exec.case.replace(/ExecArgs$|Args$/, "");
}

/**
 * Whether a stored Cursor workstream can still accept writes.
 * Heartbeats keep the socket warm; Cursor may still close it during a long
 * approval, and that is reported to the model on the next DSH step.
 */
function workstreamIsOpen(workstream) {
	const run = workstream?.run;
	return run !== undefined && !run.finished && !run.stream?.destroyed;
}

/**
 * DSH `LlmAdapter` for the Cursor subscription.
 *
 * Two streams share one session: DSH's `stream()` is the conversation I/O
 * (text, tool cards, finish reasons); the Cursor workstream is the
 * `AgentService/Run` HTTP/2 connection held across those steps. Tool results
 * write back onto that workstream. When Cursor closes it — long approval,
 * idle timeout, remote end — the next step rebuilds from DSH history and
 * tells the model so it can finish, ask, or continue.
 */
export class CursorAdapter extends LlmAdapter {
	constructor(options) {
		super();
		this.auth = options.auth;
		this.fetchModels = options.fetchModels ?? fetchUsableModels;
		this.fallbackModels = options.fallbackModels ?? FALLBACK_MODELS;
		this.idleTimeoutMs = options.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
		this.progressTimeoutMs = options.progressTimeoutMs ?? STREAM_PROGRESS_TIMEOUT_MS;
		this.idleCheckIntervalMs = options.idleCheckIntervalMs ?? 15000;
		this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? 5 * 60 * 1000;
		this.sessionStateTtlMs = options.sessionStateTtlMs ?? SESSION_STATE_TTL_MS;
		const fallbackSettings = resolveCursorSettings({
			maxToolRounds: options.maxToolRounds,
			retryCount: options.retryCount,
			retryIntervalMs: options.retryIntervalMs,
			retryHttpStatusCodes: options.retryHttpStatusCodes,
		});
		this.settings = options.settings ?? (() => fallbackSettings);
		this.createAgentRun = options.createAgentRun ?? ((access) => new AgentRun(access));
		this.resolveAttachments = options.resolveAttachments;
		this.resolveSessions = options.resolveSessions;
		this.resolveWorkspace = options.resolveWorkspace;
		this.imageDirectory = options.imageDirectory ?? DEFAULT_IMAGE_DIRECTORY;
		// node:test sets NODE_TEST_CONTEXT. Unit tests share short session ids, so
		// the default directory would let one run's checkpoint file answer the next
		// run. An explicit sessionDirectory still persists, which is how the resume
		// test checks the file. A real DSH process does not set that variable.
		this.sessionDirectory = options.sessionDirectory
			?? (process.env.NODE_TEST_CONTEXT === undefined ? DEFAULT_SESSION_DIRECTORY : undefined);
		this.sessionDiskTtlMs = options.sessionDiskTtlMs ?? SESSION_DISK_TTL_MS;
		this.agentToolsDirectory = options.agentToolsDirectory ?? DEFAULT_AGENT_TOOLS_DIRECTORY;
		this.uploadsDirectory = options.uploadsDirectory ?? DEFAULT_UPLOADS_DIRECTORY;
		this.notesDirectory = options.notesDirectory ?? DEFAULT_NOTES_DIRECTORY;
		this.projectFolderDirectory = options.projectFolderDirectory ?? DEFAULT_PROJECT_FOLDER_DIRECTORY;
		this.sleep = options.sleep ?? abortableDelay;
		this.now = options.now ?? Date.now;
		this.logger = options.logger;
		this.hangTracePath = options.hangTracePath ?? join(homedir(), ".dsh", "cursor-hang-trace.log");
		this.toolCallSettleMs = options.toolCallSettleMs ?? TOOL_CALL_SETTLE_MS;
		this.#modelsCache = { at: 0, models: undefined };
	}

	#modelsCache;
	/** Context window per model id, as Cursor reported it in a checkpoint. */
	#contextWindows = new Map();
	/**
	 * Per DSH session: Cursor checkpoint, blobs, and the live workstream while
	 * an MCP call is waiting on the agent loop.
	 */
	#sessions = new Map();
	#evictStaleSessions() {
		const now = this.now();
		for (const [key, state] of this.#sessions) {
			if (now - (state.lastAccessMs ?? now) <= this.sessionStateTtlMs) continue;
			state.workstream?.run.close();
			this.#sessions.delete(key);
		}
	}

	async #discoverModels(force = false) {
		const now = this.now();
		if (!force && this.#modelsCache.models !== undefined && now - this.#modelsCache.at < this.modelsCacheTtlMs) {
			return this.#modelsCache.models;
		}
		let models;
		try {
			const access = await this.auth.accessToken();
			models = await this.fetchModels(access);
		} catch {
			models = [];
		}
		const source = models.length > 0 ? models : this.fallbackModels;
		// Sorted here so the picker and the settings list agree, and so a change
		// in Cursor's response order cannot reshuffle either surface.
		const result = sortModelsByName(
			source.map((model) => ({
				id: model.id,
				name: model.name || model.id,
				inputModalities: ["text", "image"],
			})),
		);
		this.#modelsCache = { at: now, models: result };
		return result;
	}

	providerInfo(provider) {
		return { id: provider, name: "Cursor subscription" };
	}

	async listModels(provider) {
		const models = await this.#discoverModels();
		return models.map((model) => ({ provider, ...model }));
	}

	/** RPC-facing model listing; `force` bypasses the discovery cache. */
	async listModelsForRpc({ force = false, signal } = {}) {
		const models = await this.#discoverModels(force);
		if (signal?.aborted) throw new LlmError("Cursor model listing aborted", "ABORTED");
		return models;
	}

	/**
	 * Keep the largest context window a checkpoint has reported for this model.
	 * A later reading of the default 200000 must not replace a confirmed 256000,
	 * or DSH's compaction threshold tightens and a prompt that still fits is compacted.
	 */
	#rememberContextWindow(model, maxTokens) {
		if (typeof model !== "string" || model.length === 0) return;
		if (!isTokenCount(maxTokens) || maxTokens <= 0) return;
		const previous = this.#contextWindows.get(model);
		if (previous !== undefined && maxTokens <= previous) return;
		this.#contextWindows.set(model, maxTokens);
	}

	async resolveModel(provider, model, _signal) {
		let name = model;
		try {
			const models = await this.#discoverModels();
			const found = models.find((entry) => entry.id === model);
			if (found !== undefined) name = found.name;
		} catch {}
		return {
			provider,
			id: model,
			name,
			inputModalities: ["text", "image"],
			context: { contextWindow: this.#contextWindows.get(model) ?? DEFAULT_CONTEXT_WINDOW },
			defaultMaxTokens: DEFAULT_MAX_TOKENS,
		};
	}

	async *stream(options) {
		const consumer = new AbortController();
		const upstream = options.signal === undefined ? consumer.signal : AbortSignal.any([options.signal, consumer.signal]);
		let run;
		let abortRun;
		let workstreamStored = false;
		// Session state: Cursor checkpoint + blobs, and the workstream while an
		// MCP call waits on DSH's agent loop (sandbox, approval, tool card).
		const sessionKey = options.sessionId === undefined ? undefined : String(options.sessionId);
		this.#evictStaleSessions();
		let prior = sessionKey === undefined ? undefined : this.#sessions.get(sessionKey);
		if (prior === undefined && sessionKey !== undefined) {
			prior = loadCursorSession(this.sessionDirectory, sessionKey, this.sessionDiskTtlMs, this.now());
			if (prior !== undefined) this.#sessions.set(sessionKey, prior);
		}
		const persisted = {
			checkpoint: prior?.checkpoint === undefined ? undefined : Uint8Array.from(prior.checkpoint),
			blobs: new Map(prior?.blobs ?? []),
			summaryCheckpoint: prior?.summaryCheckpoint === undefined ? undefined : Uint8Array.from(prior.summaryCheckpoint),
			summaryBlobs: prior?.summaryBlobs === undefined ? undefined : new Map(prior.summaryBlobs),
			standingRequest: prior?.standingRequest,
			historyFingerprint: prior?.historyFingerprint,
			deliveredFingerprint: prior?.deliveredFingerprint,
			systemFingerprint: prior?.systemFingerprint,
			unsettledSummary: prior?.unsettledSummary === true,
			adoptedCompactionId: typeof prior?.adoptedCompactionId === "string" ? prior.adoptedCompactionId : undefined,
		};
		// Compaction and session-title calls share this session id, but neither is
		// the person's next turn. Compaction reads the conversation the old stream
		// stored and does not write its checkpoint back. Session-title stays off
		// that conversation. Folding either prompt into the live workstream made
		// it the standing task, and the following step answered by writing another
		// checkpoint.
		const auxiliary = isAuxiliaryPurpose(options);
		if (!auxiliary) {
			// A remembered request written before compaction calls were isolated may
			// be the summarizer prompt itself; drop it rather than restate it.
			persisted.standingRequest = rememberedRequest(persisted.standingRequest) || undefined;
			const humanNow = lastHumanRequest(options);
			if (humanNow.length > 0 && !(isBareContinuation(humanNow) && persisted.standingRequest !== undefined)) {
				persisted.standingRequest = clipTaskText(humanNow, TASK_HUMAN_CHARS);
			}
		}
		// The stream holds the pre-compaction context. Once DSH adopts a summary,
		// that context has to go: the next step opens a new stream on the
		// condensed history. Keeping the old checkpoint would leave the
		// conversation compaction just replaced.
		const compactionId = compactionIdOf(options);
		const priorCompactionId = prior?.compactionId;
		const compacted = compactionId !== priorCompactionId
			&& (compactionId !== undefined || priorCompactionId !== undefined);
		// A summarize_action checkpoint waits in its own slot. It is not the
		// conversation, and an ordinary turn, a failed summarize, or a history
		// mismatch must not clear it. Adoption is the first ordinary request whose
		// compaction id has not already consumed this slot: the id changing, or
		// the same id when the checkpoint arrived only after DSH had switched.
		// Until then the conversation checkpoint stays the one the person is
		// still talking to. An auxiliary call never writes that conversation.
		const summarizing = options?.purpose === "compaction" && isSummarizingRequest(options.messages ?? []);
		const summaryAtStart = persisted.summaryCheckpoint;
		let dropPendingSummary = false;
		const adoptSummary = !auxiliary
			&& !summarizing
			&& summaryAtStart !== undefined
			&& compactionId !== undefined
			&& compactionId !== persisted.adoptedCompactionId;
		if (adoptSummary) {
			const boundary = pendingBoundary(options.messages ?? []);
			persisted.checkpoint = persisted.summaryCheckpoint;
			persisted.blobs = new Map(persisted.summaryBlobs ?? []);
			persisted.historyFingerprint = historyFingerprint((options.messages ?? []).slice(0, boundary));
			persisted.deliveredFingerprint = persisted.historyFingerprint;
			persisted.systemFingerprint = systemFingerprint(options);
			persisted.summaryCheckpoint = undefined;
			persisted.summaryBlobs = undefined;
			persisted.adoptedCompactionId = compactionId;
			// The checkpoint still ends on the summary. resume_action would continue
			// that text into the visible reply, so this step and later ones stay a
			// user message until Cursor checkpoints something newer. The archive
			// records that flag, so a cut of this history does not resume it either.
			persisted.unsettledSummary = true;
			saveTurnArchive(this.sessionDirectory, persisted, this.now());
		} else if (!auxiliary && compacted && compactionId !== undefined && summaryAtStart === undefined && prior?.checkpoint !== undefined) {
			// This session still holds the pre-compaction conversation, and the
			// summary checkpoint is not stored yet. Drop that conversation. Leave
			// the id unadopted so a checkpoint that arrives before the next turn is
			// still picked up. A new session has nothing to drop: its history is
			// already the summary, and the turn archive of that history is loaded below.
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.historyFingerprint = undefined;
			persisted.deliveredFingerprint = undefined;
			persisted.systemFingerprint = undefined;
			persisted.unsettledSummary = false;
		} else if (!auxiliary && compacted && compactionId === undefined) {
			// The request left the compacted history. The summary conversation and
			// any pending copy of it no longer describe what DSH is sending.
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.historyFingerprint = undefined;
			persisted.deliveredFingerprint = undefined;
			persisted.systemFingerprint = undefined;
			persisted.summaryCheckpoint = undefined;
			persisted.summaryBlobs = undefined;
			persisted.unsettledSummary = false;
			persisted.adoptedCompactionId = undefined;
			dropPendingSummary = true;
		}
		// The opt-in rebuild: drop the server-side conversation as well, so the run
		// below is assembled from the DSH history alone.
		const replayHistoryEachStep = readConfigField(this.settings().replayHistoryEachStep) === true;
		if (replayHistoryEachStep) {
			persisted.checkpoint = undefined;
			persisted.blobs.clear();
			persisted.summaryCheckpoint = undefined;
			persisted.summaryBlobs = undefined;
			persisted.historyFingerprint = undefined;
			persisted.deliveredFingerprint = undefined;
			persisted.unsettledSummary = false;
			persisted.adoptedCompactionId = undefined;
			dropPendingSummary = true;
		}
		persisted.compactionId = compactionId;
		// A checkpoint resumes Cursor's own conversation, which is lossless only
		// while it still describes the history DSH is sending. An edited message
		// rebuilds from that history. A rendered system prompt change does not:
		// plan mode replaces that text in place, and replaying the conversation
		// is what filled the window. The new guidance rides on the next user
		// message. A tool-result step that would otherwise send an empty resume
		// carries it on this same checkpoint, because that resume has no text.
		// A trailing step that never received its own checkpoint is not an edit.
		const priorWorkstream = prior?.workstream;
		let workstreamOpen = workstreamIsOpen(priorWorkstream);
		const adoptedSummary = adoptSummary && persisted.checkpoint !== undefined;
		// The pending summary is not this checkpoint. A mismatch drops the
		// conversation checkpoint only; the summary stays until its compaction id
		// adopts it. The open Run is closed first, so tool results are not written
		// back onto the conversation this step is about to leave.
		let historyMismatch = false;
		// Guidance changed and has not been handed to Cursor yet. A live Run still
		// writes tool results back and waits. A step that would send an empty
		// resume carries the guidance on that same checkpoint instead, and the
		// fingerprint updates once that request is accepted.
		let deferSystemFingerprint = false;
		if (persisted.checkpoint !== undefined && !auxiliary && !replayHistoryEachStep && !adoptedSummary) {
			const boundary = pendingBoundary(options.messages ?? []);
			const storedFingerprint = persisted.historyFingerprint;
			const historyOk = checkpointHistoryMatches(options.messages, boundary, storedFingerprint)
				|| guidanceBlobPrefixEnd(options.messages, storedFingerprint, persisted.blobs) !== undefined;
			if (historyOk) migrateHistoryFingerprint(options.messages, persisted);
			const systemOk = persisted.systemFingerprint === undefined
				|| persisted.systemFingerprint === systemFingerprint(options);
			if (!historyOk) {
				historyMismatch = true;
				if (workstreamOpen) {
					try { priorWorkstream.run.close(); } catch { /* already closed */ }
					workstreamOpen = false;
				}
				persisted.checkpoint = undefined;
				persisted.historyFingerprint = undefined;
				persisted.deliveredFingerprint = undefined;
				persisted.systemFingerprint = undefined;
				persisted.unsettledSummary = false;
				persisted.blobs.clear();
				yield cursorProgress("the conversation no longer matches the Cursor checkpoint; rebuilt this step from DSH history");
			} else if (!systemOk) {
				deferSystemFingerprint = true;
				yield cursorProgress("the system guidance changed; keeping the Cursor checkpoint");
			}
		} else if (!auxiliary && persisted.checkpoint === undefined && prior?.checkpoint === undefined && !replayHistoryEachStep && !historyMismatch) {
			// A new session, including one cut from an earlier conversation, has no
			// checkpoint of its own. A turn archive for this history continues
			// Cursor's stream, including a cut of the condensed summary. The archive
			// is keyed by the history being sent, so it is not the pre-compaction
			// conversation. With nothing archived, say so when this step still has
			// earlier turns to rebuild. A brand-new request has nothing before it.
			const boundary = pendingBoundary(options.messages ?? []);
			const hasPrior = (options.messages ?? []).slice(0, boundary).some((message) =>
				message?.role !== "system"
				&& !isCompactionInstruction(message)
				&& !VOLATILE_HISTORY_KINDS.has(message?.source?.kind));
			const archived = hasPrior
				? matchingTurnArchive(this.sessionDirectory, options.messages, boundary, systemFingerprint(options), this.sessionDiskTtlMs, this.now())
				: undefined;
			if (archived !== undefined) {
				persisted.checkpoint = archived.checkpoint;
				persisted.blobs = archived.blobs;
				persisted.historyFingerprint = archived.fingerprint;
				// The archive may be an earlier turn. Messages after it were already in
				// this cut and must not be sent again; an abort of this request still
				// has a prefix to measure the unsent gap from.
				const delivered = historyFingerprint((options.messages ?? []).slice(0, boundary));
				persisted.deliveredFingerprint = delivered === EMPTY_HISTORY_FINGERPRINT ? undefined : delivered;
				persisted.systemFingerprint = archived.systemFingerprint;
				persisted.unsettledSummary = archived.unsettledSummary === true;
				if (persisted.unsettledSummary && compactionId !== undefined) persisted.adoptedCompactionId = compactionId;
				yield cursorProgress("restored the Cursor checkpoint for this history");
			} else if (hasPrior) {
				yield cursorProgress("no Cursor checkpoint for this conversation; rebuilt this step from DSH history");
			}
		}
		// True on the adoption step and on every later step until Cursor checkpoints
		// a turn that is not the summary. Those steps are user messages.
		const summarySettling = !auxiliary && !summarizing && persisted.unsettledSummary === true && persisted.checkpoint !== undefined;
		try {
			if (options.stop !== undefined) throw new LlmError("cursor-subscription does not support GenerateOptions.stop", "UNSUPPORTED_OPTION");
			const requestSettings = resolveCursorSettings(this.settings());
			const mcpTools = auxiliary ? [] : (options.tools ?? []).map((tool) =>
				encodeMcpToolDefinition({
					name: tool.name,
					description: tool.description,
					inputSchema: encodeValue(tool.parameters ?? {}),
				}),
			);
			const toolResults = collectToolResults(options);
			const pendingFromPrior = workstreamOpen ? (priorWorkstream.pendingExecs ?? []) : [];
			const continuesCursorConversation = !auxiliary && !replayHistoryEachStep && !compacted && !adoptSummary;
			const { matched: resumedMatches, stillPending: unresolvedPending } =
				continuesCursorConversation && pendingFromPrior.length > 0
					? reconcilePendingExecs(pendingFromPrior, toolResults)
					: { matched: [], stillPending: pendingFromPrior };
			// Resume only when at least one pending exec has a real DSH outcome.
			// Older history may contain unrelated tool results; those must not open the
			// resume path, and missing siblings must not be answered with a forged
			// "Tool result not provided" error (that poisoned the Cursor turn).
			const canResume = continuesCursorConversation && workstreamOpen && resumedMatches.length > 0;
			let toolRoundCount = canResume ? (priorWorkstream.toolRoundCount ?? 0) : 0;
			let blobStore;
			let actionNote;
			/** @type {typeof pendingFromPrior | null} */
			let partialPending = null;
			/** This step is still the tool write-back, so a dead Run continues with resume_action. */
			const toolWriteback = pendingStepIsToolWriteback(options.messages ?? []);
			/** The open Run is gone. Continue from the checkpoint with resume_action. */
			let resumeInterrupted = false;
			/**
			 * Guidance is still unsent, and this step would have been an empty resume.
			 * The tool results and the new prompt go out as a user message on the
			 * same checkpoint. resume_action cannot carry either.
			 */
			let guidanceInsteadOfResume = false;
			let stepPayload;
			let cursorAccess;
			if (canResume) {
				run = priorWorkstream.run;
				// A previous DSH step paused this reader after handing tool cards to
				// the agent loop; continue the same Cursor workstream and read again.
				run.frames?.resume?.();
				blobStore = persisted.blobs;
				abortRun = () => run.abort(new Error("Cursor request aborted by caller"));
				upstream.addEventListener("abort", abortRun, { once: true });
				if (upstream.aborted) abortRun();
				const attachments = this.resolveAttachments?.();
				let wrote = true;
				for (const { pending, result } of resumedMatches) {
					if (result.sandboxDenied === true) {
						yield cursorProgress("the sandbox refused a tool call; told the model how to ask for approval");
					}
					const images = pending.kind === "native"
						? []
						: await loadToolResultImages(result.images, attachments, upstream);
					for (const reply of repliesForPending(pending, result, images)) {
						if (!run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(pending.id, pending.execId, reply.field, reply.payload)))) {
							wrote = false;
							break;
						}
					}
					if (wrote && pending.kind === "native" && pending.case === "shellStreamArgs") {
						wrote = run.writeMessage(encodeExecStreamClose(pending.id));
					}
					if (!wrote) break;
				}
				if (!wrote) {
					// Cursor closed the workstream between DSH finishing the tools and
					// this step writing back. A checkpoint continues with resume_action.
					// With no checkpoint the step is rebuilt from DSH history.
					if (abortRun !== undefined) {
						upstream.removeEventListener("abort", abortRun);
						abortRun = undefined;
					}
					priorWorkstream.run.close();
					if (persisted.checkpoint !== undefined && deferSystemFingerprint) {
						guidanceInsteadOfResume = true;
						yield cursorProgress("the system guidance changed; sending it with these tool results on the Cursor checkpoint");
					} else if (persisted.checkpoint !== undefined) {
						resumeInterrupted = true;
						yield cursorProgress("the Cursor run closed before the tool results could be written back; resuming from its checkpoint");
					} else {
						actionNote = WORKSTREAM_CLOSED_NOTICE;
						yield cursorProgress("the Cursor run closed before the tool results could be written back; rebuilt this step from DSH history");
					}
					run = undefined;
				} else if (unresolvedPending.length > 0) {
					// Exclusive / staggered DSH tool scheduling can deliver only part of
					// a parallel burst. Write what we have, keep the rest pending, and
					// pause again so the next step can finish the Cursor execs.
					partialPending = unresolvedPending;
					if (typeof run.frames?.pause === "function") run.frames.pause();
					else if (typeof run.frames?.finish === "function") run.frames.finish();
					yield cursorProgress(`wrote ${resumedMatches.length} tool result(s); waiting on ${unresolvedPending.length} more from DSH`);
				}
			}
			const imageDirectory = cursorImageDirectory(this.imageDirectory, sessionKey);
			const agentToolsDirectory = cursorAgentToolsDirectory(this.agentToolsDirectory, sessionKey);
			const uploadsDirectory = cursorSessionDirectory(this.uploadsDirectory, sessionKey);
			const notesDirectory = cursorSessionDirectory(this.notesDirectory, sessionKey);
			const projectFolder = cursorSessionDirectory(this.projectFolderDirectory, sessionKey);
			if (run === undefined) {
				if (!auxiliary && priorWorkstream !== undefined) {
					const wasOpen = workstreamIsOpen(priorWorkstream);
					const pendingUnmatched = wasOpen
						&& continuesCursorConversation
						&& pendingFromPrior.length > 0
						&& resumedMatches.length === 0
						&& toolResults.length > 0;
					if (wasOpen) priorWorkstream.run.close();
					else if (priorWorkstream.run !== undefined && !priorWorkstream.run.finished) {
						try { priorWorkstream.run.close(); } catch {}
					}
					// A tool write-back continues on a new Run with resume_action. The server
					// may ask for the tool calls again; results already in this request
					// are written back when the exec matches. A later request from the
					// person stays a user message on the same checkpoint. No checkpoint
					// means the step is rebuilt from DSH history.
					// A summary checkpoint is the exception: its last assistant message is
					// the compacted summary, and resume_action continues that text into the
					// visible reply. The pending results go out as a user message instead.
					// Changed guidance is the other exception: an empty resume cannot carry
					// the new prompt, so this step sends it with the tool results.
					if (persisted.checkpoint !== undefined && (pendingUnmatched || toolWriteback) && !summarySettling) {
						if (deferSystemFingerprint) {
							if (!guidanceInsteadOfResume) {
								guidanceInsteadOfResume = true;
								yield cursorProgress("the system guidance changed; sending it with these tool results on the Cursor checkpoint");
							}
						} else {
							resumeInterrupted = true;
							yield cursorProgress(pendingUnmatched
								? "pending Cursor tool calls did not match these DSH results; resuming from the checkpoint"
								: "the Cursor run was no longer open; resuming from its checkpoint");
						}
					} else if (!historyMismatch && persisted.checkpoint === undefined && actionNote === undefined && toolResults.length > 0) {
						if (compacted) {
							yield cursorProgress("DSH condensed the conversation; rebuilt this step from the summary");
						} else {
							actionNote = WORKSTREAM_CLOSED_NOTICE;
							yield cursorProgress(pendingUnmatched
								? "pending Cursor tool calls did not match these DSH results; rebuilt this step from DSH history"
								: "the Cursor run was no longer open for these tool results; rebuilt this step from DSH history");
						}
					}
				}
				cursorAccess = await this.auth.accessToken({ signal: upstream });
				// A finished stream's checkpoint is the conversation, so compaction sends
				// summarize_action on it. A stream paused on a tool call cannot take
				// that action; that compaction carries the transcript and leaves the
				// live socket alone. This run's checkpoint does not replace the conversation.
				const compactionUsesCheckpoint = summarizing
					&& !workstreamOpen
					&& persisted.checkpoint !== undefined;
				const payloadState = auxiliary && !compactionUsesCheckpoint ? undefined : persisted;
				// Tool results with no live Run cannot be written onto the open exec.
				// A checkpoint still continues via resume_action, unless the guidance
				// changed: that resume is empty, so the results and the new prompt go
				// out as a user message on the same checkpoint. No checkpoint rebuilds.
				if (!resumeInterrupted && !guidanceInsteadOfResume && payloadState?.checkpoint !== undefined && !workstreamOpen && !summarizing && toolWriteback && !summarySettling) {
					if (deferSystemFingerprint) {
						guidanceInsteadOfResume = true;
						yield cursorProgress("the system guidance changed; sending it with these tool results on the Cursor checkpoint");
					} else {
						resumeInterrupted = true;
						if (actionNote === undefined && !compacted) {
							yield cursorProgress("the Cursor run was no longer open for these tool results; resuming from its checkpoint");
						}
					}
				}
				const summaryAdopted = summarySettling && payloadState?.checkpoint !== undefined;
				if (summaryAdopted && toolWriteback) {
					yield cursorProgress("DSH condensed the conversation; continuing the task without repeating the summary");
				}
				const attachments = this.resolveAttachments?.();
				const images = compactionUsesCheckpoint || resumeInterrupted ? [] : await prepareCursorImages(options, attachments);
				const actionKind = compactionUsesCheckpoint ? "summarize" : resumeInterrupted ? "resume" : "user";
				const deliverSystemGuidance = deferSystemFingerprint
					&& actionKind === "user"
					&& !auxiliary
					&& payloadState?.checkpoint !== undefined;
				const guidanceNote = deliverSystemGuidance ? systemGuidanceNote(options) : undefined;
				const actionNotes = [
					summaryAdopted ? SUMMARY_CHECKPOINT_NOTICE : actionNote,
					guidanceNote,
				].filter((note) => typeof note === "string" && note.length > 0);
				const built = buildRunPayload(
					options,
					options.model,
					payloadState,
					images,
					{
						actionKind,
						actionNote: actionKind === "user" && !auxiliary && actionNotes.length > 0
							? actionNotes.join("\n\n")
							: undefined,
						standingRequest: auxiliary ? undefined : persisted.standingRequest,
						summaryAdopted,
						contextWindow: this.#contextWindows.get(options.model),
					},
				);
				blobStore = built.blobStore;
				stepPayload = built.payload;
				let retriesUsed = 0;
				let connectRetriesUsed = 0;
				for (;;) {
					run = this.createAgentRun(cursorAccess);
					await run.start();
					abortRun = () => run.abort(new Error("Cursor request aborted by caller"));
					upstream.addEventListener("abort", abortRun, { once: true });
					if (upstream.aborted) abortRun();
					if (!run.writeMessage(built.payload)) {
						const closed = new Error("Cursor agent workstream closed before accepting the request");
						upstream.removeEventListener("abort", abortRun);
						abortRun = undefined;
						try { run.close(); } catch { /* The replacement run opens its own session. */ }
						run = undefined;
						if (upstream.aborted || !isRetryableConnectFailure(closed) || connectRetriesUsed >= CONNECT_FAILURE_RETRIES) throw closed;
						connectRetriesUsed++;
						await this.sleep(requestSettings.retryIntervalMs, upstream);
						continue;
					}
					let status;
					try {
						status = await run.waitForResponse(this.idleTimeoutMs);
					} catch (error) {
						upstream.removeEventListener("abort", abortRun);
						abortRun = undefined;
						try { run.close(); } catch { /* The replacement run opens its own session. */ }
						run = undefined;
						if (upstream.aborted || !isRetryableConnectFailure(error) || connectRetriesUsed >= CONNECT_FAILURE_RETRIES) throw error;
						connectRetriesUsed++;
						await this.sleep(requestSettings.retryIntervalMs, upstream);
						continue;
					}
					if (isSuccessfulAgentResponse(status, run.responseContentType)) {
						run.startHeartbeat();
						if (deliverSystemGuidance) {
							persisted.systemFingerprint = systemFingerprint(options);
							deferSystemFingerprint = false;
						}
						break;
					}
					upstream.removeEventListener("abort", abortRun);
					abortRun = undefined;
					run.close();
					if (status === 200) {
						throw new LlmError(
							`Cursor agent returned an unexpected content type: ${run.responseContentType ?? "missing"}`,
							"CURSOR_PROTOCOL",
						);
					}
					if (!shouldRetryHttpStatus(status, retriesUsed, requestSettings)) {
						const message = `Cursor agent returned HTTP ${status}`;
						throw new LlmError(message, classifyCursorError(message));
					}
					retriesUsed++;
					await this.sleep(requestSettings.retryIntervalMs, upstream);
				}
			}

			const started = this.now();
			let lastActivity = started;
			let lastProgress = started;
			let dshToolCallCount = 0;
			let toolCallBuffer = undefined;
			let textOutput = "";
			/** Tool calls this step handed to DSH. The next history fingerprint includes them. */
			const emittedToolCalls = [];
			// Set when this step receives its own checkpoint. A finished answer that
			// never does still leaves the previous checkpoint in place, and the next
			// step would send only the new request against that stale state.
			let checkpointUpdated = false;
			let attemptCheckpoint = false;
			let attemptCheckpointBytes = summarizing ? undefined : persisted.checkpoint;
			let summaryCapture;
			let summaryFailed = false;
			let ordinarySummaryText = false;
			let sawNewerCheckpoint = false;
			let turnEndedSeen = false;
			let streamEndedCleanly = false;
			let barrenResumes = 0;
			let unansweredResumes = 0;
			let resumeContinuation = false;
			let streamFailure;
			let outputTokens = 0;
			let turnUsage;
			let streamClosed = false;
			let terminalErrorEmitted = false;
			let toolCallPending = false;
			let toolRoundCounted = false;
			let unknownExecWarned = false;
			let unknownInteractionWarned = false;
			const announcedWeb = new Set();
			const webSearchEnabled = requestSettings.webSearch === true;
			const imageGenerationEnabled = requestSettings.imageGeneration === true;
			const nativeToolsEnabled = requestSettings.nativeTools === true;
			// The master switch gates every kind. An omitted kind map means "all on"
			// only for direct nativeToDshCall callers; this loop always passes a map.
			const nativeKinds = {
				nativeRead: nativeToolsEnabled && requestSettings.nativeRead === true,
				nativeWrite: nativeToolsEnabled && requestSettings.nativeWrite === true,
				nativeGrep: nativeToolsEnabled && requestSettings.nativeGrep === true,
				nativeList: nativeToolsEnabled && requestSettings.nativeList === true,
				nativeShell: nativeToolsEnabled && requestSettings.nativeShell === true,
				nativeFetch: nativeToolsEnabled && requestSettings.nativeFetch === true,
			};
			let drawing = false;
			let imageBlocks = 0;
			/** Attachments this step emitted. The checkpoint fingerprint counts the same ids. */
			const emittedImages = [];
			const takeImage = function* (block) {
				if (block === undefined) return;
				if (block.type === "image" && typeof block.attachment?.attachmentId === "string") emittedImages.push(block.attachment);
				const index = IMAGE_BLOCK_INDEX + imageBlocks;
				imageBlocks += 1;
				yield { type: "block-start", index, blockType: "image" };
				yield { type: "block-end", index, block };
			};
			const storedImagePaths = new Set();
			const hostedDirectories = { tools: agentToolsDirectory, uploads: uploadsDirectory, notes: notesDirectory };
			let workspace = join(this.imageDirectory, "default");
			try {
				const resolved = this.resolveWorkspace?.(sessionKey) ?? cursorImageWorkspace(sessionKey, this.resolveSessions?.(), this.imageDirectory);
				if (typeof resolved === "string" && isAbsolute(resolved)) workspace = resolved;
			} catch {
				/* The fallback directory still gives generate_image a folder name. */
			}
			const pendingExecs = partialPending !== null ? [...partialPending] : [];
			let toolCallSettle;
			/**
			 * Stop blocking for more frames without ending the reader, so the same
			 * Run can be continued by the next DSH step.
			 */
			const stopReading = () => {
				if (typeof run.frames?.pause === "function") run.frames.pause();
				else if (typeof run.frames?.finish === "function") run.frames.finish();
				else {
					try { run.abort(new Error(streamFailure ?? "Cursor stream stalled")); } catch { /* The read loop treats this as a broken attempt. */ }
				}
			};
			if (partialPending !== null) {
				// Cursor is still waiting on the unresolved execs; do not read further
				// frames until DSH returns those results on a later stream() call.
				dshToolCallCount += pendingExecs.length;
				toolCallPending = true;
				streamClosed = true;
			}
			/**
			 * Cap how long the loop waits for the frame that closes a tool-call
			 * burst. Cursor usually follows mcpArgs with blob writes and a
			 * checkpoint, but it may instead send the checkpoint *before* the burst
			 * and then nothing at all; waiting for a second checkpoint in that case
			 * hung the step until the progress watchdog aborted it.
			 */
			const armToolCallSettle = () => {
				toolCallSettle ??= setTimeout(stopReading, this.toolCallSettleMs);
				toolCallSettle.unref?.();
			};
			const openToolRound = () => {
				if (!toolRoundCounted) {
					toolRoundCount++;
					toolRoundCounted = true;
				}
				if (toolRoundCount > requestSettings.maxToolRounds) {
					throw new LlmError(
						`Cursor tool-call safety limit reached after ${requestSettings.maxToolRounds} rounds. The run was stopped to prevent an infinite loop; send a new message to continue if needed.`,
						"TOOL_LIMIT",
					);
				}
			};
			/**
			 * Hand one DSH tool card to the agent loop and park the Cursor exec
			 * until the next step writes the result back. MCP and translated
			 * native execs share this so parallel calls keep distinct block indexes.
			 */
			function* publishToolCall({ name, argumentsJson, id, pending, progress }) {
				dshToolCallCount++;
				emittedToolCalls.push({ id: String(id), name, arguments: argumentsJson });
				const blockIndex = TOOL_BLOCK_INDEX + pendingExecs.length;
				yield { type: "block-start", index: blockIndex, blockType: "tool-call" };
				yield {
					type: "tool-call-delta",
					index: blockIndex,
					id: ToolCallId(id),
					name,
					argumentsDelta: argumentsJson,
				};
				yield {
					type: "block-end",
					index: blockIndex,
					block: {
						type: "tool-call",
						id: ToolCallId(id),
						name,
						arguments: argumentsJson,
					},
				};
				pendingExecs.push(pending);
				toolCallPending = true;
				yield cursorProgress(progress);
				streamClosed = true;
				armToolCallSettle();
			}
			// Compact trace of the frames this run received, kept for the stall
			// report so a silent server can be diagnosed from the log alone.
			const frameTrace = [];
			const traceFrame = (label) => {
				const last = frameTrace.at(-1);
				if (label === "heartbeat" && last?.label === "heartbeat") {
					last.count++;
					last.at = this.now();
					return;
				}
				frameTrace.push({ label, at: this.now(), count: 1 });
				if (frameTrace.length > 120) frameTrace.shift();
			};
			const stallReport = (message) => {
				const lines = [
					`=== ${new Date().toISOString()} ${message} ===`,
					`session=${sessionKey ?? "-"} model=${options.model ?? "-"} textChars=${textOutput.length}`
						+ ` toolCallPending=${toolCallPending} toolRounds=${toolRoundCount}`
						+ ` checkpoint=${persisted.checkpoint?.length ?? 0}B blobs=${blobStore?.size ?? 0}`,
					`lastFrame=${Math.round((this.now() - lastActivity) / 1000)}s ago`
						+ ` lastContent=${Math.round((this.now() - lastProgress) / 1000)}s ago`,
					...frameTrace.map((entry) => `  ${new Date(entry.at).toISOString()} ${entry.label}${entry.count > 1 ? ` x${entry.count}` : ""}`),
					"",
				];
				try {
					appendFileSync(this.hangTracePath, lines.join("\n"));
				} catch {}
				this.logger?.warn?.(`cursor-subscription: ${message}; trace in ${this.hangTracePath}`);
			};
			const handleStall = (message) => {
				stallReport(message);
				// A tool call still in flight keeps this Run; the next DSH step writes
				// the result. Any other stall ends this attempt. The read loop then
				// continues from the checkpoint, and text already yielded stays.
				streamFailure = message;
				if (toolCallPending) return stopReading();
				try { run.abort(new Error(message)); } catch { /* The read loop treats the abort as a broken attempt. */ }
			};
			while (partialPending === null) {
			streamEndedCleanly = false;
			const idleCheck = setInterval(() => {
				const now = this.now();
				if (now - lastActivity > this.idleTimeoutMs) {
					handleStall("Cursor stream idle timeout");
				} else if (now - lastProgress > this.progressTimeoutMs) {
					handleStall(`Cursor stream progress timeout: no content for ${this.progressTimeoutMs}ms`);
				}
			}, this.idleCheckIntervalMs);
			idleCheck.unref?.();

			try {
				for (;;) {
					let frame;
					try {
						frame = await run.frames.next();
					} catch (error) {
						if (upstream.aborted) throw error;
						streamFailure ??= error?.message ?? String(error);
						break;
					}
					if (frame === undefined) break;
					lastActivity = this.now();
					traceFrame(describeServerFrame(frame));
					if ((frame.flags & CONNECT_END_STREAM_FLAG) !== 0) {
						const end = parseEndStream(frame.payload);
						if (end !== undefined) {
							terminalErrorEmitted = true;
							yield {
								type: "finish",
								reason: {
									kind: "error",
									failure: {
										message: end.message,
										code: classifyCursorError(`${end.code} ${end.debugCode ?? ""} ${end.message}`),
									},
								},
							};
							streamClosed = true;
							break;
						}
						streamEndedCleanly = true;
						break;
					}
					const message = decodeAgentServerMessage(frame.payload);
					// Heartbeats keep the connection alive but are not content
					// progress; a server that only pings us (e.g. after an empty
					// partialToolCall placeholder) must still hit the stall timeout
					// instead of leaving the UI spinning forever.
					if (!(message.case === "interactionUpdate" && message.value?.type === "heartbeat")) {
						lastProgress = this.now();
					}
					if (message.case === "conversationCheckpointUpdate") {
						// Reader.bytes() returns a view into the frame buffer; copy it before
						// retaining it for a later request. A summarize run keeps its checkpoint
						// aside until DSH adopts the summary; it must not replace the conversation.
						const received = Uint8Array.from(message.value);
						const changed = !sameBytes(received, attemptCheckpointBytes);
						if (summarizing) summaryCapture = received;
						else {
							persisted.checkpoint = received;
							if (changed && persisted.unsettledSummary) sawNewerCheckpoint = true;
						}
						if (changed) attemptCheckpoint = true;
						if (!summarizing) checkpointUpdated = true;
						attemptCheckpointBytes = received;
						if (toolCallPending) {
							// A checkpoint after a tool exec closes the tool-call step. Keep the
							// same Run alive; the next DSH step resumes it with the result
							// on that exec's own field. Cursor does not always send this checkpoint after
							// the burst — the traced hangs have it *before* mcpArgs — so the
							// wait for it is capped by the settle timer armed below.
							streamClosed = true;
							break;
						}
					} else if (message.case === "interactionUpdate") {
						const update = message.value;
						if (update.type === "textDelta") {
							if (update.text.length > 0) {
								textOutput += update.text;
								if (summarizing) ordinarySummaryText = true;
								yield { type: "text-delta", index: TEXT_BLOCK_INDEX, text: update.text };
							}
						} else if (update.type === "summaryStarted") {
							yield cursorProgress("Cursor is summarizing the conversation");
						} else if (update.type === "summary") {
							if (summarizing && textOutput.length === 0 && update.text.length > 0) {
								textOutput += update.text;
								yield { type: "text-delta", index: TEXT_BLOCK_INDEX, text: update.text };
							} else if (!summarizing && update.text.length > 0) {
								yield cursorProgress("Cursor summarized the conversation");
							}
						} else if (update.type === "summaryCompleted") {
							if (update.failed) summaryFailed = true;
							const hook = update.hookMessage?.trim() ?? "";
							yield cursorProgress(update.failed
								? "Cursor summary failed"
								: hook.length > 0
									? `Cursor finished summarizing: ${clipText(hook, 160)}`
									: "Cursor finished summarizing");
						} else if (update.type === "thinkingDelta") {
							if (update.text.length > 0) {
								yield { type: "reasoning-delta", index: REASONING_BLOCK_INDEX, text: update.text };
							}
						} else if (update.type === "thinkingCompleted") {
							if (update.durationMs > 0) {
								yield cursorProgress(`thinking finished after ${(update.durationMs / 1000).toFixed(1)}s`);
							}
						} else if (update.type === "tokenDelta") {
							// Each frame carries the tokens that delta produced, not a
							// running total, so the step's output count is their sum;
							// keeping the last frame reported "1 token" for a paragraph.
							if (Number.isFinite(update.tokens) && update.tokens > 0) outputTokens += update.tokens;
						} else if (update.type === "partialToolCall") {
							// Buffer only. Emitting incomplete tool-call chunks here created
							// nameless DSH tool blocks that competed with real mcpArgs frames.
							if (toolCallBuffer === undefined || toolCallBuffer.id !== update.callId) {
								toolCallBuffer = { id: update.callId, name: "", arguments: "" };
							}
							if (update.argsTextDelta.length > 0) {
								toolCallBuffer.arguments += update.argsTextDelta;
							}
						} else if (update.type === "webToolStarted" || update.type === "webToolCompleted") {
							const key = `${update.kind}\0${update.subject ?? ""}`;
							const alreadyNamed = update.type === "webToolStarted" && announcedWeb.has(key);
							if (update.type === "webToolStarted") announcedWeb.add(key);
							// Cursor no longer always asks first: the draw can begin with
							// this update alone, and its file write follows.
							if (imageGenerationEnabled && update.type === "webToolStarted" && update.kind === "generateImage") drawing = true;
							if (imageGenerationEnabled && update.type === "webToolCompleted" && update.kind === "generateImage" && update.outcome === "ok") {
								if (imageAlreadyStored(storedImagePaths, workspace, update.filePath)) {
									yield cursorProgress(formatWebActivity(update));
								} else {
									const stored = await materializeCursorImage(update, this.resolveAttachments?.());
									rememberImagePath(storedImagePaths, workspace, update.filePath);
									yield cursorProgress(stored.note);
									yield* takeImage(stored.block);
								}
							} else if (!alreadyNamed) {
								yield cursorProgress(formatWebActivity(update));
							}
						// toolCallStarted, toolCallCompleted, and toolCallDelta are Cursor's
						// own tool notices. They are not a tool card handed to DSH.
						} else if (update.type === "turnEnded") {
							// The default response already carries this call's counters.
							// Keep the last one; a marker with no fields leaves the
							// checkpoint and token-delta fallback in place.
							if (update.usage !== undefined) turnUsage = update.usage;
							// Cursor ends every assistant turn with this update, but it does
							// not reliably close the HTTP/2 stream afterwards: the server can
							// keep the run alive with heartbeats only. Ignoring the update
							// therefore left a finished answer waiting until the progress
							// watchdog aborted the run, and the resulting retryable TIMEOUT
							// made DSH discard the answer the user had already read and
							// re-run the whole step. The trailing conversation checkpoint
							// always arrives before turnEnded, so stopping here keeps
							// everything a later run needs. A pending MCP tool call still
							// waits for its checkpoint so the live bridge stays resumable.
							if (!toolCallPending) {
								turnEndedSeen = true;
								break;
							}
						}
					} else if (message.case === "kvServerMessage") {
						const kv = message.value;
						if (kv.case === "getBlobArgs") {
							const key = Buffer.from(kv.blobId).toString("hex");
							const blob = blobStore.get(key);
							run.writeMessage(encodeKvClientMessage(encodeGetBlobResult(kv.id, blob)));
						} else if (kv.case === "setBlobArgs") {
							if (kv.blobId !== undefined && kv.blobData !== undefined) {
								const key = Buffer.from(kv.blobId).toString("hex");
								// Reader.bytes() returns views; retain independent copies for both
								// this run's GET handshake and the next run's checkpoint.
								const data = Uint8Array.from(kv.blobData);
								blobStore.set(key, data);
								if (!summarizing) persisted.blobs.set(key, data);
							}
							// Acknowledge server blob writes; without the reply the
							// run can stall waiting for the handshake to finish.
							run.writeMessage(encodeKvClientMessage(encodeSetBlobResult(kv.id)));
						}
					} else if (message.case === "interactionQuery") {
						const query = message.value;
						if (Object.hasOwn(WEB_GATE_KIND, query.field)) {
							const reason = "Web search is turned off in Cursor subscription settings.";
							run.writeMessage(encodeInteractionGateResponse(query.id, query.field, webSearchEnabled, reason));
							const key = `${query.kind}\0${query.subject ?? ""}`;
							if (webSearchEnabled) announcedWeb.add(key);
							yield cursorProgress(webSearchEnabled
								? formatWebActivity({ kind: query.kind, subject: query.subject, outcome: "pending" })
								: `Cursor ${WEB_ACTIVITY_LABEL[query.kind] ?? "web search"} declined; web search is off in settings`);
						} else if (query.field === IMAGE_GATE_FIELD) {
							const reason = "Image generation is turned off in Cursor subscription settings.";
							run.writeMessage(encodeInteractionGateResponse(
								query.id,
								query.field,
								imageGenerationEnabled,
								reason,
								imageGenerationEnabled ? query.subject : "",
							));
							const key = `${query.kind}\0${query.subject ?? ""}`;
							if (imageGenerationEnabled) {
								drawing = true;
								announcedWeb.add(key);
							}
							yield cursorProgress(imageGenerationEnabled
								? formatWebActivity({ kind: query.kind, subject: query.subject, outcome: "pending" })
								: "Cursor image generation declined; image generation is off in settings");
						} else if (!unknownInteractionWarned) {
							unknownInteractionWarned = true;
							this.logger?.warn?.(
								`cursor-subscription: Cursor asked for an interaction this build does not answer (field ${query.field ?? "?"}); the run may stall`,
							);
						}
					} else if (message.case === "execServerMessage") {
						const exec = message.value;
						if (exec.case === "requestContextArgs") {
							run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 10, encodeRequestContextResult(mcpTools, { webSearch: webSearchEnabled, workspace, artifacts: imageDirectory, notes: notesDirectory, projectFolder }))));
							yield cursorProgress(`loaded the DSH tool schemas (${mcpTools.length} tools)`);
						} else if (exec.case === "mcpArgs") {
							// decodeExecServerMessage nests the parsed McpArgs under
							// `exec.args`: { name, toolCallId, providerIdentifier, toolName, args }.
							const mcp = exec.args ?? {};
							const args = {};
							for (const [key, value] of Object.entries(mcp.args ?? {})) {
								try {
									args[key] = decodeValue(value);
								} catch {
									args[key] = null;
								}
							}
							const candidateName = mcp.toolName || mcp.name;
							const tool = resolveTextTool(candidateName, options.tools ?? []);
							if (tool === undefined) {
								// Cursor occasionally emits empty/placeholder MCP execs around
								// real calls. Reject them immediately so they never sit in
								// pendingExecs and block a partial resume waiting on DSH.
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(
									exec.id,
									exec.execId,
									11,
									encodeMcpError(`Unknown or unsupported MCP tool: ${candidateName || "(empty)"}`),
								)));
								continue;
							}
							const id = mcp.toolCallId || exec.execId || crypto.randomUUID();
							const normalizedArgs = normalizeTextToolArguments(tool, args);
							if (resumeInterrupted) {
								const held = takeHeldToolResult(toolResults, options.messages, {
									toolCallId: mcp.toolCallId,
									name: tool.name,
									arguments: normalizedArgs,
								});
								if (held !== undefined) {
									const images = await loadToolResultImages(held.images, this.resolveAttachments?.(), upstream);
									const pending = { kind: "mcp", id: exec.id, execId: exec.execId, toolCallId: held.toolCallId };
									for (const reply of repliesForPending(pending, held, images)) {
										if (!run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(pending.id, pending.execId, reply.field, reply.payload)))) break;
									}
									yield cursorProgress("wrote a tool result the resumed run asked for again");
									continue;
								}
							}
							openToolRound();
							// Do not close the Run. Cursor usually sends blob writes + a
							// checkpoint right after the exec, which this loop still wants to
							// capture for the persisted session, but the ordering is not
							// guaranteed: traced hangs end with `checkpoint | mcpArgs` and no
							// further frame, which left the step waiting until the progress
							// watchdog aborted it and DSH re-ran the whole step instead of
							// running the tool. Cap the wait; sibling calls of one burst
							// arrive within ~100 ms of each other.
							yield* publishToolCall({
								name: tool.name,
								argumentsJson: JSON.stringify(normalizedArgs),
								id,
								pending: { kind: "mcp", id: exec.id, execId: exec.execId, toolCallId: id },
								progress: `calling the DSH tool ${tool.name}`,
							});
						} else {
							let binary;
							let spilled;
							let spilledRead;
							const binaryWrite = exec.case === "writeArgs" ? acceptCursorBinaryWrite(exec, workspace) : undefined;
							if (binaryWrite !== undefined) {
								const payload = binaryWrite.error !== undefined
									? encodeWriteError(binaryWrite.path || exec.path || "", binaryWrite.error)
									: encodeWriteSuccess(binaryWrite.path, binaryWrite.size);
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 3, payload)));
								const label = binaryWrite.kind === "PDF" ? "PDF" : "image";
								if (binaryWrite.error !== undefined) {
									yield cursorProgress(`storing the ${label} failed: ${clipText(binaryWrite.error, 180)}`);
								} else if (
									drawing
									&& binaryWrite.kind === "image"
									&& !imageAlreadyStored(storedImagePaths, workspace, exec.path)
									&& !imageAlreadyStored(storedImagePaths, workspace, binaryWrite.path)
								) {
									const stored = await materializeCursorImage({ filePath: binaryWrite.path, imageBytes: binaryWrite.data }, this.resolveAttachments?.());
									rememberImagePath(storedImagePaths, workspace, exec.path);
									rememberImagePath(storedImagePaths, workspace, binaryWrite.path);
									yield cursorProgress(stored.note);
									yield* takeImage(stored.block);
								} else {
									yield cursorProgress(`stored the ${label} (${basename(binaryWrite.path)})`);
								}
							} else if (exec.case === "writeArgs" && (spilled = acceptCursorHostedWrite(exec, workspace, hostedDirectories)) !== undefined) {
								const label = hostedLabel(spilled.kind);
								const payload = spilled.error
									? encodeWriteError(spilled.path, spilled.error)
									: encodeWriteSuccess(spilled.path, spilled.size, spilled.lines);
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 3, payload)));
								yield cursorProgress(spilled.error
									? `storing ${label} failed: ${clipText(spilled.error, 180)}`
									: `stored ${label} (${basename(spilled.path)})`);
							} else if (exec.case === "readArgs" && (spilledRead = readCursorHostedFile(exec, workspace, hostedDirectories)) !== undefined) {
								const label = hostedLabel(spilledRead.kind);
								const payload = spilledRead.missing
									? encodeReadError(spilledRead.path, `The ${label} file is missing`)
									: spilledRead.error
										? encodeReadError(spilledRead.path, spilledRead.error)
										: spilledRead.binary
											? encodeReadBinarySuccess(spilledRead.path, spilledRead.binary.data)
											: encodeReadSuccess(spilledRead.path, spilledRead.content);
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 7, payload)));
								yield cursorProgress(spilledRead.missing
									? `Cursor asked to read ${exec.path}, but the ${label} file is missing`
									: spilledRead.error
										? `Cursor asked to read ${exec.path}, but ${spilledRead.error}`
										: `read ${label} ${basename(spilledRead.path)}`);
							} else if (nativeKinds.nativeRead && exec.case === "readArgs" && (binary = readBinaryFile(workspace, exec.path)) !== undefined) {
								run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, 7, encodeReadBinarySuccess(exec.path, binary.data))));
								yield cursorProgress(`read the ${binary.kind} ${exec.path} for Cursor`);
							} else {
								const translated = nativeToDshCall(exec, options.tools ?? [], nativeKinds);
								if (translated !== undefined) {
									openToolRound();
									const id = exec.toolCallId || exec.execId || crypto.randomUUID();
									const progress = translated.dropped
										? `calling the DSH tool ${translated.name} for native ${nativeToolName(exec)}; ${translated.dropped}`
										: `calling the DSH tool ${translated.name} for native ${nativeToolName(exec)}`;
									yield* publishToolCall({
										name: translated.name,
										argumentsJson: JSON.stringify(translated.arguments),
										id,
										pending: rememberNativeExec(exec, id, translated),
										progress,
									});
								} else {
									const reply = rejectionFor(exec, {
										tools: options.tools ?? [],
										guide: requestSettings.guideToDshTools === true,
									});
									if (reply !== undefined) {
										if (exec.case === "unknown" && !unknownExecWarned) {
											unknownExecWarned = true;
											this.logger?.warn?.(
												`cursor-subscription: Cursor requested an exec this build does not know (field ${exec.field}); rejected it so the run can continue with MCP tools`,
											);
										}
										run.writeMessage(encodeExecClientMessageEnvelope(encodeExecClientMessage(exec.id, exec.execId, reply.field, reply.payload)));
										yield cursorProgress(`native ${nativeToolName(exec)} call declined; using the DSH tools instead`);
									} else if (exec.case === "unknown") {
										this.logger?.warn?.("cursor-subscription: Cursor requested an exec with no addressable field; the run may stall");
									}
								}
							}
						}
					}
				}
			} finally {
				clearInterval(idleCheck);
				clearTimeout(toolCallSettle);
			}
			if (turnEndedSeen || streamEndedCleanly) streamFailure = undefined;
			const answerDelivered = textOutput.length > 0 || emittedImages.length > 0;
			const providerCompleted = turnEndedSeen || streamEndedCleanly;
			const dshHandoff = dshToolCallCount > 0 || toolCallPending;
			const nextUnanswered = answerDelivered ? unansweredResumes : unansweredResumes + 1;
			const nextBarren = attemptCheckpoint ? 0 : barrenResumes + 1;
			let resumePayload;
			let resumeCheckpoint;
			let resumeAttempt = cursorResumeAllowed({
				dshHandoff,
				terminalErrorEmitted,
				upstreamAborted: upstream.aborted,
				hasPayload: true,
				providerCompleted,
				answerDelivered,
				attemptCheckpoint,
				unansweredResumes: nextUnanswered,
				barrenResumes: nextBarren,
				toolWriteback,
				streamFailure,
				summarizing,
				summaryCaptured: summaryCapture !== undefined,
				summaryFailed,
			});
			if (resumeAttempt && !summarizing && persisted.unsettledSummary && !sawNewerCheckpoint) {
				// The checkpoint still ends on the compacted summary. resume_action
				// would continue that summary into the visible reply.
				resumeAttempt = false;
			}
			if (resumeAttempt) {
				resumeCheckpoint = summarizing ? (summaryCapture ?? persisted.checkpoint) : persisted.checkpoint;
				const continued = (attemptCheckpoint && resumeCheckpoint !== undefined) || resumeContinuation;
				resumePayload = continued && resumeCheckpoint !== undefined
					? buildRunPayload(options, options.model, { checkpoint: resumeCheckpoint, blobs: blobStore }, [], { actionKind: "resume" }).payload
					: stepPayload;
				if (resumePayload === undefined) resumeAttempt = false;
				else if (attemptCheckpoint && resumeCheckpoint !== undefined) resumeContinuation = true;
			}
			const outcome = decideCursorStepOutcome({
				providerCompleted,
				answerDelivered,
				dshHandoff,
				terminalErrorEmitted,
				toolWriteback,
				streamFailure,
				canResume: resumeAttempt,
			});
			if (outcome.type !== "resume") break;
			unansweredResumes = nextUnanswered;
			barrenResumes = nextBarren;
			yield cursorProgress(attemptCheckpoint
				? "resuming the Cursor run from its checkpoint"
				: "retrying the Cursor run");
			if (abortRun !== undefined) {
				upstream.removeEventListener("abort", abortRun);
				abortRun = undefined;
			}
			try { run?.close(); } catch { /* The replacement run is started below. */ }
			run = undefined;
			if (cursorAccess === undefined) cursorAccess = await this.auth.accessToken({ signal: upstream });
			let retriesUsed = 0;
			let connectRetriesUsed = 0;
			let startedRun = false;
			for (;;) {
				run = this.createAgentRun(cursorAccess);
				await run.start();
				abortRun = () => run.abort(new Error("Cursor request aborted by caller"));
				upstream.addEventListener("abort", abortRun, { once: true });
				if (upstream.aborted) abortRun();
				if (!run.writeMessage(resumePayload)) {
					const closed = new Error("Cursor agent workstream closed before accepting the request");
					upstream.removeEventListener("abort", abortRun);
					abortRun = undefined;
					try { run.close(); } catch { /* The replacement run opens its own session. */ }
					run = undefined;
					if (upstream.aborted) throw closed;
					if (isRetryableConnectFailure(closed) && connectRetriesUsed < CONNECT_FAILURE_RETRIES) {
						connectRetriesUsed++;
						await this.sleep(requestSettings.retryIntervalMs, upstream);
						continue;
					}
					streamFailure = closed.message;
					break;
				}
				let status;
				try {
					status = await run.waitForResponse(this.idleTimeoutMs);
				} catch (error) {
					upstream.removeEventListener("abort", abortRun);
					abortRun = undefined;
					try { run.close(); } catch { /* The replacement run opens its own session. */ }
					run = undefined;
					if (upstream.aborted) throw error;
					if (isRetryableConnectFailure(error) && connectRetriesUsed < CONNECT_FAILURE_RETRIES) {
						connectRetriesUsed++;
						await this.sleep(requestSettings.retryIntervalMs, upstream);
						continue;
					}
					streamFailure = error instanceof Error ? error.message : String(error);
					break;
				}
				if (isSuccessfulAgentResponse(status, run.responseContentType)) {
					run.startHeartbeat();
					startedRun = true;
					break;
				}
				upstream.removeEventListener("abort", abortRun);
				abortRun = undefined;
				const contentType = run.responseContentType;
				run.close();
				run = undefined;
				if (status === 200 || !shouldRetryHttpStatus(status, retriesUsed, requestSettings)) {
					streamFailure = status === 200
						? `Cursor agent returned an unexpected content type: ${contentType ?? "missing"}`
						: `Cursor agent returned HTTP ${status}`;
					break;
				}
				retriesUsed++;
				await this.sleep(requestSettings.retryIntervalMs, upstream);
			}
			if (!startedRun) break;
			attemptCheckpoint = false;
			turnEndedSeen = false;
			streamEndedCleanly = false;
			streamFailure = undefined;
			attemptCheckpointBytes = resumeCheckpoint;
			// A summarize retry is a new attempt. Text or a failure flag from the
			// attempt that died must not decide the checkpoint this one returns.
			if (summarizing) {
				summaryCapture = undefined;
				summaryFailed = false;
				ordinarySummaryText = false;
			}
			}

			if (!terminalErrorEmitted && !toolCallPending) {
				const textToolCalls = parseTextToolCalls(textOutput, options.tools ?? []);
				for (let index = 0; index < textToolCalls.length; index++) {
					const call = textToolCalls[index];
					const blockIndex = TOOL_BLOCK_INDEX + index;
					yield { type: "block-start", index: blockIndex, blockType: "tool-call" };
					yield {
						type: "tool-call-delta",
						index: blockIndex,
						id: ToolCallId(call.id),
						name: call.name,
						argumentsDelta: call.arguments,
					};
					yield {
						type: "block-end",
						index: blockIndex,
						block: { type: "tool-call", id: ToolCallId(call.id), name: call.name, arguments: call.arguments },
					};
				}
				if (textToolCalls.length > 0) {
					dshToolCallCount += textToolCalls.length;
					streamClosed = true;
					for (const call of textToolCalls) {
						emittedToolCalls.push({ id: String(call.id), name: call.name, arguments: call.arguments });
					}
				}
			}

			const liveWorkstream = toolCallPending && pendingExecs.length > 0 && !run.finished;
			// A newer checkpoint means the conversation no longer ends on the summary.
			// Clear that before archiving, so this turn's record is an ordinary one
			// and the adoption archive keeps the flag it was saved with.
			if (!summarizing && sawNewerCheckpoint) persisted.unsettledSummary = false;
			// A new checkpoint moves the absorbed prefix forward. A turn that closed
			// covers this step's reply. A checkpoint that arrives while a tool call
			// is still in flight covers only the user message already written, not
			// that call. A reply that finished without a new checkpoint stays out of
			// the absorbed prefix, but it was delivered, so the next request does not
			// attach it again. An aborted run leaves the delivered prefix where it was.
			if (!auxiliary && !summarizing && !upstream.aborted && persisted.checkpoint !== undefined) {
				const covered = coveredHistory(options, textOutput, emittedToolCalls, emittedImages);
				const bindPrefix = (messages) => {
					const fingerprint = historyFingerprint(messages);
					if (fingerprint === EMPTY_HISTORY_FINGERPRINT) return;
					persisted.historyFingerprint = fingerprint;
					persisted.deliveredFingerprint = fingerprint;
					// A guidance change still waiting for a user message must keep the
					// previous fingerprint, or the next step will not send it.
					if (!deferSystemFingerprint) persisted.systemFingerprint = systemFingerprint(options);
					saveTurnArchive(this.sessionDirectory, persisted, this.now());
				};
				if (turnEndedSeen && checkpointUpdated) {
					// The turn closed on a checkpoint, so the reply is part of the prefix.
					bindPrefix(covered);
				} else if (attemptCheckpoint) {
					// A new checkpoint before the turn closes covers the user message
					// already written. An in-flight tool call is not part of that message.
					bindPrefix(options.messages ?? []);
				} else if ((turnEndedSeen || streamEndedCleanly) && !streamFailure && !terminalErrorEmitted) {
					// A finished reply that never arrived as a checkpoint stays out of the
					// absorbed prefix. Mark it delivered so the next request does not attach
					// it. A run that dies leaves this unset, and the gap is sent again.
					persisted.deliveredFingerprint = historyFingerprint(covered);
				}
			}
			if (summarizing && sessionKey !== undefined) {
				// Write only the summary slot, and only when this attempt produced a
				// checkpoint the conversation did not already have. A missing or
				// repeated checkpoint, or a native failure that wrote no ordinary
				// text, leaves a pending copy from an earlier attempt alone.
				// Replacing the session with this call's snapshot rolled a
				// conversation turn's newer checkpoint back to the pre-compaction one
				// whenever the two calls overlapped.
				const current = this.#sessions.get(sessionKey) ?? persisted;
				const summaryIsNew = summaryCapture !== undefined && !sameBytes(summaryCapture, persisted.checkpoint);
				if (summaryIsNew && (!summaryFailed || ordinarySummaryText)) {
					current.summaryCheckpoint = summaryCapture;
					current.summaryBlobs = new Map(blobStore);
					current.lastAccessMs = this.now();
					saveCursorSession(this.sessionDirectory, sessionKey, current, this.now());
					this.#sessions.delete(sessionKey);
					this.#sessions.set(sessionKey, current);
				}
			}
			if (!auxiliary && sessionKey !== undefined) {
				const current = this.#sessions.get(sessionKey);
				const liveSummary = current && current !== persisted ? current.summaryCheckpoint : undefined;
				const publishedDuringTurn = liveSummary !== undefined
					&& (summaryAtStart === undefined || !sameBytes(liveSummary, summaryAtStart));
				if (publishedDuringTurn) {
					persisted.summaryCheckpoint = Uint8Array.from(liveSummary);
					persisted.summaryBlobs = new Map(current.summaryBlobs ?? []);
				} else if (adoptSummary || dropPendingSummary) {
					persisted.summaryCheckpoint = undefined;
					persisted.summaryBlobs = undefined;
				}
				const retain = persisted.checkpoint !== undefined || liveWorkstream || persisted.standingRequest || persisted.summaryCheckpoint !== undefined;
				if (retain) {
					persisted.lastAccessMs = this.now();
					if (liveWorkstream) {
						// Keep the Cursor workstream open across DSH's tool step. Heartbeats
						// continue; the next stream() writes each result on this same Run.
						persisted.workstream = { run, pendingExecs, toolRoundCount };
						workstreamStored = true;
					} else {
						delete persisted.workstream;
					}
					saveCursorSession(this.sessionDirectory, sessionKey, persisted, this.now());
					// Refresh insertion order for simple LRU-style eviction. A checkpoint
					// may reference every retained blob, so prune whole sessions rather than
					// individual blobs. Close an evicted workstream to avoid socket leaks.
					this.#sessions.delete(sessionKey);
					this.#sessions.set(sessionKey, persisted);
					while (this.#sessions.size > 100) {
						const oldest = this.#sessions.keys().next().value;
						if (oldest === undefined) break;
						this.#sessions.get(oldest)?.workstream?.run.close();
						this.#sessions.delete(oldest);
					}
				} else {
					saveCursorSession(this.sessionDirectory, sessionKey, persisted, this.now());
				}
			}

			if (!terminalErrorEmitted) {
				const details = decodeCheckpointTokenDetails(persisted.checkpoint);
				this.#rememberContextWindow(options.model, details?.maxTokens);
				const usage = cursorStepUsage(turnUsage, { promptTokens: details?.usedTokens, outputTokens });
				if (usage !== undefined) yield { type: "usage", usage };
				const grpcStatus = Number(run?.trailers?.["grpc-status"]);
				const grpcFailure = Number.isFinite(grpcStatus) && grpcStatus > 0
					? {
						message: run.trailers["grpc-message"] ?? "Cursor agent run failed",
						code: classifyCursorError(run.trailers["grpc-message"] ?? "Cursor agent run failed"),
					}
					: undefined;
				const stepOutcome = decideCursorStepOutcome({
					providerCompleted: turnEndedSeen || streamEndedCleanly,
					answerDelivered: textOutput.length > 0 || emittedImages.length > 0,
					dshHandoff: dshToolCallCount > 0 || toolCallPending,
					terminalErrorEmitted: false,
					toolWriteback,
					streamFailure,
					grpcFailure,
					canResume: false,
				});
				if (stepOutcome.type === "finish") yield { type: "finish", reason: stepOutcome.reason };
			}
		} catch (error) {
			if (upstream.aborted) {
				yield {
					type: "finish",
					reason: { kind: "aborted", failure: { message: "Cursor request aborted by caller", code: "ABORTED" } },
				};
			} else if (error instanceof LlmError) {
				yield { type: "finish", reason: { kind: "error", failure: { message: error.message, code: error.code } } };
			} else {
				const message = error instanceof Error ? error.message : String(error);
				yield { type: "finish", reason: { kind: "error", failure: { message, code: classifyCursorError(message) } } };
			}
		} finally {
			if (abortRun !== undefined) upstream.removeEventListener("abort", abortRun);
			consumer.abort("cursor stream consumer stopped");
			if (!workstreamStored) run?.close();
		}
	}
}

/**
 * Parse a Connect end-stream frame into a structured error. Cursor's agent
 * errors carry a `debug` payload with a stable code and human-readable
 * `title`/`detail`; extracting those gives the user the real reason instead of
 * a bare `resource_exhausted`.
 * @returns {undefined | {code: string, debugCode?: string, message: string}}
 */
export function parseEndStream(payload) {
	try {
		const json = JSON.parse(new TextDecoder().decode(payload));
		const error = json?.error;
		if (!error) return undefined;
		const code = typeof error.code === "string" ? error.code : "unknown";
		let debugCode;
		let title;
		let detail;
		if (Array.isArray(error.details)) {
			for (const entry of error.details) {
				if (!record(entry) || !record(entry.debug)) continue;
				if (typeof entry.debug.error === "string") debugCode = entry.debug.error;
				const details = record(entry.debug.details) ? entry.debug.details : undefined;
				if (details !== undefined) {
					if (typeof details.title === "string") title = details.title;
					if (typeof details.detail === "string") detail = details.detail;
				}
			}
		}
		const fallback = typeof error.message === "string" && error.message.length > 0 ? error.message : undefined;
		const message = [title, detail].filter((part) => typeof part === "string" && part.length > 0).join(" ")
			|| (debugCode !== undefined ? `Cursor: ${debugCode}` : undefined)
			|| (fallback !== undefined ? `Cursor agent error ${code}: ${fallback}` : `Cursor agent error ${code}`);
		return { code, debugCode, message };
	} catch {
		return undefined;
	}
}

export function classifyCursorError(message) {
	if (/\b(?:401|403)\b|unauth|invalid.*(?:key|token|credential)/i.test(message)) return "AUTH";
	if (/rate.?limit|\b429\b|quota|resource_exhausted|spend.?limit|usage limit|exceeded/i.test(message)) return "RATE_LIMIT";
	if (/\b400\b|invalid.?request/i.test(message)) return "INVALID_REQUEST";
	if (/\b408\b|timeout|timed out/i.test(message)) return "TIMEOUT";
	if (/\b5\d\d\b|internal/i.test(message)) return "SERVER";
	// Node ERR_HTTP2_STREAM_CANCEL. The message does not contain "http2",
	// "connection", or "timeout", and an empty cause renders as "(caused by: )".
	if (/pending stream has been canceled|ERR_HTTP2_STREAM_CANCEL|stream closed before response|workstream closed before accepting/i.test(message)) return "TRANSPORT";
	if (/\b(?:network|connection|socket|fetch|ECONN|http2)/i.test(message)) return "TRANSPORT";
	return "CURSOR_ERROR";
}

/** Line count of a text file, ignoring one trailing newline. */
function textLineCount(text) {
	if (text.length === 0) return 0;
	const body = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (body.length === 0) return 0;
	let count = 1;
	for (let index = 0; index < body.length; index++) {
		if (body.charCodeAt(index) === 10) count++;
	}
	return count;
}

/**
 * Turn DSH search text into file entries.
 *
 * `glob` returns one path per line. `grep` returns a `Found N matches` header,
 * then `path` followed by `Line n: text` rows for each file. ripgrep's
 * `file:line:text` is read as well. Counts, "No files found", and the
 * truncation footer carry no file. Text that is none of these stays one match,
 * so an unexpected answer is still visible to the model.
 * @returns {Array<{ file: string, matches: Array<{ line: number, text: string }> }>}
 */
function parseSearchResult(content, fallbackPath) {
	const entries = new Map();
	const entry = (file) => {
		if (!entries.has(file)) entries.set(file, []);
		return entries.get(file);
	};
	let current;
	for (const line of content.split("\n")) {
		if (line.length === 0) continue;
		if (/^(No (files|matches) found|Found \d+( of \d+)? matches?)$/.test(line)) continue;
		if (line.startsWith("(") && line.endsWith(")")) continue;
		const row = /^Line (\d+): (.*)$/.exec(line);
		if (row !== null && current !== undefined) {
			entry(current).push({ line: Number(row[1]), text: row[2] });
			continue;
		}
		const ripgrep = /^(.+?):(\d+):(.*)$/.exec(line);
		if (ripgrep !== null && Number(ripgrep[2]) < 2 ** 31) {
			entry(ripgrep[1]).push({ line: Number(ripgrep[2]), text: ripgrep[3] });
			continue;
		}
		current = line;
		entry(current);
	}
	if (entries.size === 0 && !/^(No (files|matches) found)$/.test(content.trim()) && content.trim().length > 0) {
		return [{ file: fallbackPath || ".", matches: [{ line: 1, text: content }] }];
	}
	return [...entries].map(([file, matches]) => ({ file, matches }));
}

/** UTF-8 text, or undefined when the bytes are not text and must not be written as a string. */
function utf8Text(bytes) {
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return undefined;
	}
}

/** Text a native write can hand to DSH. Binary bytes have no text form. */
function nativeWriteText(exec) {
	if (typeof exec.fileText === "string" && exec.fileText.length > 0) return exec.fileText;
	if (exec.fileBytes instanceof Uint8Array) {
		if (exec.fileBytes.length === 0) return "";
		return utf8Text(exec.fileBytes);
	}
	return typeof exec.fileText === "string" ? exec.fileText : "";
}

function toolByName(tools, name) {
	const wanted = String(name).toLowerCase();
	return (tools ?? []).find((tool) => String(tool?.name ?? "").toLowerCase() === wanted);
}

/**
 * Parameter name this tool's schema actually declares.
 * An absent schema uses the first candidate, which is the DSH name in the mapping table.
 */
function acceptedName(tool, names) {
	const properties = tool?.parameters?.properties;
	if (properties === undefined || properties === null) return names[0];
	return names.find((name) => Object.hasOwn(properties, name));
}

/** `bash` on Unix and `pwsh` on Windows, falling back to whichever of the two is registered. */
function pickShellTool(tools) {
	const order = process.platform === "win32" ? ["pwsh", "bash"] : ["bash", "pwsh"];
	for (const name of order) {
		const tool = toolByName(tools, name);
		if (tool !== undefined) return tool;
	}
	return undefined;
}

/** Cursor's Glob: a grep exec with no pattern whose `glob` selects the files to list. */
function nativeGlobCall(exec, tools) {
	const tool = toolByName(tools, "glob");
	if (tool === undefined || typeof exec.glob !== "string" || exec.glob.length === 0) return undefined;
	const args = {};
	args[acceptedName(tool, ["pattern", "glob_pattern"]) ?? "pattern"] = exec.glob;
	if (typeof exec.path === "string" && exec.path.length > 0) {
		args[acceptedName(tool, ["path", "target_directory"]) ?? "path"] = exec.path;
	}
	return { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
}

/**
 * Translate one Cursor native exec into a DSH tool call.
 *
 * Fully and partly matched execs return a call when that tool is registered.
 * Delete, diagnostics, desktop, background shells, and a byte write that is
 * not text return undefined so the exec is rejected. A drawing's image write
 * is accepted earlier and never reaches here. Sandbox and approval stay on
 * the DSH tool that runs the call.
 * @param exec Decoded exec.
 * @param tools Tools registered for this step.
 * @param enabled Per-kind switches. Omitted, every kind stays on. A present map
 *   simulates a kind only when that key is true, so the master switch passes
 *   an all-false map rather than omitting it.
 * @returns {{ name: string, arguments: Record<string, unknown>, dropped?: string } | undefined}
 */
export function nativeToDshCall(exec, tools, enabled) {
	const available = tools ?? [];
	const allow = (kind) => enabled === undefined || enabled[kind] === true;
	switch (exec?.case) {
		case "readArgs": {
			if (!allow("nativeRead")) return undefined;
			const tool = toolByName(available, "read");
			if (tool === undefined) return undefined;
			const args = {};
			const notes = [];
			args[acceptedName(tool, ["file_path", "path"]) ?? "file_path"] = exec.path ?? "";
			// DSH counts lines from 1 and refuses anything below it. Cursor sends 0
			// for "from the start", so only a positive count carries a meaning.
			if (exec.offset < 0) notes.push("reading from the end of the file is not available, so the file is read from the start");
			if (exec.offset > 0) {
				const key = acceptedName(tool, ["offset"]);
				if (key !== undefined) args[key] = exec.offset;
				else notes.push("offset is not a parameter of this read tool");
			}
			if (exec.limit > 0) {
				const key = acceptedName(tool, ["limit"]);
				if (key !== undefined) args[key] = exec.limit;
				else notes.push("limit is not a parameter of this read tool");
			}
			const call = { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
			if (notes.length > 0) call.dropped = notes.join("; ");
			return call;
		}
		case "writeArgs": {
			if (!allow("nativeWrite")) return undefined;
			const tool = toolByName(available, "write");
			if (tool === undefined) return undefined;
			const content = nativeWriteText(exec);
			if (content === undefined) return undefined;
			const args = {};
			args[acceptedName(tool, ["file_path", "path"]) ?? "file_path"] = exec.path ?? "";
			args[acceptedName(tool, ["content", "contents", "file_text"]) ?? "content"] = content;
			return { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
		}
		case "grepArgs": {
			// Cursor lists files with the same exec, leaving the pattern empty and
			// naming the files in `glob`. DSH grep refuses an empty pattern.
			if (typeof exec.pattern !== "string" || exec.pattern.length === 0) {
				if (!allow("nativeList")) return undefined;
				return nativeGlobCall(exec, available);
			}
			if (!allow("nativeGrep")) return undefined;
			const tool = toolByName(available, "grep");
			if (tool === undefined) return undefined;
			const args = { pattern: exec.pattern };
			const notes = [];
			if (exec.contextLines > 0) notes.push("context lines are not available");
			if (exec.multiline === true) notes.push("multiline matching is not available");
			if (typeof exec.path === "string" && exec.path.length > 0) {
				args[acceptedName(tool, ["path"]) ?? "path"] = exec.path;
			}
			if (typeof exec.glob === "string" && exec.glob.length > 0) {
				const key = acceptedName(tool, ["include", "glob", "glob_pattern"]);
				if (key !== undefined) args[key] = exec.glob;
				else notes.push("include filter is not a parameter of this grep tool");
			}
			if (exec.headLimit !== undefined) {
				const key = acceptedName(tool, ["head_limit"]);
				if (key !== undefined) args[key] = exec.headLimit;
			}
			if (exec.caseInsensitive === true) {
				// ripgrep syntax, which DSH grep documents, carries the flag in the pattern.
				const key = acceptedName(tool, ["case_insensitive", "ignore_case"]);
				if (key !== undefined) args[key] = true;
				else args.pattern = `(?i)${exec.pattern}`;
			}
			const call = { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
			if (notes.length > 0) call.dropped = notes.join("; ");
			return call;
		}
		case "shellArgs":
		case "shellStreamArgs": {
			if (!allow("nativeShell")) return undefined;
			// Nothing here detaches a process. Handing the command to DSH would
			// run it in the foreground and hold the step until it times out.
			if (exec.isBackground === true) return undefined;
			const tool = pickShellTool(available);
			if (tool === undefined) return undefined;
			const args = { command: exec.command ?? "" };
			const notes = [];
			if (exec.case === "shellStreamArgs") notes.push("streamed input and output are not forwarded");
			if (typeof exec.workingDirectory === "string" && exec.workingDirectory.length > 0) {
				const key = acceptedName(tool, ["working_directory", "cwd", "workdir"]);
				if (key !== undefined) args[key] = exec.workingDirectory;
				else notes.push("working directory is not a parameter of this shell tool");
			}
			const call = { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
			if (notes.length > 0) call.dropped = notes.join("; ");
			return call;
		}
		case "lsArgs": {
			if (!allow("nativeList")) return undefined;
			const tool = toolByName(available, "glob");
			if (tool === undefined) return undefined;
			const args = {};
			args[acceptedName(tool, ["pattern", "glob_pattern"]) ?? "pattern"] = "*";
			if (typeof exec.path === "string" && exec.path.length > 0) {
				args[acceptedName(tool, ["path", "target_directory"]) ?? "path"] = exec.path;
			}
			const notes = ["directory metadata is omitted"];
			if (Array.isArray(exec.ignore) && exec.ignore.length > 0) notes.push("ignore globs are omitted");
			return {
				name: tool.name,
				arguments: normalizeTextToolArguments(tool, args),
				dropped: notes.join("; "),
			};
		}
		case "fetchArgs": {
			if (!allow("nativeFetch")) return undefined;
			const tool = toolByName(available, "web_fetch");
			if (tool === undefined) return undefined;
			const args = {};
			args[acceptedName(tool, ["url", "uri"]) ?? "url"] = exec.url ?? "";
			return { name: tool.name, arguments: normalizeTextToolArguments(tool, args) };
		}
		default:
			return undefined;
	}
}

/** Fields a parked native exec needs in order to encode Cursor's success or error. */
function rememberNativeExec(exec, toolCallId, translated) {
	const pending = {
		kind: "native",
		id: exec.id,
		execId: exec.execId,
		toolCallId,
		case: exec.case,
		path: exec.path ?? "",
		command: exec.command ?? "",
		workingDirectory: exec.workingDirectory ?? "",
		pattern: exec.pattern ?? "",
		outputMode: exec.outputMode ?? "",
		url: exec.url ?? "",
		note: translated.dropped ?? "",
	};
	if (exec.case === "writeArgs") {
		const content = String(translated.arguments.content ?? translated.arguments.contents ?? translated.arguments.file_text ?? "");
		pending.fileSize = Buffer.byteLength(content);
		pending.linesCreated = textLineCount(content);
	}
	return pending;
}

function nativeResultText(result) {
	const text = String(result?.content ?? "");
	if (text.length > 0) return text;
	return result?.isError === true ? "Tool failed" : "";
}

/** One numbered line of a DSH read display: `12: text`, including a blank line. */
const DSH_READ_LINE = /^(\d+): (.*)$/;
/** Footer after the whole file. The display drops the file's trailing newline. */
const DSH_READ_END = /^\(End of file - total \d+ lines\)$/;
/** Footer after an offset window. It is not part of the file. */
const DSH_READ_WINDOW = /^\(Showing lines \d+-\d+ of \d+\. Use offset=\d+ to continue\.\)$/;

/**
 * File text from a DSH read result.
 *
 * DSH read answers with a display document: a path tag, a `N: ` prefix on
 * every line, and an end or window footer. Cursor treats ReadResult content
 * as the file, and a later write stores that string. One matching layer is
 * removed. A body that already contains the same document keeps it, and text
 * that is not this document is returned unchanged. A complete file gains the
 * trailing newline the display drops. A window stays the selected lines,
 * without the footer.
 */
function unwrapDshFileRead(text) {
	const source = String(text ?? "");
	const match = /^<path>[\s\S]*?<\/path>\n<type>file<\/type>\n<content>\n([\s\S]*)\n<\/content>\s*$/.exec(source);
	if (match === null) return source;
	const lines = match[1].split("\n");
	const footer = lines.at(-1) ?? "";
	const complete = DSH_READ_END.test(footer);
	if (complete || DSH_READ_WINDOW.test(footer)) {
		lines.pop();
		if (lines.at(-1) === "") lines.pop();
	}
	const body = [];
	for (const line of lines) {
		const row = DSH_READ_LINE.exec(line);
		if (row === null) return source;
		body.push(row[2]);
	}
	if (body.length === 0) return "";
	const joined = body.join("\n");
	return complete ? `${joined}\n` : joined;
}

/**
 * Cursor replies for one parked native exec.
 * A streamed shell sends the output and then the exit event on field 14.
 * The exit event is what ends the wait; stdout alone does not.
 * @returns {Array<{ field: number, payload: Uint8Array }>}
 */
export function encodeNativeExecReplies(pending, result) {
	const text = nativeResultText(result);
	const failed = result?.isError === true;
	switch (pending?.case) {
		case "readArgs": {
			// What DSH read could not honor is said in the text, since Cursor's
			// ReadResult has no other place for it. The display envelope is removed
			// first, so a later write stores the file rather than the tool chrome.
			const body = failed ? text : unwrapDshFileRead(text);
			const shown = pending.note
				? `${body.endsWith("\n") ? body.slice(0, -1) : body}\n\n(Note: ${pending.note}.)`
				: body;
			return [{ field: 7, payload: failed ? encodeReadError(pending.path, text) : encodeReadSuccess(pending.path, shown) }];
		}
		case "lsArgs":
			return [{ field: 8, payload: failed ? encodeLsError(pending.path, text) : encodeLsSuccess(pending.path, text) }];
		case "grepArgs":
			return [{
				field: 5,
				payload: failed
					? encodeGrepError(text)
					: encodeGrepSuccess(pending.pattern, pending.path, pending.outputMode, text),
			}];
		case "writeArgs":
			return [{
				field: 3,
				payload: failed
					? encodeWriteError(pending.path, text)
					: encodeWriteSuccess(pending.path, pending.fileSize ?? 0, pending.linesCreated ?? 0),
			}];
		case "shellArgs":
			return [{
				field: 2,
				payload: failed
					? encodeShellFailure(pending.command, pending.workingDirectory, text)
					: encodeShellSuccess(pending.command, pending.workingDirectory, text),
			}];
		case "shellStreamArgs": {
			const frames = [];
			if (text.length > 0) {
				frames.push({
					field: 14,
					payload: failed ? encodeShellStreamStderr(text) : encodeShellStreamStdout(text),
				});
			}
			frames.push({ field: 14, payload: encodeShellStreamExit(failed ? 1 : 0, pending.workingDirectory) });
			return frames;
		}
		case "fetchArgs":
			return [{ field: 20, payload: failed ? encodeFetchError(pending.url, text) : encodeFetchSuccess(pending.url, text) }];
		default: {
			const reply = rejectionFor(pending ?? {});
			return reply === undefined ? [] : [reply];
		}
	}
}

/** One pending exec's write-back, native field or MCP result. */
function repliesForPending(pending, result, images) {
	if (pending?.kind === "native") return encodeNativeExecReplies(pending, result);
	return [{ field: 11, payload: encodeMcpResult({ content: result.content, isError: result.isError, images }) }];
}

/**
 * Build the exec-client reply for a native Cursor tool we reject.
 *
 * `ExecClientMessage` numbers its result variants exactly like
 * `ExecServerMessage` numbers its exec variants, which is what lets an exec
 * this build cannot name still be answered: reply on the exec's own field.
 * Every unanswered exec leaves the server waiting for its result, and that
 * wait is what the user sees as a turn that ends right after the model says
 * what it is about to do — the progress watchdog aborts the step and only the
 * preamble text survives.
 */

/** The general decline, naming one registered tool as that namespace's MCP tool. */
function useInstead(name) {
	return declineReasonText(`Use ${mcpTool(name)} instead.`);
}

/**
 * The guided reason for one native exec, when a registered DSH tool can be named.
 * Delete, diagnostics, desktop control, stdin, MCP resources, and unknown execs
 * have no counterpart, so they stay on the general reason.
 * @returns {string | undefined}
 */
function guidedDecline(exec, tools) {
	const available = tools ?? [];
	const named = (name) => toolByName(available, name)?.name;
	switch (exec?.case) {
		case "readArgs": {
			const name = named("read");
			return name === undefined ? undefined : useInstead(name);
		}
		case "grepArgs": {
			const name = named("grep");
			return name === undefined ? undefined : useInstead(name);
		}
		case "lsArgs": {
			const name = named("glob");
			return name === undefined ? undefined : useInstead(name);
		}
		case "fetchArgs": {
			const name = named("web_fetch");
			return name === undefined ? undefined : useInstead(name);
		}
		case "shellArgs":
		case "shellStreamArgs": {
			const tool = pickShellTool(available);
			return tool === undefined ? undefined : useInstead(tool.name);
		}
		case "backgroundShellSpawnArgs": {
			const tool = pickShellTool(available);
			if (tool === undefined) return undefined;
			return declineReasonText(`Use ${mcpTool(tool.name)} instead. It runs in the foreground until the command exits.`);
		}
		case "writeArgs": {
			const write = named("write");
			const edit = named("edit");
			if (write !== undefined && edit !== undefined) {
				return declineReasonText(`Use ${mcpTool(edit)} for changes to an existing file, and ${mcpTool(write)} to create a file.`);
			}
			if (edit !== undefined) return declineReasonText(`Use ${mcpTool(edit)} for changes to an existing file.`);
			if (write !== undefined) return useInstead(write);
			return undefined;
		}
		default:
			return undefined;
	}
}

/** Reason text for a declined native exec. Guidance is opt-in and never invents a tool name. */
function declineReason(exec, options = {}) {
	if (options.guide !== true) return TOOL_REJECT_REASON;
	return guidedDecline(exec, options.tools) ?? TOOL_REJECT_REASON;
}

/**
 * @param exec Decoded exec, or a parked native exec with the same `case`.
 * @param options.tools Tools registered for this step. Used only when `guide` is set.
 * @param options.guide Name the registered counterpart as that namespace's MCP tool, and say native tools will not work from now on.
 */
export function rejectionFor(exec, options = {}) {
	const reason = declineReason(exec, options);
	switch (exec.case) {
		case "readArgs":
			return { field: 7, payload: encodeReadRejected(exec.path, reason) };
		case "lsArgs":
			return { field: 8, payload: encodeLsRejected(exec.path, reason) };
		case "grepArgs":
			return { field: 5, payload: encodeGrepError(reason) };
		case "writeArgs":
			return { field: 3, payload: encodeWriteRejected(exec.path, reason) };
		case "deleteArgs":
			return { field: 4, payload: encodeDeleteRejected(exec.path, reason) };
		case "shellArgs":
			// Non-streaming shell exec replies with ShellResult (field 2).
			return { field: 2, payload: encodeShellRejectedResult(exec.command, exec.workingDirectory, reason) };
		case "shellStreamArgs":
			// Streaming shell exec replies with ShellStream (field 14); a
			// ShellResult here leaves the server waiting for the stream.
			return { field: 14, payload: encodeShellStreamRejected(exec.command, exec.workingDirectory, reason) };
		case "backgroundShellSpawnArgs":
			return { field: 16, payload: encodeBackgroundShellRejectedResult(exec.command, exec.workingDirectory, reason) };
		case "fetchArgs":
			return { field: 20, payload: encodeFetchError(exec.url, reason) };
		case "writeShellStdinArgs":
			return { field: 23, payload: encodeWriteShellStdinError(reason) };
		case "diagnosticsArgs":
			return { field: 9, payload: encodeDiagnosticsResult() };
		case "recordScreenArgs":
			return { field: 21, payload: encodeMcpError("Screen recording is not available") };
		case "computerUseArgs":
			return { field: 22, payload: encodeMcpError("Computer use is not available") };
		case "listMcpResourcesExecArgs":
			return { field: 17, payload: encodeMcpError("MCP resources are not available") };
		case "readMcpResourceExecArgs":
			return { field: 18, payload: encodeMcpError("MCP resources are not available") };
		case "unknown": {
			// Cursor adds exec variants without notice (field 36 appeared this
			// cycle). Answer on the exec's own field with the generic error
			// shape, so the model learns the tool is unavailable and falls back
			// to the MCP tools; live probing shows every coherent reply resumes
			// the run while silence stalls it.
			if (typeof exec.field !== "number") return undefined;
			return { field: exec.field, payload: encodeMcpError(TOOL_REJECT_REASON) };
		}
		default:
			return undefined;
	}
}
//#endregion

//#region apply
export function apply(ctx, config = {}) {
	// DSH 0.1.7 composes a plugin's settings section from its own Config, so
	// there is no section to register: the entry id is the namespace, the
	// `.volatile()` fields above are the editable surface, and `config` holds
	// live references rather than a snapshot. All that is left to state is the
	// page policy — this plugin ships its own Settings → Cursor panel, so the
	// generated form stays off.
	//
	// `configure` replaced `installSection`, which took a namespace, a schema,
	// and a `setSource` callback to track edits. A DSH build without it (the
	// 0.1.5 stable line) keeps the Cursor provider and loses only the settings
	// page, rather than failing the whole entry at boot the way an unguarded
	// call to a removed method does.
	ctx.inject(["settings"], (settingsCtx) => {
		settingsCtx.effect(() => {
			const settings = settingsCtx.settings;
			if (typeof settings.configure !== "function") return undefined;
			return settings.configure({ auto: false }, ctx.fiber);
		});
	});
	const readSettings = () => resolveCursorSettings(config);
	const store = new CursorCredentialStore(ctx.credentials, CREDENTIAL_REF);
	const auth = new CursorAuthService(store, { logger: ctx.logger });
	const adapter = new CursorAdapter({ auth, settings: readSettings, resolveAttachments: () => ctx.get("attachments"), resolveSessions: () => ctx.get("sessions"), logger: ctx.logger });
	// Unified-panel controls: hide models and disable the provider from the shared
	// subscriptions-lite settings, without changing Cursor's own settings page.
	const baseListModels = adapter.listModels.bind(adapter);
	adapter.listModels = async (provider) => {
		const { enabled, hidden } = providerSettings("cursor");
		if (!enabled) return [];
		const models = await baseListModels(provider);
		const hide = new Set(hidden);
		return models.filter((model) => !hide.has(model.id));
	};
	const baseStream = adapter.stream.bind(adapter);
	adapter.stream = async function* (options) {
		if (!providerSettings("cursor").enabled) throw new LlmError("Cursor is disabled in Subscriptions settings", "AUTH");
		yield* baseStream(options);
	};
	// The host keeps the model list handed to it at registration, so a catalog
	// change only reaches the picker when the adapter is registered again.
	let release = ctx.llm.registerAdapter([PROVIDER], adapter);
	let publishedIds = "";
	const publish = (ids) => {
		const snapshot = ids.join(",");
		if (snapshot === publishedIds) return;
		publishedIds = snapshot;
		try { release?.(); } catch {}
		release = ctx.llm.registerAdapter([PROVIDER], adapter);
	};
	// Publishing is a settings concern: a checkbox change re-registers the
	// adapter from the cached catalog without going upstream.
	const controller = {
		republish: () => {
			try { release?.(); } catch {}
			release = ctx.llm.registerAdapter([PROVIDER], adapter);
		},
	};
	controllers.cursor = controller;
	ctx.effect(() => () => {
		if (controllers.cursor === controller) delete controllers.cursor;
	});
	const removeRefresher = addRefresher("cursor", async () => {
		const status = await auth.status();
		const models = await adapter.listModelsForRpc({ force: true }).catch(() => []);
		const ids = models.map((model) => model.id);
		const next = { signedIn: Boolean(status.authenticated), models: ids };
		setRuntime("cursor", next);
		return next;
	});
	ctx.effect(() => () => {
		removeRefresher();
		try { release?.(); } catch {}
	});
	void auth.status().then((status) => setRuntime("cursor", { signedIn: Boolean(status.authenticated) })).catch(() => {});
	const usageReader = new CursorUsageReader(auth, { logger: ctx.logger });

	const coordinator = new CursorLoginCoordinator(auth, { logger: ctx.logger });
	const handler = createCursorRpcHandler(coordinator, {
		openExternal: openCursorAuthUrl,
		usageReader,
		modelsProvider: adapter,
	});
	// Mount the loopback account channel through Connection. `rpc.handle`
	// registers the channel on the Context that reads the Connection service,
	// but resolves that Context's `webServer` through the providing plugin's own
	// scope, so it only works while the Connection plugin itself declares
	// `webServer`. @deepseek-ai/dsh-client-connection 0.1.5-rc.1 declares
	// `credentials` alone and mounts `/api` from a nested `webServer` Context, so
	// `rpc.handle` fails the entire plugin tree with
	// `cannot get property "webServer" without inject`. Calling the same registry
	// method Connection uses internally with an explicit owner Context that
	// declares `webServer` reuses Connection's envelope, trust fence, and browser
	// authentication, and keeps the route on this plugin's fiber. Fall back to
	// the public `rpc.handle` if that registry method ever disappears.
	//
	// The route-options argument is version-dependent. 0.1.x declared
	// `register(owner, channel, handler, options)` and
	// `handle(channel, handler, options)`, where `{ authority: "loopback" }`
	// pinned the channel to the loopback authority even on a deployment that
	// serves other channels from `trustedHosts`. 0.2.0-rc.2 dropped the
	// parameter: `register(owner, channel, handler)` and
	// `handle(channel, handler)` fence every channel through one service-level
	// check (loopback or a configured trusted authority, then browser
	// authentication), so there is no per-route pin left to state and a fourth
	// argument would be silently ignored. Pass the option only to a build that
	// still declares it, so the older line keeps its narrower fence instead of
	// drifting on an argument nobody reads.
	ctx.inject(["connection", "webServer"], (webCtx) => {
		const connection = webCtx.connection;
		webCtx.effect(() => {
			if (typeof connection.register === "function") {
				const routeOptions = connection.register.length >= 4 ? [LOOPBACK_RPC] : [];
				return connection.register(webCtx, CHANNEL, handler, ...routeOptions);
			}
			const routeOptions = connection.rpc.handle.length >= 3 ? [LOOPBACK_RPC] : [];
			return connection.rpc.handle(CHANNEL, handler, ...routeOptions);
		}, "cursor-subscription: loopback account RPC");
	});
}
//#endregion
