import { describe, expect, it, vi } from 'vitest'
import { toQueryRef } from '../../../../src/core/bindings/to-query-ref'
import { toQueryRefs } from '../../../../src/core/bindings/to-query-refs'
import { useQueryState } from '../../../../src/core/bindings/use-query-state'
import { useQueryStates } from '../../../../src/core/bindings/use-query-states'
import { codecs } from '../../../../src/core/codecs/catalog'
import { defineQueryModule } from '../../../../src/core/module-system/define-query-module'
import { queryParam } from '../../../../src/core/schema/params/query-param'
import { withTestQuery as setup } from '../../../helpers/adapter'

const flush = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 0))

const schema = {
  q: queryParam('q', codecs.string),
  sort: queryParam('filters.sort', codecs.string),
}

describe('useQueryStates', () => {
  it.each([
    {
      name: 'string values',
      input: {
        page: '2',
        enabled: 'false',
        filters: { limit: '0' },
        ids: ['1', '2'],
      },
    },
    {
      name: 'mixed values',
      input: {
        page: 2,
        enabled: false,
        filters: { limit: 0 },
        ids: [1, 2],
      },
    },
  ])('reads $name without replacing values with defaults', ({ input }) => {
    const { run } = setup(input)
    const { values } = run(() => useQueryStates({
      page: codecs.integer.withDefault(1),
      enabled: codecs.boolean.withDefault(true),
      limit: queryParam('filters.limit', codecs.integer.withDefault(10)),
      ids: codecs.arrayOf(codecs.integer),
    }))

    expect({ ...values }).toEqual({
      page: 2,
      enabled: false,
      limit: 0,
      ids: [1, 2],
    })
  })

  it.each([
    {
      name: 'JSON text',
      input: {
        payload: '{"range":{"min":0},"enabled":false}',
        rows: ['{"id":1}', '{"id":2}'],
      },
    },
    {
      name: 'parsed structures',
      input: {
        payload: {
          range: { min: 0 },
          enabled: false,
        },
        rows: [
          { id: 1 },
          { id: 2 },
        ],
      },
    },
  ])('exposes structured values from $name', ({ input }) => {
    const { run } = setup(input)
    const { values } = run(() => useQueryStates({
      payload: codecs.json<{ range: { min: number }, enabled: boolean }>(),
      rows: codecs.arrayOf(codecs.json<{ id: number }>()),
    }))

    expect({ ...values }).toEqual({
      payload: {
        range: { min: 0 },
        enabled: false,
      },
      rows: [
        { id: 1 },
        { id: 2 },
      ],
    })
  })

  it.each([
    {
      name: 'string values',
      external: {
        page: '4',
        enabled: 'false',
        ids: ['3', '4'],
      },
    },
    {
      name: 'mixed values',
      external: {
        page: 4,
        enabled: false,
        ids: [3, 4],
      },
    },
  ])('adopts external $name after a successful write', async ({ external }) => {
    const { query, navigate, run } = setup({ other: 'keep' })
    const { values, patch } = run(() => useQueryStates({
      page: codecs.integer,
      enabled: codecs.boolean,
      ids: codecs.arrayOf(codecs.integer),
    }))

    patch({
      page: 3,
      enabled: true,
      ids: [1, 2],
    })
    await flush()

    expect(navigate).toHaveBeenCalledExactlyOnceWith({
      other: 'keep',
      page: '3',
      enabled: 'true',
      ids: ['1', '2'],
    }, { scroll: false })
    expect({ ...values }).toEqual({
      page: 3,
      enabled: true,
      ids: [1, 2],
    })

    query.value = { other: 'keep', ...external }

    expect({ ...values }).toEqual({
      page: 4,
      enabled: false,
      ids: [3, 4],
    })
  })

  it('reads field values from the query', () => {
    const { run } = setup({
      q: 'phone',
      filters: { sort: 'name' },
    })
    const { values } = run(() => useQueryStates(schema))

    expect(values.q).toBe('phone')
    expect(values.sort).toBe('name')
  })

  it('accepts codecs directly using the schema key as the query path', async () => {
    const { query, run } = setup({ q: 'phone', page: '2' })
    const { values } = run(() => useQueryStates({
      q: codecs.string,
      page: codecs.integer.withDefault(1),
    }))

    expect(values.q).toBe('phone')
    expect(values.page).toBe(2)

    values.page = 3
    await flush()

    expect(query.value).toEqual({ q: 'phone', page: '3' })
  })

  it('updates the value optimistically before navigation flushes', () => {
    const { navigate, run } = setup()
    const { values } = run(() => useQueryStates(schema))

    values.q = 'sale'

    expect(values.q).toBe('sale')
    expect(navigate).not.toHaveBeenCalled()
  })

  it('writes to the URL on flush', async () => {
    const { query, navigate, run } = setup()
    const { values } = run(() => useQueryStates(schema))

    values.q = 'sale'
    await flush()

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(query.value).toEqual({ q: 'sale' })
    expect(values.q).toBe('sale')
  })

  it('coalesces multiple writes in one tick into a single navigation', async () => {
    const { query, navigate, run } = setup()
    const { values } = run(() => useQueryStates(schema))

    values.q = 'sale'
    values.sort = 'name'
    await flush()

    expect(navigate).toHaveBeenCalledTimes(1)
    expect(query.value).toEqual({
      q: 'sale',
      filters: { sort: 'name' },
    })
  })

  it('clears a nullable field by assigning undefined', async () => {
    const { query, run } = setup({ q: 'phone' })
    const { values } = run(() => useQueryStates(schema))

    values.q = undefined
    await flush()

    expect(query.value).toEqual({})
    expect(values.q).toBeUndefined()
  })

  it('clears nullable params through patch and refs without serializing defaults', async () => {
    const { query, run } = setup({
      search: {
        q: 'first',
        tags: ['a', 'b'],
        page: '2',
      },
      other: 'keep',
    })
    const state = run(() => useQueryStates({
      q: queryParam('search.q', codecs.string.nullable()).withDefault(null),
      tags: queryParam('search.tags', codecs.arrayOf(codecs.string).nullable()).withDefault(null),
      page: queryParam('search.page', codecs.integer),
    }, { clearOnDefault: false }))
    const refs = toQueryRefs(state)

    state.patch({ q: null })
    refs.tags.set(null)

    expect(state.values.q).toBeNull()
    expect(state.values.tags).toBeNull()
    expect(state.values.page).toBe(2)

    await flush()

    expect(query.value).toEqual({
      search: { page: '2' },
      other: 'keep',
    })

    refs.q.set('second')
    await flush()
    expect(state.values.q).toBe('second')
    expect(query.value).toEqual({
      search: { page: '2', q: 'second' },
      other: 'keep',
    })

    refs.q.clear()
    await flush()
    expect(state.values.q).toBeNull()
    expect(query.value).toEqual({
      search: { page: '2' },
      other: 'keep',
    })
  })

  it('preserves a date default when clearing a nullable codec with null', async () => {
    const fallback = new Date('2026-01-01T00:00:00.000Z')
    const { query, run } = setup({ date: '2026-02-01' })
    const date = run(() => useQueryState('date', codecs.isoDate.withDefault(fallback).nullable()))

    date.set(null)

    expect(date.value).toEqual(fallback)
    await flush()
    expect(query.value).toEqual({})
    expect(date.value).toEqual(fallback)
  })

  it.each([
    'values',
    'single assignment',
    'single set',
    'ref assignment',
    'ref set',
    'whole assignment',
    'whole set',
    'patch',
    'replace',
  ] as const)('preserves null and clears with undefined through %s', async (writer) => {
    type Payload = { id: number } | null | undefined
    const { query, run } = setup({ payload: '{"id":1}', keep: 'me' })
    const payloadCodec = codecs.json<{ id: number } | null>()
    const state = run(() => useQueryStates({ payload: payloadCodec }))
    const single = run(() => useQueryState('payload', payloadCodec))
    const refs = toQueryRefs(state)
    const whole = toQueryRef(state)
    const writes: Record<typeof writer, (value: Payload) => void> = {
      'values': value => state.values.payload = value,
      'single assignment': value => single.value = value,
      'single set': value => single.set(value),
      'ref assignment': value => refs.payload.value = value,
      'ref set': value => refs.payload.set(value),
      'whole assignment': value => whole.value = { payload: value },
      'whole set': value => whole.set({ payload: value }),
      'patch': value => state.patch({ payload: value }),
      'replace': value => state.replace({ payload: value }),
    }

    writes[writer](null)

    expect(state.values.payload).toBeNull()
    expect(single.value).toBeNull()
    expect(whole.value).toEqual({ payload: null })

    await flush()

    expect(query.value).toEqual({ payload: 'null', keep: 'me' })
    expect(refs.payload.value).toBeNull()

    writes[writer](undefined)

    expect(state.values.payload).toBeUndefined()
    expect(single.value).toBeUndefined()
    expect(whole.value).toEqual({})

    await flush()

    expect(query.value).toEqual({ keep: 'me' })
    expect(refs.payload.value).toBeUndefined()
  })

  describe('patch', () => {
    it('sets several fields in a single navigation', async () => {
      const { query, navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale', sort: 'name' })
      await flush()

      expect(navigate).toHaveBeenCalledTimes(1)
      expect(query.value).toEqual({
        q: 'sale',
        filters: { sort: 'name' },
      })
    })

    it('clears an explicit undefined param and preserves omitted params', async () => {
      const { query, run } = setup({
        q: 'phone',
        filters: { sort: 'name' },
      })
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: undefined })
      await flush()

      expect(query.value).toEqual({
        filters: { sort: 'name' },
      })
    })

    it('returns to the default after clearing and preserves falsy values', async () => {
      const { query, run } = setup({ page: '3', other: 'keep' })
      const { values, patch } = run(() => useQueryStates({
        page: codecs.integer.withDefault(1),
        enabled: codecs.boolean,
        count: codecs.integer,
      }))

      patch({ page: undefined, enabled: false, count: 0 })

      expect(values.page).toBe(1)
      expect(values.enabled).toBe(false)
      expect(values.count).toBe(0)

      await flush()

      expect(query.value).toEqual({ other: 'keep', enabled: 'false', count: '0' })
    })

    it('preserves null over a default until explicitly cleared', async () => {
      const { query, run } = setup({ payload: '{"id":2}', other: 'keep' })
      const { values, patch } = run(() => useQueryStates({
        payload: codecs.json<{ id: number } | null>().withDefault({ id: 1 }),
      }))

      patch({ payload: null })
      expect(values.payload).toBeNull()
      await flush()
      expect(query.value).toEqual({ payload: 'null', other: 'keep' })

      patch({ payload: undefined })
      expect(values.payload).toEqual({ id: 1 })
      await flush()
      expect(query.value).toEqual({ other: 'keep' })
    })

    it('rejects keys not in the schema without applying a partial write', async () => {
      const { query, run } = setup({ tab: 'a' })
      const { values, patch } = run(() => useQueryStates(schema))

      // @ts-expect-error a runtime caller may pass a foreign key
      expect(() => patch({ q: 'x', nope: 'y' })).toThrow('cannot write unknown query-state key "nope"')
      await flush()

      expect(query.value).toEqual({ tab: 'a' })
      expect(values.q).toBeUndefined()

      // an unrelated URL change must not disturb this binding's projection
      query.value = { tab: 'b' }
      await flush()

      expect(values.q).toBeUndefined()
    })

    it('honors per-call navigation options', async () => {
      const { navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema, { history: 'replace' }))

      patch({ q: 'sale' }, { history: 'push' })
      await flush()

      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ history: 'push' }))
    })

    it('forwards the scroll option', async () => {
      const { navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale' }, { scroll: false })
      await flush()

      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scroll: false }))
    })

    it('coalesces conflicting scroll options: true wins over false', async () => {
      const { navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale' }, { scroll: false })
      patch({ sort: 'name' }, { scroll: true })
      await flush()

      expect(navigate).toHaveBeenCalledTimes(1)
      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scroll: true }))
    })

    it('navigates with scroll false when no level sets it', async () => {
      const { navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale' })
      await flush()

      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ scroll: false }))
    })

    it('forwards a ScrollToOptions object per call', async () => {
      const { navigate, run } = setup()
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale' }, {
        scroll: { top: 400, behavior: 'smooth' },
      })
      await flush()

      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        scroll: { top: 400, behavior: 'smooth' },
      }))
    })

    it('forwards a ScrollToOptions object from adapter defaults', async () => {
      const { navigate, run } = setup({}, {
        scroll: { top: 0 },
      })
      const { patch } = run(() => useQueryStates(schema))

      patch({ q: 'sale' })
      await flush()

      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        scroll: { top: 0 },
      }))
    })

    it('resolves scroll per call, then composable, then adapter defaults', async () => {
      const { navigate, run } = setup({}, { scroll: true })
      const { patch } = run(() => useQueryStates(schema, {
        scroll: { top: 100 },
      }))

      patch({ q: 'composable' })
      await flush()
      expect(navigate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
        scroll: { top: 100 },
      }))

      patch({ q: 'call' }, { scroll: false })
      await flush()
      expect(navigate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ scroll: false }))
    })
  })

  describe('replace', () => {
    it('sets given params and clears the rest in one navigation', async () => {
      const { query, navigate, run } = setup({
        q: 'phone',
        filters: { sort: 'name' },
      })
      const { replace } = run(() => useQueryStates(schema))

      replace({ q: 'sale' })
      await flush()

      expect(navigate).toHaveBeenCalledTimes(1)
      expect(query.value).toEqual({ q: 'sale' })
    })

    it('preserves unmanaged params and honors per-call options', async () => {
      const { query, navigate, run } = setup({ q: 'phone', keep: 'me' })
      const { replace } = run(() => useQueryStates(schema))

      replace({ sort: 'name' }, { history: 'push' })
      await flush()

      expect(query.value).toEqual({
        filters: { sort: 'name' },
        keep: 'me',
      })
      expect(navigate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ history: 'push' }))
    })
  })

  it('clears every field', async () => {
    const { query, run } = setup({
      q: 'phone',
      filters: { sort: 'name' },
      keep: 'me',
    })
    const { clear } = run(() => useQueryStates(schema))

    clear()
    await flush()

    expect(query.value).toEqual({ keep: 'me' })
  })

  it('keeps an in-flight write when an unrelated URL change occurs', async () => {
    const { query, run } = setup({ tab: 'a' })
    const { values } = run(() => useQueryStates(schema))

    values.q = 'sale'
    query.value = { tab: 'b' }

    expect(values.q).toBe('sale')

    await flush()

    expect(query.value).toEqual({ tab: 'b', q: 'sale' })
  })

  it('preserves unmanaged params', async () => {
    const { query, run } = setup({ keep: 'me' })
    const { values } = run(() => useQueryStates(schema))

    values.q = 'sale'
    await flush()

    expect(query.value).toEqual({ keep: 'me', q: 'sale' })
  })

  it('throws when two fields declare the same path', () => {
    const { run } = setup()
    const clashing = {
      a: queryParam('dupe', codecs.string),
      b: queryParam('dupe', codecs.string),
    }

    expect(() => run(() => useQueryStates(clashing))).toThrow(/duplicate query path/)
  })

  it('throws when no adapter is provided', () => {
    expect(() => useQueryStates(schema)).toThrow(/no query adapter/)
  })

  describe('clearOnDefault', () => {
    const withDefault = {
      page: queryParam('page', codecs.integer.withDefault(1)),
    }

    it('drops a value equal to the default from the URL', async () => {
      const { query, run } = setup({ page: '3' })
      const { values } = run(() => useQueryStates(withDefault))

      values.page = 1
      await flush()

      expect(query.value).toEqual({})
      expect(values.page).toBe(1)
    })

    it('writes a non-default value', async () => {
      const { query, run } = setup()
      const { values } = run(() => useQueryStates(withDefault))

      values.page = 2
      await flush()

      expect(query.value).toEqual({ page: '2' })
    })

    it('keeps a default-valued param when keepOnDefault is set', async () => {
      const schema = {
        page: queryParam('page', codecs.integer).withDefault(1).keepOnDefault(),
      }
      const { query, run } = setup()
      const { values } = run(() => useQueryStates(schema))

      values.page = 1
      await flush()

      expect(query.value).toEqual({ page: '1' })
    })

    it('keepOnDefault overrides composable options', async () => {
      const schema = {
        page: queryParam('page', codecs.integer).withDefault(1).keepOnDefault(),
      }
      const { query, run } = setup()
      const { values } = run(() => useQueryStates(schema, { clearOnDefault: true }))

      values.page = 1
      await flush()

      expect(query.value).toEqual({ page: '1' })
    })
  })

  describe('object params', () => {
    it('layers parsed child values over defaults and fills absent children', () => {
      const filters = queryParam.object('filters', {
        limit: codecs.integer.withDefault(10),
        enabled: codecs.boolean.withDefault(true),
        label: codecs.string.withDefault('all'),
      })
      const { run } = setup({
        filters: { limit: 0, enabled: false },
      })
      const { values } = run(() => useQueryStates({ filters }))

      expect(values.filters).toEqual({ limit: 0, enabled: false, label: 'all' })
    })

    it('resolves child defaults through the engine when the object is absent', () => {
      const bounds = queryParam.object('bounds', {
        north: queryParam('n', codecs.float).withDefault(1),
        east: queryParam('e', codecs.float),
      })
      const { run } = setup()
      const { values } = run(() => useQueryStates({ bounds }))

      expect(values.bounds).toEqual({ north: 1 })
    })

    it('layers URL values over child defaults', () => {
      const bounds = queryParam.object('bounds', {
        north: queryParam('n', codecs.float).withDefault(1),
        east: queryParam('e', codecs.float),
      })
      const { run } = setup({
        bounds: { e: '20' },
      })
      const { values } = run(() => useQueryStates({ bounds }))

      expect(values.bounds).toEqual({ north: 1, east: 20 })
    })

    it('gates child defaults on presence with withDefaultsWhenPresent', () => {
      const bounds = queryParam.object('bounds', {
        north: queryParam('n', codecs.float).withDefault(1),
        east: queryParam('e', codecs.float),
      }).withDefaultsWhenPresent()
      const { run } = setup()
      const { values } = run(() => useQueryStates({ bounds }))

      expect(values.bounds).toBeUndefined()
    })
  })

  describe('throttleMs', () => {
    it('coalesces writes within the throttle window', async () => {
      vi.useFakeTimers()
      const { query, navigate, run } = setup()
      const { values } = run(() => useQueryStates(schema, { throttleMs: 50 }))

      values.q = 'a'
      values.q = 'b'
      await vi.advanceTimersByTimeAsync(49)
      expect(navigate).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1)
      expect(navigate).toHaveBeenCalledTimes(1)
      expect(query.value).toEqual({ q: 'b' })
    })
  })
})

