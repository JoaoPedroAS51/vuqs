import type { QueryAdapter } from '../runtime/adapter'
import type { DebugEventCode, DebugEventMap, LogDebugCode, WarnDebugCode } from './events'
import type { DebugSnapshotByKind, DebugSnapshotKind } from './snapshot'
import { DEFAULT_HISTORY_LIMIT, HistoryBuffer } from './history'
import { deepFreeze, normalizeForHistory } from './normalize'

// Event contracts

/**
 * The version of the structured debug protocol (the {@link DebugEvent} envelope plus
 * the event payload shapes). A consumer such as `@vuqs/devtools` reads it on attach to
 * detect a mismatched core and degrade gracefully. Bump it on any breaking change to
 * the envelope or a payload shape.
 */
export const DEBUG_PROTOCOL_VERSION = 1

/** The severity of a debug event. */
export type DebugLevel = 'debug' | 'warn'

/**
 * Correlation dimensions attached to an event so a consumer can group related events.
 */
export interface DebugContext {
  readonly runtimeId?: string
  readonly bindingId?: string
  readonly transactionIds?: readonly number[]
  readonly batchId?: number
}

/**
 * The context a call site may supply. `runtimeId` is filled in by the channel and can
 * never be set at the call site, so it cannot diverge from the channel it was emitted
 * on.
 */
export type DebugEmissionContext = Omit<DebugContext, 'runtimeId'>

/**
 * A single structured debug event. Frozen before it reaches any reporter.
 */
export interface DebugEvent {
  readonly code: string
  readonly scope: string
  readonly level: DebugLevel
  /** Global monotonic sequence assigned by the hub, so events from every channel share one order. */
  readonly seq: number
  /** Epoch milliseconds (`Date.now()`), available in every environment. */
  readonly timestamp: number
  /** High-resolution time (`performance.now()`) when available; for fine-grained timelines. */
  readonly monotonicTime?: number
  readonly context?: DebugContext
  readonly data: unknown
}

/** Discriminated union for consumers that understand this protocol version's codes. */
export type KnownDebugEvent = {
  [Code in DebugEventCode]: Omit<DebugEvent, 'code' | 'scope' | 'data'> & {
    readonly code: Code
    readonly scope: Code extends `${infer Scope}:${string}` ? Scope : string
    readonly data: DebugEventMap[Code]
  }
}[DebugEventCode]

/** A consumer of debug events. */
export type Reporter = (event: DebugEvent) => void

/** Options for a channel-bound {@link DebugChannelHandle.addReporter}. */
export interface ChannelReporterOptions {
  /** Replay the channel's retained history to this reporter before it starts receiving live events. */
  replay?: boolean
}

/** Options for a channel-bound {@link DebugChannelHandle.retainHistory}. */
export interface ChannelHistoryOptions {
  /** Most events to retain while this lease is held. */
  limit?: number
}

/** Options for {@link addDebugReporter}. */
export interface AddReporterOptions extends ChannelReporterOptions {
  /** Attach to a specific channel instead of the global hub. */
  channel?: DebugChannelHandle
}

/** Options for {@link retainDebugHistory}. */
export interface RetainHistoryOptions extends ChannelHistoryOptions {
  /** Retain on a specific channel instead of the global hub. */
  channel?: DebugChannelHandle
}

/**
 * The observation surface of a debug channel exposed to consumers.
 */
export interface DebugChannelHandle {
  readonly runtimeId?: string
  /**
   * Attaches a reporter to this channel.
   *
   * @returns A function that removes this reporter.
   */
  addReporter: (reporter: Reporter, options?: ChannelReporterOptions) => () => void
  /**
   * Retains channel events for replay.
   *
   * @returns A function that releases this history retention request.
   */
  retainHistory: (options?: ChannelHistoryOptions) => () => void
  /**
   * Registers a snapshot source on this channel.
   *
   * @returns A function that unregisters this source.
   */
  registerSnapshotSource: <Kind extends DebugSnapshotKind>(kind: Kind, describe: () => DebugSnapshotByKind[Kind]) => () => void
}

// Snapshot sources

interface SnapshotSource {
  readonly kind: DebugSnapshotKind
  readonly describe: () => DebugSnapshotByKind[DebugSnapshotKind]
  readonly context?: DebugEmissionContext
}

/** A described subsystem, kept typed by its kind even when its source throws. */
export type SnapshotEntry = {
  [Kind in DebugSnapshotKind]: {
    readonly kind: Kind
    readonly value: DebugSnapshotByKind[Kind] | undefined
    readonly context?: DebugEmissionContext
  }
}[DebugSnapshotKind]

type EmissionArgs<Code extends DebugEventCode> = DebugEventMap[Code] extends undefined
  ? [payload?: undefined, context?: DebugEmissionContext]
  : [payload: DebugEventMap[Code], context?: DebugEmissionContext]

