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

// Security design 4.1, the send lines of the session column: a session sends as itself, names the turn it steers, and
// its reply to a delivery its run consumed resolves only to that sender, the grant widening only a scope refusal.
describe("a session root sends as itself (security design 4.1)", () => {
  const sentBy =
    (principals: string[]): SetupOptions["wrapStore"] =>
    (store) =>
      new Proxy(store, {
        get: (target, key, receiver) =>
          key === "enqueue"
            ? async (request: Parameters<GatewayStore["enqueue"]>[0]) => {
                principals.push(request.sender_principal)
                return await target.enqueue(request)
              }
            : (Reflect.get(target, key, receiver) as GatewayStore[keyof GatewayStore]),
      })
  const replyingTo = (sender: { readonly session_id: string; readonly name?: string }): SetupOptions["caller"] => ({
    callerReplyTargets: () => [sender.session_id],
    callerReplySenders: () => [sender],
  })

  test("#given a session principal #when threads.send delivers #then the delivery's sender is the session, where a script's is cli", async () => {
    const input = { thread: "t-3", message: "hi", all_scope: true }
    const principals: string[] = []
    const { answer } = await call("threads.send", input, SESSION, [], { wrapStore: sentBy(principals) })
    expect(answer).toMatchObject({ kind: "ok", thread: "t-3" })
    await call("threads.send", input, SCRIPT, [], { wrapStore: sentBy(principals) })
    expect(principals).toEqual(["session:t-1", "cli:501"])
  })

  test("#given a thread outside the session's workspace #when it is not a reply #then the send is refused for scope, and as a reply to that sender it is delivered", async () => {
    const input = { thread: "t-3", message: "hi" }
    const plain = await call("threads.send", input)
    expect(code(plain.answer)).toBe("scope_denied")
    expect(ran(plain.calls, "store", "insert_delivery")).toEqual([])
    const reply = await call("threads.send", input, SESSION, [], { caller: replyingTo({ session_id: "t-3" }) })
    expect(reply.answer).toMatchObject({ kind: "ok", thread: "t-3" })
  })

  test("#given a reply approved by the sender's stated name #when it is sent #then it reaches that sender, and the name of another thread is not widened", async () => {
    const caller = replyingTo({ session_id: "t-3", name: "lane t-3" })
    const pinned = await call("threads.send", { thread: "lane t-3", message: "hi" }, SESSION, [], { caller })
    expect(pinned.answer).toMatchObject({ kind: "ok", thread: "t-3" })
    const other = await call("threads.send", { thread: "lane t-3", message: "hi" })
    expect(code(other.answer)).toBe("scope_denied")
  })

  test("#given a session principal #when it steers without naming the turn #then the send is refused before any delivery", async () => {
    const { answer, calls } = await call("threads.send", {
      thread: "t-3",
      message: "hi",
      delivery: "steer",
      all_scope: true,
    })
    expect(code(answer)).toBe("invalid_arguments")
    expect(ran(calls, "store", "insert_delivery")).toEqual([])
  })

  test("#given a session principal #when threads.sendAndFollow sends #then its stream opens with the send's receipt", async () => {
    const { answer } = await firstEvent("threads.sendAndFollow", { thread: "t-1", message: "hi" })
    expect(answer).toMatchObject({ kind: "event", event: { kind: "receipt" } })
  })
})

// Security design 4.1, "Create or open a thread": a session keeps or narrows its own approval mode; wider is
// scope_denied (permission_preset_wider); a session not told its mode passes only ask.
describe("a session root creates threads in its own mode or a narrower one (security design 4.1)", () => {
  const inMode = (mode: string) => [{ port: "session", state: { mode } }]
  const reason = (answer: unknown): unknown =>
    Reflect.get(Object(Reflect.get(Object(Reflect.get(Object(answer), "error")), "details")), "reason")

  test("#given a session in workspace mode #when it creates in full-access #then the create is refused as wider and nothing is opened", async () => {
    const { answer, calls } = await call(
      "threads.create",
      { name: "x", permission_preset: "full-access" },
      SESSION,
      inMode("workspace"),
    )
    expect(code(answer)).toBe("scope_denied")
    expect(reason(answer)).toBe("permission_preset_wider")
    expect(ran(calls, "host", "open_session")).toEqual([])
  })

  test("#given a session in workspace mode #when it creates in read-only #then the mode check lets it through", async () => {
    const { answer } = await call(
      "threads.create",
      { name: "x", permission_preset: "read-only" },
      SESSION,
      inMode("workspace"),
    )
    expect(code(answer)).not.toBe("scope_denied")
    expect(code(answer)).not.toBe("not_implemented")
  })

  test("#given a session not told its mode #when it creates in read-only #then only ask would pass, so it is refused as wider", async () => {
    const { answer } = await call("threads.create", { name: "x", permission_preset: "read-only" })
    expect(code(answer)).toBe("scope_denied")
    expect(reason(answer)).toBe("permission_preset_wider")
  })
})

