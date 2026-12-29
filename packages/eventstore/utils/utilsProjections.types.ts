import type { Condition, Document } from 'mongodb'
import type { EventStore } from '../eventStore/eventStoreFactory'
import type { AnyDomainEvent, Brand, DomainEvent, MaybeAwait } from '../types/index'

export type MessageTypeOf<T extends AnyDomainEvent> = T['type']

export type CanHandle<T extends AnyDomainEvent> = MessageTypeOf<T>[]

/**
 * Selects a projection's events by type: it folds the listed event types from
 * any stream that carries one of them. For projections that observe a chosen
 * subset of events.
 */
export interface EventTypeSelection<TEventType extends AnyDomainEvent> {
  canHandle: CanHandle<TEventType>
  entity?: undefined
}

/**
 * Selects a projection's events by entity: it folds every event of every
 * stream whose subject starts with `<entity>/`. For aggregate projections,
 * whose `evolve` handles all events of their own stream; there is no event
 * type list that could drift from `evolve`.
 */
export interface EntitySelection {
  entity: string
  canHandle?: undefined
}

export interface ProjectionBase<
  TState,
  TName extends string = string,
  TEventType extends AnyDomainEvent = AnyDomainEvent,
> {
  name: TName
  /**
   * `state` is `initialState()` when the projection is absent, whether it
   * never materialised or an earlier `evolve` removed it; it is `null` only
   * when `initialState()` returns null. Returning `null` removes the
   * projection: the event store unsets `projections.<name>` instead of
   * persisting a null value, and the next applicable event starts again from
   * `initialState()`, however the events are batched.
   */
  evolve: (state: TState | null, event: TEventType) => TState | null
  initialState: () => TState | null
}

export type ProjectionDefinition<
  TState,
  TName extends string = string,
  TEventType extends AnyDomainEvent = AnyDomainEvent,
> = ProjectionBase<TState, TName, TEventType> & (EventTypeSelection<TEventType> | EntitySelection)

export type AnyProjectionDefinition = ProjectionDefinition<any, any, any>

/**
 * The `projections` sub-document as it is actually persisted: every key is
 * optional, because a projection only materialises once it has handled an
 * applicable event (and disappears again when `evolve` returns `null`).
 */
export type ProjectionStates<TProjections extends readonly AnyProjectionDefinition[]> = {
  [K in TProjections[number] as K['name']]?: NonNullable<ReturnType<K['evolve']>>
}

export type MongoDBWithNullableDocumentEvolve<
  Doc extends Document,
  EventType extends DomainEvent,
> = (
  document: Doc | null,
  event: EventType,
) => MaybeAwait<Doc | null>

// MongoDB traverses arrays of documents without requiring an array index.
// Bound recursion so self-referencing state types remain usable.
type ElementOf<T> = T extends readonly (infer Item)[] ? Item : T
type StatePath<T, Depth extends 1[] = []> = Depth['length'] extends 6 ? never
  : T extends Date | RegExp | Uint8Array ? never
    : T extends object ? {
      [K in keyof T & string]: K | `${K}.${StatePath<ElementOf<T[K]>, [...Depth, 1]>}`
    }[keyof T & string] : never

type PathValue<T, Path extends string> = T extends unknown
  ? Path extends keyof T ? T[Path]
    : Path extends `${infer Key}.${infer Tail}`
      ? Key extends keyof T ? PathValue<ElementOf<T[Key]>, Tail> : never
      : never
  : never

export type ProjectionFilter<TState> = {
  [K in StatePath<TState>]?: Condition<PathValue<TState, K>>
} & {
  $and?: ProjectionFilter<TState>[]
  $or?: ProjectionFilter<TState>[]
  $nor?: ProjectionFilter<TState>[]
}

export type ProjectionSort<TState> = Partial<Record<StatePath<TState>, 1 | -1>>

export interface ProjectionFilterOptions<TState> {
  filter?: ProjectionFilter<TState>
}

export interface ProjectionFindOptions<TState> extends ProjectionFilterOptions<TState> {
  sort?: ProjectionSort<TState>
}

export interface ProjectionFindManyOptions<TState> extends ProjectionFindOptions<TState> {
  skip?: number
  limit?: number
}

export interface ProjectionQueries<TState> {
  findById: (store: EventStore, id: string) => Promise<TState | null>
  findOne: (store: EventStore, options?: ProjectionFindOptions<TState>) => Promise<TState | null>
  findMany: (store: EventStore, options?: ProjectionFindManyOptions<TState>) => Promise<TState[]>
  count: (store: EventStore, options?: ProjectionFilterOptions<TState>) => Promise<number>
}

type EntityOf<TSubject> = TSubject extends Brand<infer Value, 'Subject'>
  ? Value extends `${infer Entity}/${string}` ? Entity : string
  : string

export type EntityProjection<TState, TName extends string, TEvent extends AnyDomainEvent>
  = ProjectionBase<TState, TName, TEvent> & EntitySelection & ProjectionQueries<TState>

export type EventTypeProjection<TState, TName extends string, TEvent extends AnyDomainEvent>
  = ProjectionBase<TState, TName, TEvent> & EventTypeSelection<TEvent> & {
    forEntity: (entity: EntityOf<TEvent['subject']>) => ProjectionQueries<TState>
  }