// Reporters

// A registry of reporters plus a history buffer, shared by every channel and the hub.
class ReporterSet {
  private readonly reporters = new Set<Reporter>()
  readonly history = new HistoryBuffer<DebugEvent>()

  armed(): boolean {
    return this.reporters.size > 0 || this.history.leased()
  }

  add(reporter: Reporter, replay: boolean): () => void {
    if (replay) {
      for (const event of this.history.snapshot()) {
        safeDeliver(reporter, event)
      }
    }

    this.reporters.add(reporter)

    return () => {
      this.reporters.delete(reporter)
    }
  }

  deliver(event: DebugEvent): void {
    // Snapshot the set so a reporter that (un)subscribes mid-dispatch cannot disturb this pass.
    for (const reporter of [...this.reporters]) {
      safeDeliver(reporter, event)
    }
  }
}

// Event delivery

interface EmissionDraft {
  channel: DebugChannel
  code: string
  level: DebugLevel
  payload: unknown
  context?: DebugEmissionContext
}

// Capture retained data before invoking reporters so their mutations cannot alter history.
class DebugHub {
  private readonly consumers = new ReporterSet()
  private readonly channels = new Set<WeakRef<DebugChannel>>()
  // Remove collected channels' wrappers to avoid accumulating dead WeakRefs.
  /* v8 ignore start */
  private readonly finalizer = new FinalizationRegistry<WeakRef<DebugChannel>>(
    ref => this.channels.delete(ref),
  )
  /* v8 ignore stop */

  private readonly queue: EmissionDraft[] = []
  private cursor = 0
  private seq = 0
  private dispatching = false

  armed(): boolean {
    return this.consumers.armed()
  }

  registerChannel(channel: DebugChannel): void {
    const ref = new WeakRef(channel)
    this.channels.add(ref)
    this.finalizer.register(channel, ref)
  }

  addReporter(reporter: Reporter, replay: boolean): () => void {
    return this.consumers.add(reporter, replay)
  }

  retainHistory(limit: number): () => void {
    return this.consumers.history.retain(limit)
  }

  enqueue(draft: EmissionDraft): void {
    this.queue.push(draft)

    if (this.dispatching) {
      return
    }

    this.dispatching = true

    try {
      // Advance a read cursor rather than `shift()`, so a large reentrant burst dequeues
      // in O(1) per draft instead of O(n) per shift.
      while (this.cursor < this.queue.length) {
        this.process(this.queue[this.cursor++]!)
      }
    }
    finally {
      this.queue.length = 0
      this.cursor = 0
      this.dispatching = false
    }
  }

  liveChannels(): DebugChannel[] {
    const alive: DebugChannel[] = []

    for (const ref of this.channels) {
      const channel = ref.deref()

      /* v8 ignore next 3 -- a collected channel is pruned by the FinalizationRegistry; reaching it here is a GC-timing fallback that cannot be forced in a test */
      if (channel === undefined) {
        this.channels.delete(ref)
      }
      else {
        alive.push(channel)
      }
    }

    return alive
  }

  private process(draft: EmissionDraft): void {
    const separator = draft.code.indexOf(':')
    /* v8 ignore next -- every catalog code is `scope:name`, so `:` is always present */
    const scope = separator === -1
      ? draft.code
      : draft.code.slice(0, separator)

    const event: DebugEvent = Object.freeze({
      code: draft.code,
      scope,
      level: draft.level,
      seq: this.seq++,
      timestamp: Date.now(),
      monotonicTime: nowMonotonic(),
      context: buildContext(draft.channel.runtimeId, draft.context),
      data: draft.payload,
    })

    this.record(draft.channel, event)

    draft.channel.deliverLocal(event)
    this.consumers.deliver(event)
  }

  private record(channel: DebugChannel, event: DebugEvent): void {
    if (!channel.reporterSet.history.leased() && !this.consumers.history.leased()) {
      return
    }

    let normalized: DebugEvent

    try {
      // Deep-freeze the payload as well as the envelope: the record is stored once and
      // shared by both history buffers and every replay, so mutable `data` would allow one
      // reporter to corrupt what the next one replays.
      normalized = Object.freeze({
        ...event,
        data: deepFreeze(normalizeForHistory(event.data)),
      })
    }
    catch {
      normalized = Object.freeze({ ...event, data: '[Unnormalizable]' })
    }

    channel.reporterSet.history.add(normalized)
    this.consumers.history.add(normalized)
  }
}

const hub = new DebugHub()

// Channels

/**
 * A per-runtime (or the global-fallback) debug channel. Core subsystems hold the
 * concrete channel to emit; consumers receive only its {@link DebugChannelHandle}.
 *
 * @internal
 */