describe('useQueryStates explicit partial composed writes', () => {
  const record = queryParam.object('record', {
    a: queryParam('a', codecs.integer.withDefault(0)),
    b: queryParam('b', codecs.integer.withDefault(100)),
  })

  it('replaces the supplied object representation instead of deep-patching it', async () => {
    const { query, build } = setup({
      record: { a: '7', b: '20' },
      other: 'keep',
    })
    const q = build(() => useQueryStates({ record }, { clearOnDefault: false }))

    q.patch({
      record: { b: 10 },
    })
    await flush()

    expect(query.value).toEqual({
      record: { b: '10' },
      other: 'keep',
    })
    expect(q.values.record).toEqual({ a: 0, b: 10 })
  })

  it('preserves an omitted composed param on patch and clears it on replace', async () => {
    const { query, build } = setup({
      record: { a: '7' },
      other: 'keep',
    })
    const q = build(() => useQueryStates({
      record,
      text: queryParam('text', codecs.string),
    }))

    q.patch({ text: 'x' })
    await flush()
    expect(query.value).toEqual({
      record: { a: '7' },
      other: 'keep',
      text: 'x',
    })

    q.replace({ text: 'y' })
    await flush()
    expect(query.value).toEqual({ other: 'keep', text: 'y' })
  })

  it('clears a composed param patched with an explicit undefined', async () => {
    const { query, build } = setup({
      record: { a: '7' },
    })
    const q = build(() => useQueryStates({ record }))

    q.patch({ record: undefined })
    await flush()

    expect(query.value).toEqual({})
    expect(q.values.record).toEqual({ a: 0, b: 100 })
  })
})

