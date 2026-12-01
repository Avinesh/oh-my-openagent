import { describe, expect, test } from "bun:test"

import type { ObservedCall, TableScenario } from "../../../../../../script/sdk-parity/expectation"
import { scenarioSetup } from "../../../../../../script/sdk-parity/fakes/setup"

// Security design 4.1, the session column (#14954, slice T2): a root built for a session serves the thread cells the
// design allows a session, through the members a script's root uses, acting as that session. The session is t-1, a
// thread the fake host holds, so `self` names a thread this device holds.
const SESSION = { kind: "session", session_id: "t-1" } as const
const SCRIPT = { kind: "script", uid: 501 } as const

type Answered = { readonly answer: unknown; readonly calls: readonly ObservedCall[] }

async function call(row: string, input: object, principal: object = SESSION, given: object[] = []): Promise<Answered> {
  const scenario = {
    id: `session/${row}`,
    row,
    kind: "effect",
    input,
    expect: [],
    target: "this_device",
    given,
    principal,
  } as unknown as TableScenario
  const { root, calls } = scenarioSetup(scenario)
  const path = row.split(".")
  const member = path.pop() as string
  const owner = path.reduce((node: unknown, key) => Reflect.get(Object(node), key), root)
  const fn = Reflect.get(Object(owner), member) as (input: object) => unknown
  const answer = await fn.call(owner, input)
  return { answer, calls: calls() }
}

async function firstEvent(row: string, input: object, principal: object = SESSION): Promise<Answered> {
  const { answer, calls } = await call(row, input, principal)
  const iterator = (answer as AsyncIterable<unknown>)[Symbol.asyncIterator]()
  const first = await iterator.next()
  await iterator.return?.()
  return { answer: first.value, calls }
}

const code = (answer: unknown): unknown => Reflect.get(Object(Reflect.get(Object(answer), "error")), "code")
const ran = (calls: readonly ObservedCall[], port: string, op: string) =>
  calls.filter((entry) => entry.port === port && entry.op === op)

describe("a session root reads threads (security design 4.1: list, read, entries, get, wait, follow)", () => {
  test("#given a session principal #when threads.list runs #then it lists this workspace's threads as a script's list does", async () => {
    const { answer, calls } = await call("threads.list", {})
    expect(code(answer)).toBeUndefined()
    expect(answer).toMatchObject({ kind: "ok" })
    expect(ran(calls, "host", "list_sessions").length).toBeGreaterThan(0)
  })

  test("#given a session principal #when threads.read names a thread #then it reads that thread", async () => {
    const { answer, calls } = await call("threads.read", { thread: "t-3", all_scope: true })
    expect(answer).toMatchObject({ kind: "ok", thread: "t-3" })
    expect(ran(calls, "host", "get_messages")).toEqual([expect.objectContaining({ args: { thread: "t-3" } })])
  })

  test("#given a session principal #when threads.read names self #then it reads the session's own thread, where a script is refused", async () => {
    const own = await call("threads.read", { thread: "self" })
    expect(own.answer).toMatchObject({ kind: "ok", thread: "t-1" })
    const scripted = await call("threads.read", { thread: "self" }, SCRIPT)
    expect(code(scripted.answer)).toBe("caller_context_missing")
  })

  test("#given a session principal #when threads.follow names a thread on this device #then it follows it through the host", async () => {
    const { answer, calls } = await firstEvent("threads.follow", { thread: "t-1" })
    expect(Reflect.get(Object(answer), "kind")).not.toBe("end")
    expect(ran(calls, "host", "subscribe")).toEqual([expect.objectContaining({ args: { thread: "t-1" } })])
  })
})
