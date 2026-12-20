import type { DebugEvent } from '../../../../src/core/diagnostics/bus'
import { describe, expect, it, vi } from 'vitest'
import { createTestingAdapter } from '../../../../src/adapters/testing'

import { addDebugReporter, bindDebugTarget, createDebugChannel, DEBUG_PROTOCOL_VERSION, emitDebug, getDebugChannel, globalDebugChannel, isDebugArmed, retainDebugHistory } from '../../../../src/core/diagnostics/bus'
import { getDebugSnapshot } from '../../../../src/core/diagnostics/snapshot'
import { engineSnapshot, track } from './helpers'

function collect(channel = createDebugChannel('rt-test')): { channel: ReturnType<typeof createDebugChannel>, events: DebugEvent[] } {
  const events: DebugEvent[] = []
  track(channel.addReporter(event => events.push(event)))
  return { channel, events }
}

describe('debug bus: emission', () => {
  it('delivers a frozen envelope with scope, level, seq and auto runtimeId', () => {
    const { channel, events } = collect(createDebugChannel('rt-1'))

    channel.debug('gtq:settle', {
      dropped: ['a', 'b'],
    })

    expect(events).toHaveLength(1)

    const [event] = events

    expect(event.code).toBe('gtq:settle')
    expect(event.scope).toBe('gtq')
    expect(event.level).toBe('debug')
    expect(typeof event.seq).toBe('number')
    expect(event.data).toEqual({
      dropped: ['a', 'b'],
    })
    expect(event.context?.runtimeId).toBe('rt-1')
    expect(Object.isFrozen(event)).toBe(true)
  })

  it('assigns the warn level from the code', () => {
    const { channel, events } = collect()

    channel.warn('engine:parse-miss', { path: 'filters', raw: '{bad' })

    expect(events[0]?.level).toBe('warn')
  })

  it('assigns strictly increasing seq across events', () => {
    const { channel, events } = collect()

    channel.debug('gtq:reset')
    channel.debug('gtq:reset')

    expect(events[1]!.seq).toBeGreaterThan(events[0]!.seq)
  })

  it('merges caller context under the auto runtimeId', () => {
    const { channel, events } = collect(createDebugChannel('rt-ctx'))

    channel.debug('gtq:settle', { dropped: [] }, {
      transactionIds: [7],
    })

    expect(events[0]?.context).toEqual({
      transactionIds: [7],
      runtimeId: 'rt-ctx',
    })
  })

  it('is inert when emitting through a handle that resolves to no channel', () => {
    const seen: DebugEvent[] = []
    // Arm the hub, so the emission would broadcast if a foreign handle were mistaken
    // for a channel instead of resolving to nothing.
    track(addDebugReporter(event => seen.push(event)))
    const noop = (): (() => void) => () => {}
    const foreign = { addReporter: noop, retainHistory: noop, registerSnapshotSource: noop }

    expect(() => emitDebug(foreign, 'gtq:reset')).not.toThrow()
    expect(seen).toHaveLength(0)
  })
})

describe('debug bus: reporters', () => {
  it('fans out to multiple reporters with independent teardown', () => {
    const channel = createDebugChannel('rt-multi')
    const a: DebugEvent[] = []
    const b: DebugEvent[] = []
    const removeA = track(channel.addReporter(e => a.push(e)))
    track(channel.addReporter(e => b.push(e)))

    channel.debug('gtq:reset')
    removeA()
    channel.debug('gtq:reset')

    expect(a).toHaveLength(1)
    expect(b).toHaveLength(2)
  })

  it('isolates a throwing reporter from the others', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const channel = createDebugChannel('rt-throw')
    const seen: DebugEvent[] = []
    track(channel.addReporter(() => {
      throw new Error('reporter boom')
    }))
    track(channel.addReporter(e => seen.push(e)))

    expect(() => channel.debug('gtq:reset')).not.toThrow()
    expect(seen).toHaveLength(1)
    expect(spy).toHaveBeenCalled()
  })

  it('does nothing when the channel is not armed', () => {
    const channel = createDebugChannel('rt-quiet')
    expect(isDebugArmed(channel)).toBe(false)

    channel.debug('gtq:reset')

    const late: DebugEvent[] = []
    track(channel.addReporter(e => late.push(e)))
    expect(late).toHaveLength(0)
  })

  it('preserves seq order under reentrant emission', () => {
    const channel = createDebugChannel('rt-reentrant')
    const order: string[] = []
    let reentered = false
    track(channel.addReporter((event) => {
      order.push(`${event.code}#${event.seq}`)
      if (event.code === 'gtq:reset' && !reentered) {
        reentered = true
        channel.debug('gtq:settle', { dropped: [] })
      }
    }))

    channel.debug('gtq:reset')

    expect(order).toHaveLength(2)
    expect(order[0]).toContain('gtq:reset')
    expect(order[1]).toContain('gtq:settle')

    const firstSeq = Number(order[0]!.split('#')[1])
    const secondSeq = Number(order[1]!.split('#')[1])

    expect(secondSeq).toBeGreaterThan(firstSeq)
  })
})

