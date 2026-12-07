// Calling a tool as the mod, with a time limit, and reading what came back:
// shared by both routes to the artifact store (artifact-store.ts, the
// built-in tools; artifact-mcp.ts, the claude-artifacts MCP server's).

import type { EngineInterface } from 'claude-code'

/** How long one tool call may take before the caller stops waiting for it. */
export const CALL_MS = 5_000

/** A reply, read: what the caller can act on. */
export type Reply =
  | { kind: 'ok'; text: string }
  /** The tool ran and reported an error; `text` says which. */
  | { kind: 'error'; text: string }
  /** A local mod's write: "needs a person's approval, and a mod's own call can't ask for it". */
  | { kind: 'needs-person'; text: string }
  /** Any other deny: refused for this call only. */
  | { kind: 'denied'; text: string }
  /**
   * No answer in time, the tool missing, or a reply of no known shape.
   * `thrown`: the engine rejected the call itself, as it does for a tool
   * that is not in the session.
   */
  | { kind: 'unavailable'; why: string; thrown?: true }

const NEEDS_PERSON = /needs a person's approval/i

/** Waits for `work` at most `ms`, on the engine's clock; the wait never outlives the call. */
export async function withDeadline<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T | 'timeout'> {
  const stop = new AbortController()
  try {
    return await Promise.race([
      work,
      $.clock.sleep(ms, { signal: stop.signal }).then(
        () => 'timeout' as const,
        () => 'timeout' as const,
      ),
    ])
  } finally {
    stop.abort()
  }
}

type LooseCall = (input: Record<string, unknown> & { tool: string }) => Promise<{
  deny?: string
  isError?: true
  text?: string
  result?: unknown
}>

/** Calls a tool as the mod, with a time limit (`CALL_MS` unless told). Never throws. */
export async function callTool($: EngineInterface, input: Record<string, unknown> & { tool: string }, ms = CALL_MS): Promise<Reply> {
  let ran: Awaited<ReturnType<LooseCall>> | 'timeout'
  try {
    ran = await withDeadline($, ($.tool.call as unknown as LooseCall)(input), ms)
  } catch (error) {
    return { kind: 'unavailable', why: String(error), thrown: true }
  }
  if (ran === 'timeout') return { kind: 'unavailable', why: `no answer within ${ms} ms` }
  if (typeof ran.deny === 'string') {
    return NEEDS_PERSON.test(ran.deny) ? { kind: 'needs-person', text: ran.deny } : { kind: 'denied', text: ran.deny }
  }
  const text = typeof ran.text === 'string' ? ran.text : typeof ran.result === 'string' ? ran.result : undefined
  if (text === undefined) return { kind: 'unavailable', why: 'the reply carried no text' }
  return ran.isError === true ? { kind: 'error', text } : { kind: 'ok', text }
}