export class DebugChannel implements DebugChannelHandle {
  readonly runtimeId?: string
  /** @internal */
  readonly reporterSet = new ReporterSet()
  private readonly snapshotSources = new Set<SnapshotSource>()

  constructor(runtimeId?: string) {
    this.runtimeId = runtimeId
    hub.registerChannel(this)
  }

  debug<Code extends LogDebugCode>(code: Code, ...args: EmissionArgs<Code>): void {
    emit(this, code, 'debug', args[0], args[1])
  }

  warn<Code extends WarnDebugCode>(code: Code, ...args: EmissionArgs<Code>): void {
    emit(this, code, 'warn', args[0], args[1])
  }

  addReporter(reporter: Reporter, options: ChannelReporterOptions = {}): () => void {
    return this.reporterSet.add(reporter, options.replay ?? false)
  }

  retainHistory(options: ChannelHistoryOptions = {}): () => void {
    return this.reporterSet.history.retain(options.limit ?? DEFAULT_HISTORY_LIMIT)
  }

  registerSnapshotSource<Kind extends DebugSnapshotKind>(
    kind: Kind,
    describe: () => DebugSnapshotByKind[Kind],
    context?: DebugEmissionContext,
  ): () => void {
    const source: SnapshotSource = { kind, describe, context }
    this.snapshotSources.add(source)

    return () => {
      this.snapshotSources.delete(source)
    }
  }

  /** @internal */
  deliverLocal(event: DebugEvent): void {
    this.reporterSet.deliver(event)
  }

  /** @internal */
  armed(): boolean {
    return this.reporterSet.armed() || hub.armed()
  }

  /** @internal */
  describeSources(): SnapshotEntry[] {
    const entries: SnapshotEntry[] = []

    for (const { kind, describe, context } of this.snapshotSources) {
      try {
        entries.push({
          kind,
          value: describe(),
          context,
        } as SnapshotEntry)
      }
      catch {
        entries.push({ kind, value: undefined, context })
      }
    }

    return entries
  }
}

// A channel handle with a fixed emission context.
class DebugTarget implements DebugChannelHandle {
  constructor(readonly channel: DebugChannel, readonly base: DebugEmissionContext) {}

  get runtimeId(): string | undefined {
    return this.channel.runtimeId
  }

  addReporter(reporter: Reporter, options?: ChannelReporterOptions): () => void {
    return this.channel.addReporter(reporter, options)
  }

  retainHistory(options?: ChannelHistoryOptions): () => void {
    return this.channel.retainHistory(options)
  }

  registerSnapshotSource<Kind extends DebugSnapshotKind>(kind: Kind, describe: () => DebugSnapshotByKind[Kind]): () => void {
    return this.channel.registerSnapshotSource(kind, describe, this.base)
  }
}

// Channel registry

/**
 * The fallback channel for diagnostics emitted without a runtime in scope (a standalone
 * codec, a missing adapter). Events here are not isolated to any request.
 *
 * @internal
 */
export const globalDebugChannel = new DebugChannel()

const channelsByAdapter = new WeakMap<object, DebugChannel>()

let adapterSeq = 0

/**
 * Creates a debug channel bound to a runtime identity. Each `QueryRuntime` owns one.
 *
 * @internal
 */
export function createDebugChannel(runtimeId: string): DebugChannel {
  return new DebugChannel(runtimeId)
}

/**
 * Gets or creates an adapter's debug channel.
 *
 * @returns The same channel for subsequent calls with the same adapter identity.
 *
 * @internal
 */
export function debugChannelForAdapter(adapter: object): DebugChannel {
  let channel = channelsByAdapter.get(adapter)

  if (channel === undefined) {
    channel = new DebugChannel(`rt${(adapterSeq++).toString(36)}`)
    channelsByAdapter.set(adapter, channel)
  }

  return channel
}

/**
 * Selects an adapter's debug channel.
 *
 * @param adapter - The query adapter whose events to select.
 * @returns A stable handle for observing the adapter's events and history.
 */
export function getDebugChannel(adapter: QueryAdapter): DebugChannelHandle {
  return debugChannelForAdapter(adapter)
}

/**
 * Binds a base context to a channel.
 *
 * @returns A handle whose emissions include the bound context.
 *
 * @internal
 */
export function bindDebugTarget(channel: DebugChannelHandle, base: DebugEmissionContext): DebugChannelHandle {
  return new DebugTarget(channel as DebugChannel, base)
}

/**
 * Resolves a channel handle.
 *
 * @returns The associated channel, or `undefined` for an unrecognized handle.
 *
 * @internal
 */
export function resolveDebugChannel(handle?: DebugChannelHandle): DebugChannel | undefined {
  if (handle instanceof DebugTarget) {
    return handle.channel
  }

  if (handle instanceof DebugChannel) {
    return handle
  }

  return undefined
}

// Observation