// Security design 4.1, "Interrupt, close, set model, set reasoning, rename, archive, handoff" (and resume, retract, and
// threads.aliases.set of 4.6): a session controls any thread it can address, `self` among them; fuzzy matching is its
// handoff's alone; close with mine closes only a thread it opened.
describe("a session root controls threads as itself (security design 4.1)", () => {
  const openedBy = (creator: string): SetupOptions => ({
    wrapStore: (store) =>
      new Proxy(store, {
        get: (target, key, receiver) =>
          key === "threadOpener"
            ? async () => ({ creator_durable_id: creator })
            : (Reflect.get(target, key, receiver) as GatewayStore[keyof GatewayStore]),
      }),
  })

  test("#given a session principal #when rename and aliases.set name no thread #then each acts on the session's own thread, where a script is refused", async () => {
    const renamed = await call("threads.rename", { name: "review" })
    expect(renamed.answer).toMatchObject({ kind: "ok", thread: "t-1", name: "review" })
    const aliased = await call("threads.aliases.set", { alias: "rev" })
    expect(aliased.answer).toMatchObject({ kind: "ok", thread: "t-1", alias: "rev" })
    expect(code((await call("threads.rename", { name: "review" }, SCRIPT)).answer)).toBe("caller_context_missing")
  })

  test("#given a session principal #when it interrupts, sets reasoning on, resumes and retracts on another thread #then each reaches that thread as a script's does", async () => {
    const interrupted = await call("threads.interrupt", { thread: "t-1" })
    expect(ran(interrupted.calls, "host", "abort")).toEqual([expect.objectContaining({ args: { thread: "t-1" } })])
    const reasoned = await call("threads.setReasoning", { thread: "t-1", level: "high" })
    expect(reasoned.answer).toMatchObject({ kind: "ok", thread: "t-1", level: "high" })
    const resumed = await call("threads.resume", { thread: "t-3", all_scope: true })
    expect(resumed.answer).toMatchObject({ kind: "ok", thread: "t-3", resumed: true })
    const retracted = await call("threads.retract", { thread: "t-1", turn_id: "1" })
    expect(retracted.answer).toEqual((await call("threads.retract", { thread: "t-1", turn_id: "1" }, SCRIPT)).answer)
  })

  test("#given a session principal #when it resumes its own thread #then the resume is refused as a loop, its caller being the session", async () => {
    const { answer, calls } = await call("threads.resume", { thread: "t-1" })
    expect(code(answer)).toBe("loop_detected")
    expect(ran(calls, "host", "resume_session")).toEqual([])
  })

  test("#given a near name #when a session hands off with match fuzzy #then it reaches the closest thread, where a script's handoff is exact", async () => {
    const input = { thread: "lane t", message: "take over", match: "fuzzy" }
    const { answer, calls } = await call("threads.handoff", input)
    expect(answer).toMatchObject({ kind: "ok", thread: "t-2" })
    expect(ran(calls, "remote", "sessions.send")).toEqual([expect.objectContaining({ args: { thread: "studio/t-2" } })])
    expect(code((await call("threads.handoff", input, SCRIPT)).answer)).toBe("not_found")
  })

  test("#given close with mine #when the session did not open the thread #then it is refused not_creator, and a thread it opened goes on to the close", async () => {
    const input = { thread: "t-3", all_scope: true, mine: true }
    const other = await call("threads.close", input, SESSION, [], openedBy("t-9"))
    expect(code(other.answer)).toBe("not_creator")
    const own = await call("threads.close", input, SESSION, [], openedBy("t-1"))
    expect(code(own.answer)).not.toBe("not_creator")
    expect(code(own.answer)).not.toBe("not_implemented")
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
