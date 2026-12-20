import type { ParsedQuery, ParsedQueryRaw } from '../../../../src/core/query/types'
import type { NavigateOptions, QueryStateNavigate } from '../../../../src/core/runtime/adapter'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, effectScope, nextTick, ref, watchEffect } from 'vue'
import { installQueryAdapter } from '../../../../src/core/bindings/adapter-provider'
import { useQueryState } from '../../../../src/core/bindings/use-query-state'
import { codecs } from '../../../../src/core/codecs/catalog'
import { addDebugReporter, getDebugChannel } from '../../../../src/core/diagnostics/bus'
import { ThrottledQueue } from '../../../../src/core/runtime/navigation-queue'
import { withTestQuery as setup } from '../../../helpers/adapter'

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

describe.each(['synchronous', 'asynchronous'] as const)('%s query commits', (mode) => {
  it.each([
    {
      name: 'number',
      deltas: { page: '3' },
      written: { page: '3' },
      committed: { page: 3 },
    },
    {
      name: 'boolean',
      deltas: { enabled: 'false' },
      written: { enabled: 'false' },
      committed: { enabled: false },
    },
    {
      name: 'array',
      deltas: {
        ids: ['1', '2'],
      },
      written: {
        ids: ['1', '2'],
      },
      committed: {
        ids: [1, 2],
      },
    },
    {
      name: 'nested number',
      deltas: { 'filters.limit': '0' },
      written: {
        filters: { limit: '0' },
      },
      committed: {
        filters: { limit: 0 },
      },
    },
  ])('releases the pending $name write after navigation commits', async ({ deltas, written, committed }) => {
    const query = ref<ParsedQuery>({ other: 'keep' })
    const commit = () => {
      query.value = { other: 'keep', ...committed }
    }
    const navigate = vi.fn<QueryStateNavigate>(() => {
      if (mode === 'asynchronous') {
        return Promise.resolve().then(commit)
      }
      commit()
    })
    const queue = new ThrottledQueue({ query, navigate })

    try {
      queue.push(deltas, {}, 0)
      await flush()

      expect(navigate).toHaveBeenCalledOnce()
      expect(navigate).toHaveBeenCalledWith({ other: 'keep', ...written }, {})
      expect(query.value).toEqual({ other: 'keep', ...committed })
      expect(queue.overlay.value).toEqual({})
    }
    finally {
      queue.reset()
    }
  })
})

// Models a real router whose query only updates after the navigation resolves,
// the condition under which per-engine commits used to race and clobber.
function setupAsync(initial: ParsedQuery = {}) {
  const query = ref<ParsedQuery>(initial)
  const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
    await Promise.resolve()
    query.value = next
  })
  const app = createApp({})
  installQueryAdapter(app, { query, navigate })
  const run = <T>(create: () => T): T => app.runWithContext(create)

  return { query, navigate, run }
}