describe('debug bus: history replay', () => {
  it('replays retained history as a normalized snapshot to a late reporter', () => {
    const channel = createDebugChannel('rt-replay')
    track(retainDebugHistory({ channel, limit: 10 }))

    channel.debug('gtq:settle', {
      dropped: ['x'],
    })

    const replayed: DebugEvent[] = []
    track(channel.addReporter(e => replayed.push(e), { replay: true }))

    expect(replayed).toHaveLength(1)
    expect(replayed[0]?.data).toEqual({
      dropped: ['x'],
    })
  })

  it('deep-freezes a retained payload so one replay cannot corrupt the next', () => {
    const channel = createDebugChannel('rt-replay-freeze')
    track(retainDebugHistory({ channel, limit: 10 }))

    channel.debug('binding:set', {
      id: '0',
      keys: ['q'],
      managedPaths: ['q'],
      touched: ['q'],
      touchedPaths: ['q'],
      values: { q: 'clean' },
      options: {},
    })

    // A first replay reporter tries to mutate the retained (nested) payload in place.
    track(channel.addReporter((event) => {
      try {
        ;(event.data as { values: { q: string } }).values.q = 'mutated'
      }
      catch {}
    }, { replay: true }))

    // A second replay must still see the original value: the record is frozen, not shared-mutable.
    const second: DebugEvent[] = []
    track(channel.addReporter(event => second.push(event), { replay: true }))

    expect((second[0]?.data as { values: { q: string } }).values.q).toBe('clean')
  })

  it('replays a stable snapshot even when a replay callback emits', () => {
    const channel = createDebugChannel('rt-replay-reentrant')
    track(retainDebugHistory({ channel, limit: 10 }))
    channel.debug('gtq:reset')

    let calls = 0
    track(channel.addReporter(() => {
      calls++
      // Emitting during replay must not extend the snapshot being iterated.
      channel.debug('gtq:settle', { dropped: [] })
    }, { replay: true }))

    expect(calls).toBe(1)
  })

  it('evicts the oldest events past capacity (ring wrap)', () => {
    const channel = createDebugChannel('rt-wrap')
    track(retainDebugHistory({ channel, limit: 2 }))

    for (let i = 0; i < 4; i++) {
      channel.debug('gtq:settle', {
        dropped: [
          String(i),
        ],
      })
    }

    const replayed: DebugEvent[] = []
    track(channel.addReporter(event => replayed.push(event), { replay: true }))

    expect(replayed.map(event => (event.data as { dropped: string[] }).dropped[0])).toEqual(['2', '3'])
  })

  it('does not retain when no lease is held', () => {
    const channel = createDebugChannel('rt-noretain')
    track(channel.addReporter(() => {}))

    channel.debug('gtq:reset')

    const replayed: DebugEvent[] = []
    track(channel.addReporter(e => replayed.push(e), { replay: true }))
    expect(replayed).toHaveLength(0)
  })

  it('caps retention at the largest active lease and shrinks when it releases', () => {
    const channel = createDebugChannel('rt-cap')
    const releaseBig = track(retainDebugHistory({ channel, limit: 5 }))
    track(retainDebugHistory({ channel, limit: 2 }))

    for (let i = 0; i < 5; i++) {
      channel.debug('gtq:settle', {
        dropped: [
          String(i),
        ],
      })
    }

    const wide: DebugEvent[] = []
    track(channel.addReporter(e => wide.push(e), { replay: true }))
    expect(wide).toHaveLength(5)

    releaseBig()

    const narrow: DebugEvent[] = []
    track(channel.addReporter(e => narrow.push(e), { replay: true }))
    expect(narrow).toHaveLength(2)
  })
})

