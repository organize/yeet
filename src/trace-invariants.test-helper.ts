import assert from 'node:assert/strict'

import type { TraceEvent, TraceSnapshot } from './diagnostics.ts'

// Replay a complete recording as an independent ownership model. Call only
// after the scenario has joined all of its children, including nested scopes.
export function assertTraceLifetimes(snapshot: TraceSnapshot): void {
  const { events, pending, dropped } = snapshot
  assert.equal(dropped, 0)
  assert.deepEqual(pending, [])
  const active = new Map<
    number,
    {
      start: TraceEvent
      children: number
      closing: boolean
      cancelled: boolean
    }
  >()
  const released = new Set<number>()
  let at = 0
  for (const [index, event] of events.entries()) {
    const { id, operation, parent, phase, cause } = event
    assert.equal(id, index + 1)
    assert.ok(event.at >= at && event.at <= snapshot.at)
    at = event.at
    if (cause !== undefined)
      assert.ok(cause > 0 && cause < id && events[cause - 1]?.id === cause)
    const owner = parent === null ? undefined : active.get(parent)
    if (parent !== null) assert.ok(owner, `#${id} outside owner #${parent}`)
    if (phase === 'start') {
      assert.equal(operation, id)
      if (owner) owner.children++
      active.set(operation, {
        start: event,
        children: 0,
        closing: false,
        cancelled: false,
      })
      if (event.kind === 'release') {
        assert.ok(cause)
        const registration = events[cause - 1]!
        assert.equal(registration.kind, 'acquire')
        assert.equal(registration.phase, 'success')
        assert.equal(registration.parent, parent)
        assert.ok(!released.has(cause))
        released.add(cause)
      }
      continue
    }
    const node = active.get(operation)
    assert.ok(node, `#${id} after completion of #${operation}`)
    assert.equal(event.parent, node.start.parent)
    assert.equal(event.kind, node.start.kind)
    assert.equal(event.label, node.start.label)
    assert.equal(event.index, node.start.index)
    assert.equal(event.name, node.start.name)
    if (phase === 'cancel') {
      assert.ok(!node.cancelled)
      node.cancelled = true
    } else if (phase === 'closing') {
      assert.ok(!node.closing)
      node.closing = true
    } else {
      assert.equal(
        node.children,
        0,
        `#${operation} settled before its children`,
      )
      active.delete(operation)
      if (owner) owner.children--
    }
  }
  assert.equal(active.size, 0)
}