describe('shared update queue', () => {
  it('preserves a newer same-value write until its own navigation confirms', async () => {
    const query = ref<ParsedQuery>({})
    const commits: Array<() => void> = []
    const navigate = vi.fn((next: ParsedQueryRaw) => new Promise<void>((resolve) => {
      commits.push(() => {
        query.value = next
        resolve()
      })
    }))
    const queue = new ThrottledQueue({ query, navigate })

    try {
      queue.push({ q: 'same' }, {}, 0)
      await flush()
      queue.push({ q: 'same' }, { history: 'push' }, 0)
      await flush()

      commits.shift()?.()
      await flush()

      expect(navigate).toHaveBeenCalledTimes(2)
      expect(navigate).toHaveBeenLastCalledWith({ q: 'same' }, { history: 'push' })
      expect(queue.overlay.value).toEqual({ q: 'same' })

      commits.shift()?.()
      await flush()

      expect(queue.overlay.value).toEqual({})
    }
    finally {
      queue.reset()
    }
  })

  it('adopts the final query even when navigation changes the requested value', async () => {
    const query = ref<ParsedQuery>({ q: 'old' })
    const navigate = vi.fn(async (): Promise<void> => {
      query.value = { q: 'canonical' }
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const q = app.runWithContext(() => useQueryState('q', codecs.string))

    q.set('requested')
    expect(q.value).toBe('requested')
    await flush()

    expect(q.value).toBe('canonical')
  })

  it.each(['resolve', 'reject'] as const)('preserves a queued write after reset while an older navigation is pending and then %ss', async (outcome) => {
    const query = ref<ParsedQuery>({})
    const finishes: Array<() => void> = []
    const navigate = vi.fn((next: ParsedQueryRaw) => new Promise<void>((resolve, reject) => {
      const isOldNavigation = navigate.mock.calls.length === 1
      finishes.push(() => {
        if (isOldNavigation && outcome === 'reject') {
          reject(new Error('blocked'))
          return
        }
        query.value = next
        resolve()
      })
    }))
    const adapter = { query, navigate }
    const errors: unknown[] = []
    const stop = addDebugReporter((event) => {
      if (event.code === 'adapter:error') {
        errors.push(event.data)
      }
    }, {
      channel: getDebugChannel(adapter),
    })
    const queue = new ThrottledQueue(adapter)

    try {
      queue.push({ q: 'old' }, {}, 0)
      await flush()
      queue.reset()
      queue.push({ q: 'new' }, {}, 0)
      await flush()

      expect(navigate).toHaveBeenCalledOnce()
      finishes.shift()?.()
      await flush()

      expect(errors).toEqual([])
      expect(navigate).toHaveBeenCalledTimes(2)
      expect(queue.overlay.value).toEqual({ q: 'new' })

      finishes.shift()?.()
      await flush()

      expect(queue.overlay.value).toEqual({})
      expect(query.value).toEqual({ q: 'new' })
    }
    finally {
      queue.reset()
      stop()
    }
  })

  it('syncs a write across engines bound to the same param before any flush', () => {
    const { run } = setup()
    const a = run(() => useQueryState('q', codecs.string))
    const b = run(() => useQueryState('q', codecs.string))

    a.set('x')

    expect(a.value).toBe('x')
    expect(b.value).toBe('x')
  })

  it('does not get stuck when two engines write the same param in one tick', async () => {
    const { query, navigate, run } = setup()
    const a = run(() => useQueryState('q', codecs.string))
    const b = run(() => useQueryState('q', codecs.string))

    a.set('x')
    b.set('y')

    // Last write wins for a shared param; the loser does not cling to a stale value.
    expect(a.value).toBe('y')
    expect(b.value).toBe('y')

    await flush()

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(query.value).toEqual({ q: 'y' })
    expect(a.value).toBe('y')
  })

  it('coalesces writes from different engines into one navigation without clobbering', async () => {
    const { query, navigate, run } = setupAsync()
    const a = run(() => useQueryState('a', codecs.string))
    const b = run(() => useQueryState('b', codecs.string))

    a.set('1')
    b.set('2')

    await flush()

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(query.value).toEqual({ a: '1', b: '2' })
  })

  it('serializes async navigations so an older commit cannot land last', async () => {
    const query = ref<ParsedQuery>({})
    const commits: Array<() => void> = []
    const navigate = vi.fn((next: ParsedQueryRaw) => new Promise<void>((resolve) => {
      commits.push(() => {
        query.value = next
        resolve()
      })
    }))
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const q = app.runWithContext(() => useQueryState('q', codecs.string))

    q.set('first')
    await flush()
    q.set('second')
    await flush()

    expect(navigate).toHaveBeenCalledOnce()

    commits.shift()?.()
    await flush()
    expect(navigate).toHaveBeenCalledTimes(2)

    commits.shift()?.()
    await flush()
    expect(query.value).toEqual({ q: 'second' })
  })

  it('reconciles the overlay away once the URL reflects the write', async () => {
    const { query, run } = setup()
    const q = run(() => useQueryState('q', codecs.string))

    q.set('x')
    await flush()

    expect(query.value).toEqual({ q: 'x' })
    expect(q.value).toBe('x')

    // An external URL change is now adopted (no stale overlay entry shadows it).
    query.value = { q: 'external' }
    await flush()

    expect(q.value).toBe('external')
  })

  it.each(['synchronous', 'asynchronous'] as const)('reconciles a successful %s no-op navigation without a query notification', async (kind) => {
    const query = ref<ParsedQuery>({ q: 'same' })
    const navigate = vi.fn<QueryStateNavigate>(() => {
      if (kind === 'asynchronous') {
        return Promise.resolve()
      }
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const q = app.runWithContext(() => useQueryState('q', codecs.string))

    q.set('same')
    await flush()
    expect(navigate).toHaveBeenCalledOnce()

    query.value = { q: 'external' }
    await flush()

    expect(q.value).toBe('external')
  })

  it('rolls back optimistic state when navigation fails', async () => {
    const query = ref<ParsedQuery>({})
    const app = createApp({})
    installQueryAdapter(app, {
      query,
      navigate: () => Promise.reject(new Error('blocked')),
    })
    const q = app.runWithContext(() => useQueryState('q', codecs.string))

    q.set('sale')
    expect(q.value).toBe('sale')
    await flush()

    expect(q.value).toBeUndefined()
    expect(query.value).toEqual({})
  })

  it('preserves a newer same-value write when an older navigation fails', async () => {
    const query = ref<ParsedQuery>({})
    let rejectFirst: ((error: Error) => void) | undefined
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      if (navigate.mock.calls.length === 1) {
        return new Promise<void>((_resolve, reject) => {
          rejectFirst = reject
        })
      }
      query.value = next
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const q = app.runWithContext(() => useQueryState('q', codecs.string))

    q.set('same')
    await flush()
    q.set('same')
    await flush()
    rejectFirst?.(new Error('first failed'))
    await flush()

    expect(navigate).toHaveBeenCalledTimes(2)
    expect(query.value).toEqual({ q: 'same' })
    expect(q.value).toBe('same')
  })

  it('does not re-throttle a batch whose deadline elapsed behind a navigation', async () => {
    const query = ref<ParsedQuery>({})
    let finishFirst: (() => void) | undefined
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      if (navigate.mock.calls.length === 1) {
        return new Promise<void>((resolve) => {
          finishFirst = () => {
            query.value = next
            resolve()
          }
        })
      }
      query.value = next
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const first = app.runWithContext(() => useQueryState('first', codecs.string))
    const ready = app.runWithContext(() => useQueryState('ready', codecs.string))
    const late = app.runWithContext(() => useQueryState('late', codecs.string, { throttleMs: 100 }))

    first.set('a')
    await flush()
    ready.set('b')
    await flush()
    late.set('c')
    finishFirst?.()
    await flush()

    expect(navigate).toHaveBeenCalledTimes(2)
    expect(query.value).toEqual({ first: 'a', ready: 'b', late: 'c' })
  })

  it('keeps a pending write through an unrelated navigation until it commits', async () => {
    const { query, run } = setup({ other: 'keep' })
    const q = run(() => useQueryState('q', codecs.string))

    q.set('pending')
    // An unrelated navigation lands before our write commits.
    query.value = { other: 'changed' }

    expect(q.value).toBe('pending') // the optimistic write survives it

    await flush()

    // The commit merges the pending write onto the navigation that landed.
    expect(query.value).toEqual({ other: 'changed', q: 'pending' })
    expect(q.value).toBe('pending')
  })

  it.each(['set', 'clear'] as const)('settles an external query that reflects a pending %s before navigation starts', async (operation) => {
    const { query, navigate, run } = setup({ q: 'old' })
    const q = run(() => useQueryState('q', codecs.string))

    if (operation === 'set') {
      q.set('next')
      query.value = { q: 'next' }
    }
    else {
      q.clear()
      query.value = {}
    }
    await flush()

    expect(navigate).not.toHaveBeenCalled()
    query.value = { q: 'external' }
    expect(q.value).toBe('external')
  })

  it('does not propagate unrelated query changes through consumed binding values', async () => {
    const { query, run } = setup()
    const scope = effectScope()
    onTestFinished(() => scope.stop())
    const effects = { a: 0, b: 0 }

    scope.run(() => {
      const a = run(() => useQueryState('a', codecs.string))
      const b = run(() => useQueryState('b', codecs.string))
      watchEffect(() => {
        void a.value
        effects.a++
      })
      watchEffect(() => {
        void b.value
        effects.b++
      })
    })
    await nextTick()
    effects.a = 0
    effects.b = 0

    query.value = { a: 'changed' }
    await nextTick()

    expect(effects).toEqual({ a: 1, b: 0 })
    scope.stop()
  })

  it('releases the adapter observer after the last binding and pending path are gone', () => {
    const query = ref<ParsedQuery>({})
    const adapter = {
      query,
      navigate: vi.fn<QueryStateNavigate>(),
    }
    const app = createApp({})
    installQueryAdapter(app, adapter)
    const commits: ParsedQuery[] = []
    const stopReporter = addDebugReporter((event) => {
      if (event.code === 'adapter:commit') {
        commits.push((event.data as { query: ParsedQuery }).query)
      }
    }, {
      channel: getDebugChannel(adapter),
    })

    onTestFinished(stopReporter)

    const first = effectScope()
    onTestFinished(() => first.stop())
    first.run(() => app.runWithContext(() => useQueryState('q', codecs.string)))
    first.stop()
    query.value = { q: 'after-dispose' }

    expect(commits).toEqual([])

    const second = effectScope()
    onTestFinished(() => second.stop())
    second.run(() => app.runWithContext(() => useQueryState('q', codecs.string)))
    query.value = { q: 'after-remount' }

    expect(commits).toEqual([
      { q: 'after-remount' },
    ])

    second.stop()
    stopReporter()
  })

  it('reconciles a pending overlay after its originating engine unmounts', async () => {
    const query = ref<ParsedQuery>({ q: 'phone' })
    const apply: Array<() => void> = []
    // Defer the URL update so we can unmount the engine mid-navigation.
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      return new Promise<void>((resolve) => {
        apply.push(() => {
          query.value = next
          resolve()
        })
      })
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const scope = effectScope()
    onTestFinished(() => scope.stop())
    scope.run(() => app.runWithContext(() => {
      useQueryState('q', codecs.string).set('sale')
    }))
    await flush() // navigate fired; the URL update is still pending

    scope.stop() // engine unmounts before the URL catches up
    apply.forEach(fn => fn())
    await flush()

    // No replacement engine is needed to clean the overlay. A later external change is
    // adopted instead of being shadowed by a stale pending value.
    query.value = { q: 'phone' }
    const b = app.runWithContext(() => useQueryState('q', codecs.string))
    await flush()
    expect(b.value).toBe('phone')
  })

  it('never resurrects an unmounted binding\'s committed value on a later write', async () => {
    const query = ref<ParsedQuery>({ q: 'phone' })
    const apply: Array<() => void> = []
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      return new Promise<void>((resolve) => {
        apply.push(() => {
          query.value = next
          resolve()
        })
      })
    })
    const app = createApp({})
    installQueryAdapter(app, { query, navigate })

    const first = effectScope()
    onTestFinished(() => first.stop())
    first.run(() => app.runWithContext(() => {
      useQueryState('q', codecs.string).set('sale')
    }))
    await flush()
    first.stop()
    apply.shift()?.()
    await flush()

    query.value = { q: 'external' }

    const second = effectScope()
    onTestFinished(() => second.stop())
    second.run(() => app.runWithContext(() => {
      useQueryState('page', codecs.integer).set(1)
    }))
    await flush()
    apply.shift()?.()

    expect(query.value).toEqual({ q: 'external', page: '1' })
    second.stop()
  })

  it('throttles writes within the window into one navigation', async () => {
    vi.useFakeTimers()

    const { query, navigate, run } = setup()
    const q = run(() => useQueryState('q', codecs.string, { throttleMs: 50 }))

    q.set('a')
    q.set('b')

    await vi.advanceTimersByTimeAsync(49)
    expect(navigate).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(navigate).toHaveBeenCalledTimes(1)
    expect(query.value).toEqual({ q: 'b' })
  })

  it('isolates scheduled flushes between adapter identities', async () => {
    vi.useFakeTimers()

    const first = setup()
    first.run(() => useQueryState('q', codecs.string, { throttleMs: 50 })).set('a')

    const second = setup()
    second.run(() => useQueryState('q', codecs.string, { throttleMs: 50 })).set('b')

    await vi.advanceTimersByTimeAsync(50)

    expect(first.navigate).toHaveBeenCalledTimes(1)
    expect(first.query.value).toEqual({ q: 'a' })
    expect(second.navigate).toHaveBeenCalledTimes(1)
    expect(second.query.value).toEqual({ q: 'b' })
  })
})

describe('coalesced scroll option', () => {
  it.each<{ name: string, scrolls: NavigateOptions['scroll'][], expected: NavigateOptions['scroll'] }>([
    {
      name: 'false then true',
      scrolls: [false, true],
      expected: true,
    },
    {
      name: 'true then false',
      scrolls: [true, false],
      expected: true,
    },
    {
      name: 'an object then false',
      scrolls: [
        { top: 100 },
        false,
      ],
      expected: { top: 100 },
    },
    {
      name: 'two objects',
      scrolls: [
        { top: 100 },
        { top: 400 },
      ],
      expected: { top: 400 },
    },
    {
      name: 'an object then true',
      scrolls: [
        { top: 100 },
        true,
      ],
      expected: true,
    },
    {
      name: 'only false',
      scrolls: [false, false],
      expected: false,
    },
  ])('navigates with the last scrolling value: $name', async ({ scrolls, expected }) => {
    const navigate = vi.fn<QueryStateNavigate>()
    const queue = new ThrottledQueue({
      query: ref<ParsedQuery>({}),
      navigate,
    })

    try {
      scrolls.forEach((scroll, index) => queue.push({ [`p${index}`]: 'v' }, { scroll }, 0))
      await flush()

      expect(navigate).toHaveBeenCalledOnce()
      expect(navigate).toHaveBeenCalledWith(expect.anything(), { scroll: expected })
    }
    finally {
      queue.reset()
    }
  })
})

describe('pending overlay settlement', () => {
  it('makes binding ownership disposal idempotent', () => {
    const queue = new ThrottledQueue({
      query: ref<ParsedQuery>({}),
      navigate: vi.fn<QueryStateNavigate>(),
    })
    const release = queue.retainBinding()

    release()
    expect(() => release()).not.toThrow()
  })

  it.each(['resolve', 'reject'] as const)('ignores a stale async %s after reset', async (outcome) => {
    let finish: (() => void) | undefined
    const navigation = new Promise<void>((resolve, reject) => {
      finish = () => outcome === 'resolve'
        ? resolve()
        : reject(new Error('stale'))
    })
    const adapter = {
      query: ref<ParsedQuery>({}),
      navigate: vi.fn(() => navigation),
    }
    const errors: unknown[] = []
    const stop = addDebugReporter((event) => {
      if (event.code === 'adapter:error') {
        errors.push(event.data)
      }
    }, {
      channel: getDebugChannel(adapter),
    })
    const queue = new ThrottledQueue(adapter)

    queue.push({ q: 'x' }, {}, 0)
    await flush()
    queue.reset()
    finish?.()
    await flush()

    expect(queue.overlay.value).toEqual({})
    expect(errors).toEqual([])
    stop()
  })

  it('discards a write reset by a synchronous overlay observer without leaking its options', async () => {
    const navigate = vi.fn<QueryStateNavigate>()
    const queue = new ThrottledQueue({
      query: ref<ParsedQuery>({}),
      navigate,
    })
    let pending = true
    const stop = watchEffect(() => {
      if (pending && 'q' in queue.overlay.value) {
        pending = false
        queue.reset()
      }
    }, { flush: 'sync' })

    queue.push({ q: 'stale' }, { history: 'push' }, 0)
    queue.push({ q: 'fresh' }, { history: 'replace' }, 0)
    await flush()

    expect(navigate).toHaveBeenCalledOnce()
    expect(navigate).toHaveBeenCalledWith({ q: 'fresh' }, { history: 'replace' })
    stop()
    queue.reset()
  })

  it('handles an empty push and empty reset without starting overlay work', async () => {
    const navigate = vi.fn<QueryStateNavigate>()
    const queue = new ThrottledQueue({
      query: ref<ParsedQuery>({}),
      navigate,
    })

    queue.push({}, {}, 0)
    queue.reset()
    await flush()

    expect(navigate).not.toHaveBeenCalled()
    expect(queue.overlay.value).toEqual({})
  })

  it('keeps one canonical overlay object across large write and settlement bursts', async () => {
    const query = ref<ParsedQuery>({})
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      query.value = next
    })
    const queue = new ThrottledQueue({ query, navigate })
    const overlay = queue.overlay.value

    for (let index = 0; index < 200; index++) {
      queue.push({
        [`p${index}`]: String(index),
      }, {}, 0)
      expect(queue.overlay.value).toBe(overlay)
    }

    await flush()

    expect(navigate).toHaveBeenCalledOnce()
    expect(queue.overlay.value).toBe(overlay)
    expect(queue.overlay.value).toEqual({})
  })

  it('skips a scheduled flush that an external query change already drained the overlay for', async () => {
    vi.useFakeTimers()

    const query = ref<ParsedQuery>({})
    const navigate = vi.fn(async (next: ParsedQueryRaw): Promise<void> => {
      query.value = next
    })
    const queue = new ThrottledQueue({ query, navigate })

    queue.push({ q: 'x' }, {}, 50)
    // A commit observed by the adapter runtime already reflects 'q', draining the
    // overlay before the scheduled flush fires.
    query.value = { q: 'x' }

    await vi.advanceTimersByTimeAsync(50)

    expect(navigate).not.toHaveBeenCalled()

    queue.push({ p: 'y' }, {}, 0)
    await vi.advanceTimersByTimeAsync(0)

    expect(navigate).toHaveBeenCalledWith({ q: 'x', p: 'y' }, {})
  })
})