describe('debug bus: hub aggregation', () => {
  it('a hub reporter receives events from any channel tagged by runtimeId', () => {
    const seen: DebugEvent[] = []
    track(addDebugReporter(e => seen.push(e)))
    const channel = createDebugChannel('rt-hub')

    channel.debug('gtq:reset')

    const mine = seen.filter(e => e.context?.runtimeId === 'rt-hub')
    expect(mine).toHaveLength(1)
  })
})

describe('debug protocol version', () => {
  it('is a positive integer', () => {
    expect(Number.isInteger(DEBUG_PROTOCOL_VERSION)).toBe(true)
    expect(DEBUG_PROTOCOL_VERSION).toBeGreaterThan(0)
  })
})

describe('globalDebugChannel', () => {
  it('has no runtimeId', () => {
    expect(globalDebugChannel.runtimeId).toBeUndefined()
  })

  it('emits without a context when none is in scope', () => {
    const events: DebugEvent[] = []
    track(globalDebugChannel.addReporter((event) => {
      if (event.code === 'gtq:reset') {
        events.push(event)
      }
    }))

    globalDebugChannel.debug('gtq:reset')

    expect(events[0]?.context).toBeUndefined()
  })
})

describe('debug bus: context dimensions', () => {
  it('carries bindingId, batchId and a cloned transactionIds', () => {
    const { channel, events } = collect(createDebugChannel('rt-dims'))
    const ids = [1, 2]

    channel.debug('gtq:settle', { dropped: [] }, { bindingId: 'b1', batchId: 9, transactionIds: ids })
    ids.push(3)

    expect(events[0]?.context).toEqual({
      bindingId: 'b1',
      batchId: 9,
      transactionIds: [1, 2],
      runtimeId: 'rt-dims',
    })
  })

  it('omits monotonicTime when User Timing is unavailable', () => {
    vi.stubGlobal('performance', undefined)
    const { channel, events } = collect(createDebugChannel('rt-perf'))

    channel.debug('gtq:reset')

    expect(events[0]?.monotonicTime).toBeUndefined()
  })

  it('carries a context that omits the unset dimensions', () => {
    const { channel, events } = collect(createDebugChannel('rt-partial'))

    channel.debug('gtq:settle', { dropped: [] }, { bindingId: 'only' })

    expect(events[0]?.context).toEqual({ bindingId: 'only', runtimeId: 'rt-partial' })
  })
})

describe('debug bus: binding target', () => {
  it('merges an immutable base context and delegates observation to the channel', () => {
    const channel = createDebugChannel('rt-bound')
    const target = bindDebugTarget(channel, { bindingId: 'b7' })

    // The handle surface delegates straight to the underlying channel.
    expect(target.runtimeId).toBe('rt-bound')

    const events: DebugEvent[] = []
    track(target.addReporter(event => events.push(event)))
    track(target.retainHistory({ limit: 4 }))
    track(target.registerSnapshotSource('engine', () => engineSnapshot('e')))

    expect(isDebugArmed(target)).toBe(true)

    // The base bindingId wins: a call site cannot override or spoof it.
    emitDebug(target, 'ctx:change', { context: 'c', valid: [], invalid: [] }, {
      bindingId: 'spoofed',
      transactionIds: [1],
    })

    expect(events).toHaveLength(1)
    expect(events[0]!.context).toEqual({
      runtimeId: 'rt-bound',
      bindingId: 'b7',
      transactionIds: [1],
    })
    // A source registered through the target is owned by the channel it wraps.
    expect(getDebugSnapshot(channel).engines).toEqual([
      {
        ...engineSnapshot('e'),
        runtimeId: 'rt-bound',
        bindingId: 'b7',
      },
    ])
  })
})

