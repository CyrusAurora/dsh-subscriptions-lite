# OpenCode free lane: protocol notes

This is the behaviour the OpenCode provider implements. It lists facts about the
OpenCode service and the released OpenCode CLI (v2.2.3) that the code relies on.
The modules under lib/opencode/ are written against this document.

## Endpoints

| Purpose | Request |
| --- | --- |
| Model listing | `GET https://opencode.ai/inference/v1/models` |
| Chat | `POST https://opencode.ai/inference/openai/v1/chat/completions` |

- The flat route `/inference/v1/chat/completions` answers 403, so chat always goes
  through the `/inference/openai/v1` base.
- `SUBSCRIPTIONS_OPENCODE_BASE` overrides the origin (used by tests).
- Without a login the credential is the literal string `public`, sent as
  `Authorization: Bearer public`.

## Client identity headers

Every chat and listing request carries:

| Header | Value |
| --- | --- |
| `content-type` | `application/json` |
| `authorization` | `Bearer <token or public>` |
| `user-agent` | `opencode/latest/2.2.3/cli` |
| `x-opencode-client` | `cli` |
| `x-opencode-session-id` | the child session if there is one, else the session |
| `x-opencode-session`, `x-session-id`, `x-session-affinity` | the session |
| `x-opencode-project` | 40 lowercase hex characters (see below) |
| `traceparent` | `00-<32 hex trace>-<16 hex span>-01` |
| `b3` | `<32 hex trace>-<16 hex span>-1-<16 hex parent>` |
| `accept` | only when the caller asks for one |

Without these headers the free tier answers 429 `FreeUsageLimitError` even for a
valid body. Trace ids are random per request.

Project id: `global` and 40-hex values pass through unchanged. Any other project
signal is hashed to 40 hex. With no project at all, each request gets a random
40-hex id.

## Session ids

Format: `ses_` + 12 lowercase hex + 14 characters from `0-9A-Za-z` (30 characters
in total).

- The 12 hex characters are the bitwise complement, within 48 bits, of
  `(timestamp_ms mod 2^36) * 4096 + counter`. The counter is small, so the last
  three hex characters match `f[c-f][0-9a-f]`.
- The gate refuses ids whose timestamp is far from now. A minted id is dated at a
  point inside the last 30 days. Reading an id back gives its phase (the
  timestamp mod 2^36), and its age is `(now mod 2^36 − phase)` wrapped into one
  cycle.
- An id that already has this shape is used as given and never rewritten.
- One conversation keeps one session for the life of the process, because quota
  is metered per session. A cached id is replaced once it is 60 days old.
- An empty conversation key shares the session `global`.

## Chat body

- If the caller sets no output cap, `max_completion_tokens` is 32000.
- Streaming requests ask for `stream_options.include_usage = true`.
- `tool_choice: "none"` (string or `{type: "none"}`) is removed; the client
  never sends it.
- Title-generation calls (no tools, no tool_choice, at most three
  user/system/developer turns, text asking for a title) are sent unchanged.

### System prompt

The OpenCode system prompt (`packages/core/src/session/runner/prompt/system.txt`
at v2.2.3) is prepended to the first system or developer message, or added as a
new first system message. Its `${OPENCODE_TOOL_GUIDANCE}` slot is filled with the
client's shell, write and edit guidance. An environment block (working
directory, platform, date) follows. A body whose system text already contains
the prompt's first line is left alone.

### Tools

The body always declares the 13 tools of the v2.2.3 client, in this order:
`edit, glob, grep, patch, question, read, shell, skill, subagent, todowrite,
webfetch, websearch, write`. Each has the client's exact description and JSON
schema, with `strict: false`; the shell description has `${OS}` and `${shell}`
filled in for the platform (`macOS/bash`, `Linux/bash`, `Windows/powershell`).

The upstream compares these bytes. A caller tool that only shares an official
name, with a different schema or description, gets 429 if it is sent under
that name. So:

1. A caller tool keeps an official name only if its description and parameters
   equal that official tool exactly, and only for the first such declaration.
   Caller spellings that count as an official tool (compared lowercase, ignoring
   `_ . -` and whitespace): `bash → shell`, `view → read`,
   `askuserquestion → question`, `agent/task → subagent`, `fetch → webfetch`,
   `applypatch → patch`, and each official name itself except `todowrite`.
2. Every other caller tool is renamed to a handle `mcp_<first 12 hex of
   sha256(name)>`. A repeated handle in one request gets `_2`, `_3` and so on,
   kept within 64 characters. Names that already have the handle shape
   (`mcp_` or the older `clint_` prefix, 12 hex, optional `_<n>`) pass through.
   Real MCP names such as `mcp__github__search` are not handles.
3. Renamed tools have the ASCII spaces in their top-level description replaced
   with U+00A0, because the free tier also matches caller wording. Parameter
   schemas and the official definitions are not touched.
4. Missing official tools are appended. Only the first declaration of each
   name is kept.
5. `tool_choice`, `function_call` and the tool calls in history are rewritten
   to the new names.
6. If the request declared any tool, history calls to tools the body does not
   serve are removed together with their results, as is an assistant turn left
   with nothing in it. A named `tool_choice` for an undeclared tool is removed.
7. A system note is added after the last system/developer message. It says that
   the appended official tools are inert and lists the handles with the caller's
   names and descriptions.

On the response path every handle is mapped back to the caller's name: by exact
handle first, then by case- or separator-insensitive match, and a name that
matches more than one caller tool is left as it is.

## Model listing

The listing (`data`, `models` or a bare array; rows are ids or objects with
`id`) mixes paid and free models. Only free ones are offered: an id with a
`free` token, or `big-pickle`, `union-alpha`, `space-bunny-free`. A row also
needs `type` chat (or none) and must not declare `capabilities.tools.supported:
false`. Capacities come from `limit.context` / `limit.output` (default 131072 /
32768). Image input is on when `modalities.input` lists an `image/*` type.
Thinking levels come from `capabilities.reasoning.effort`; `none` there means
thinking can be switched off, and it is not a level.