describe('write policy through every bound writer', () => {
  type Query = ReturnType<typeof composed>

  const composed = () => {
    const { build } = setup({ q: 'old' })
    const calls: Array<Record<string, unknown>> = []
    const query = build(() => useQueryStates(schema).use(core => ({
      api: {},
      pipeline: [
        core.pipeline.define('write', (values) => {
          calls.push({ ...values })
          return values
        }),
      ],
    })))

    return { query, calls }
  }

  it.each<{ name: string, write: (query: Query['query']) => void, expected: Record<string, unknown> }>([
    {
      name: 'patch',
      write: query => query.patch({ q: 'a', sort: 'b' }),
      expected: { q: 'a', sort: 'b' },
    },
    {
      name: 'replace',
      write: query => query.replace({ q: 'a', sort: 'b' }),
      expected: { q: 'a', sort: 'b' },
    },
    {
      name: 'a values map assignment',
      write: (query) => { query.values.q = 'a' },
      expected: { q: 'a' },
    },
    {
      name: 'toQueryRefs',
      write: (query) => { toQueryRefs(query).q.value = 'a' },
      expected: { q: 'a' },
    },
    {
      name: 'toQueryRef',
      write: (query) => { toQueryRef(query).value = { q: 'a', sort: 'b' } },
      expected: { q: 'a', sort: 'b' },
    },
  ])('applies the write callbacks once with the complete request for $name', async ({ write, expected }) => {
    const { query, calls } = composed()

    write(query)

    expect(calls).toHaveLength(1)
    expect(calls[0]).toEqual(expected)
    await flush()
  })

  it('applies the write callbacks once for a single-param setter', async () => {
    const { build } = setup({ q: 'old' })
    const calls: Array<Record<string, unknown>> = []
    const withWrite = defineQueryModule({
      state: core => ({
        api: {},
        pipeline: [
          core.pipeline.define('write', (values) => {
            calls.push({ ...values })
            return values
          }),
        ],
      }),
    })
    const q = build(() => useQueryState('q').use(withWrite()))

    q.set('a')

    expect(calls).toEqual([
      { value: 'a' },
    ])
    await flush()
  })

  const writers = [
    'patch',
    'replace',
    'single',
    'param ref',
    'whole ref',
  ] as const
  const policies = [
    {
      override: true,
      keep: true,
      expected: { other: 'keep' },
      subsequent: { other: 'keep', page: '1' },
    },
    {
      override: false,
      keep: false,
      expected: { other: 'keep', page: '1' },
      subsequent: { other: 'keep' },
    },
  ]

  it.each(writers.flatMap(writer => policies.map(policy => ({ writer, ...policy }))))(
    'applies clearOnDefault=$override through $writer without changing later writes',
    async ({ writer, override, keep, expected, subsequent }) => {
      const { query, navigate, run } = setup({ other: 'keep', page: '2' })
      const page = queryParam('page', codecs.integer.withDefault(1))
      const definition = keep
        ? page.keepOnDefault()
        : page
      const state = run(() => useQueryStates({ page: definition }))
      const options = { clearOnDefault: override, history: 'push' as const }

      switch (writer) {
        case 'patch':
          state.patch({ page: 1 }, options)
          break
        case 'replace':
          state.replace({ page: 1 }, options)
          break
        case 'single':
          run(() => useQueryState(definition)).set(1, options)
          break
        case 'param ref':
          toQueryRefs(state).page.set(1, options)
          break
        case 'whole ref':
          toQueryRef(state).set({ page: 1 }, options)
          break
      }
      await flush()

      expect(query.value).toEqual(expected)
      expect(navigate).toHaveBeenLastCalledWith(expected, { history: 'push', scroll: false })

      state.patch({ page: 1 })
      await flush()

      expect(query.value).toEqual(subsequent)
      expect(navigate).toHaveBeenLastCalledWith(subsequent, { scroll: false })
    },
  )
})