describe('debug bus: public channel targeting', () => {
  it('routes addDebugReporter/retainDebugHistory to a specific channel', () => {
    const channel = createDebugChannel('rt-public')
    track(retainDebugHistory({ channel, limit: 5 }))
    channel.debug('gtq:settle', {
      dropped: ['a'],
    })

    const seen: DebugEvent[] = []
    track(addDebugReporter(event => seen.push(event), { channel, replay: true }))

    expect(seen).toHaveLength(1)
  })

  it('retains history on the hub without a channel', () => {
    track(retainDebugHistory({ limit: 3 }))
    const channel = createDebugChannel('rt-hubhist')
    channel.debug('gtq:reset')

    const seen: DebugEvent[] = []
    track(addDebugReporter(event => seen.push(event), { replay: true }))

    expect(seen.some(event => event.context?.runtimeId === 'rt-hubhist')).toBe(true)
  })

  it('reports hub arming via isDebugArmed with no channel', () => {
    expect(isDebugArmed()).toBe(false)
    track(addDebugReporter(() => {}))
    expect(isDebugArmed()).toBe(true)
  })

  it.each(['channel', 'hub'] as const)('applies the default history limit to the %s', (target) => {
    const channel = createDebugChannel('rt-default-limit')
    const options = target === 'channel'
      ? { channel }
      : {}
    track(retainDebugHistory(options))

    for (let index = 0; index < 201; index++) {
      channel.debug('gtq:settle', {
        dropped: [
          String(index),
        ],
      })
    }

    const replay: DebugEvent[] = []
    track(addDebugReporter(event => replay.push(event), { ...options, replay: true }))

    expect(replay.map(event => event.data)).toEqual(
      Array.from({ length: 200 }, (_, index) => ({
        dropped: [
          String(index + 1),
        ],
      })),
    )
  })

  it.each([
    { limit: Number.POSITIVE_INFINITY, capacity: 10_000 },
    { limit: -1, capacity: 0 },
    { limit: Number.NaN, capacity: 0 },
    { limit: Number.NEGATIVE_INFINITY, capacity: 0 },
  ])('clamps history limit $limit to $capacity', ({ limit, capacity }) => {
    const channel = createDebugChannel('rt-clamp')
    track(retainDebugHistory({ channel, limit }))
    track(addDebugReporter(() => {}, { channel }))

    for (let index = 0; index <= capacity; index++) {
      channel.debug('gtq:settle', {
        dropped: [
          String(index),
        ],
      })
    }

    const replay: DebugEvent[] = []
    track(addDebugReporter(event => replay.push(event), { channel, replay: true }))

    expect(replay.map(event => event.data)).toEqual(
      Array.from({ length: capacity }, (_, index) => ({
        dropped: [
          String(index + 1),
        ],
      })),
    )
  })

  it('does not arm a channel for a zero, negative, or NaN-only history lease', () => {
    const channel = createDebugChannel('rt-empty-lease')
    track(retainDebugHistory({ channel, limit: 0 }))
    track(retainDebugHistory({ channel, limit: -1 }))
    track(retainDebugHistory({ channel, limit: Number.NaN }))

    expect(isDebugArmed(channel)).toBe(false)
  })

  it('returns the same channel for one adapter identity', () => {
    const adapter = createTestingAdapter()

    expect(getDebugChannel(adapter)).toBe(getDebugChannel(adapter))
    expect(getDebugChannel(adapter).runtimeId).toMatch(/^rt/)
  })
})

describe('debug bus: unnormalizable history', () => {
  it('records a marker when normalization throws, without breaking dispatch', () => {
    const channel = createDebugChannel('rt-unnorm')
    track(retainDebugHistory({ channel, limit: 5 }))

    // A proxy whose `ownKeys` throws makes the top-level normalization walk fail.
    const hostile = new Proxy({ deltas: {}, pendingPathCount: 0 }, {
      ownKeys() {
        throw new Error('no keys')
      },
    })

    expect(() => channel.debug('gtq:enqueue', hostile)).not.toThrow()

    const replayed: DebugEvent[] = []
    track(channel.addReporter(event => replayed.push(event), { replay: true }))
    expect(replayed[0]?.data).toBe('[Unnormalizable]')
  })
})
