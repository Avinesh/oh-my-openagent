import { describe, expect, test } from "bun:test"

import type { ObservedCall, TableScenario } from "../../../../../../script/sdk-parity/expectation"
import { scenarioSetup, type SetupOptions } from "../../../../../../script/sdk-parity/fakes/setup"
import type { GatewayStore } from "../../thread/gateway/store"

// Security design 4.1, the session column (#14954, slice T2): a root built for a session serves the thread cells the
// design allows a session, through the members a script's root uses, acting as that session. The session is t-1, a
// thread the fake host holds, so `self` names a thread this device holds.
const SESSION = { kind: "session", session_id: "t-1" } as const
const SCRIPT = { kind: "script", uid: 501 } as const

type Answered = { readonly answer: unknown; readonly calls: readonly ObservedCall[] }

async function call(
  row: string,
  input: object,
  principal: object = SESSION,
  given: object[] = [],
  options: SetupOptions = {},
): Promise<Answered> {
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
  const { root, calls } = scenarioSetup(scenario, options)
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

  // The fake host cannot report a turn's end (no wait_idle fake), so the session's wait answers what a script's does there.
  test("#given a session principal #when threads.readAfterWait names a thread #then it reaches the host and answers as a script's wait does", async () => {
    const input = { thread: "t-1", wait_ms: 5000 }
    const own = await call("threads.readAfterWait", input)
    const scripted = await call("threads.readAfterWait", input, SCRIPT)
    expect(code(own.answer)).not.toBe("not_implemented")
    expect(own.answer).toEqual(scripted.answer)
    expect(ran(own.calls, "host", "list_sessions").length).toBeGreaterThan(0)
  })
})

// Security design 4.1, "Read a delivery receipt": own deliveries only. The store keys a delivery by its sender
// principal, so the principal a receipt read asks under decides whose deliveries it can see.
describe("a session root reads its own delivery receipts only (security design 4.1)", () => {
  const asked = (principals: string[]): SetupOptions => ({
    wrapStore: (store) =>
      new Proxy(store, {
        get: (target, key, receiver) => {
          if (key === "remoteReceipt")
            return async (request: { readonly principal: string }) => {
              principals.push(request.principal)
              return null
            }
          if (key === "receiptOutcome")
            return async (request: { readonly principal: string }) => {
              principals.push(request.principal)
              return { kind: "pending" }
            }
          return Reflect.get(target, key, receiver) as GatewayStore[keyof GatewayStore]
        },
      }),
  })

  test("#given a session principal #when threads.receipt reads a delivery #then the store is asked under the session's own principal, never the script's", async () => {
    const principals: string[] = []
    const input = { thread: "t-1", delivery_id: "d1" }
    const { answer } = await call("threads.receipt", input, SESSION, [], asked(principals))
    expect(answer).toMatchObject({ kind: "ok", thread: "t-1", delivery_id: "d1" })
    expect(principals).toEqual(["session:t-1", "session:t-1"])
    const scripted: string[] = []
    await call("threads.receipt", input, SCRIPT, [], asked(scripted))
    expect(scripted).toEqual(["session:person:501", "cli:501"])
  })
})