/**
 * Registers a debug event reporter.
 * Removing a reporter does not affect other reporters.
 *
 * @param reporter - Invoked with each event. A throw is caught and never propagates.
 * @param options - `replay` to receive retained history first; `channel` to observe a
 *   single channel instead of the global hub.
 * @returns A function that detaches the reporter.
 */
export function addDebugReporter(reporter: Reporter, options: AddReporterOptions = {}): () => void {
  if (options.channel !== undefined) {
    return options.channel.addReporter(reporter, { replay: options.replay })
  }

  return hub.addReporter(reporter, options.replay ?? false)
}

/**
 * Retains debug events for replay.
 *
 * The buffer uses the largest active lease limit. Releasing that lease
 * shrinks the buffer to the largest remaining limit.
 *
 * @param options - `limit` for the retained count; `channel` to retain a single
 *   channel's history instead of the global hub's.
 * @returns A function that releases the lease.
 */
export function retainDebugHistory(options: RetainHistoryOptions = {}): () => void {
  if (options.channel !== undefined) {
    return options.channel.retainHistory({ limit: options.limit })
  }

  return hub.retainHistory(options.limit ?? DEFAULT_HISTORY_LIMIT)
}

/**
 * Reports whether debug observation is active for a channel (or globally). Emit call
 * sites on hot paths guard their payload construction with this.
 *
 * @param channel - The channel to check; omit to check the global hub only.
 */
export function isDebugArmed(channel?: DebugChannelHandle): boolean {
  const concrete = resolveDebugChannel(channel)

  return concrete === undefined
    ? hub.armed()
    : concrete.armed()
}

/**
 * Lists the channels available for snapshot aggregation.
 *
 * @returns The fallback channel and runtime channels still alive.
 *
 * @internal
 */
export function liveDebugChannels(): DebugChannel[] {
  return hub.liveChannels()
}

// Emission

/**
 * Emits a debug event with the handle's bound context applied.
 *
 * @internal
 */
export function emitDebug<Code extends LogDebugCode>(channel: DebugChannelHandle, code: Code, ...args: EmissionArgs<Code>): void {
  const { channel: concrete, base } = resolveEmit(channel)
  emit(concrete, code, 'debug', args[0], mergeContext(base, args[1]))
}

/**
 * The warn-level counterpart of {@link emitDebug}.
 *
 * @internal
 */
export function emitWarn<Code extends WarnDebugCode>(channel: DebugChannelHandle, code: Code, ...args: EmissionArgs<Code>): void {
  const { channel: concrete, base } = resolveEmit(channel)
  emit(concrete, code, 'warn', args[0], mergeContext(base, args[1]))
}

function emit(channel: DebugChannel | undefined, code: string, level: DebugLevel, payload: unknown, context?: DebugEmissionContext): void {
  // Fast path: no resolvable channel, or nothing armed on it or the hub, so skip all work.
  if (channel === undefined || !channel.armed()) {
    return
  }

  hub.enqueue({
    channel,
    code,
    level,
    payload,
    context,
  })
}

function resolveEmit(sink: DebugChannelHandle): { channel: DebugChannel | undefined, base?: DebugEmissionContext } {
  // Reuse the one handle→channel resolver; only the base context is target-specific.
  return {
    channel: resolveDebugChannel(sink),
    base: sink instanceof DebugTarget
      ? sink.base
      : undefined,
  }
}

function mergeContext(base: DebugEmissionContext | undefined, context: DebugEmissionContext | undefined): DebugEmissionContext | undefined {
  if (base === undefined) {
    return context
  }

  if (context === undefined) {
    return base
  }

  // The base (binding) context is spread last, so a call site cannot override it.
  return {
    ...context,
    ...base,
  }
}

function buildContext(runtimeId: string | undefined, emission?: DebugEmissionContext): DebugContext | undefined {
  const context: { -readonly [Key in keyof DebugContext]: DebugContext[Key] } = {}

  if (runtimeId !== undefined) {
    context.runtimeId = runtimeId
  }

  if (emission !== undefined) {
    if (emission.bindingId !== undefined) {
      context.bindingId = emission.bindingId
    }

    if (emission.transactionIds !== undefined) {
      // Clone so a later mutation of the caller's array cannot rewrite retained history.
      context.transactionIds = Object.freeze([...emission.transactionIds])
    }

    if (emission.batchId !== undefined) {
      context.batchId = emission.batchId
    }
  }

  return Object.keys(context).length > 0
    ? Object.freeze(context)
    : undefined
}

function safeDeliver(reporter: Reporter, event: DebugEvent): void {
  try {
    reporter(event)
  }
  catch (error) {
    // A throwing reporter must never break the app or the other reporters.

    console.error(`[vuqs] error in debug reporter for "${event.code}"`, error)
  }
}

function nowMonotonic(): number | undefined {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : undefined
}
