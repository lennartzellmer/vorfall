import type { AnyDomainEvent, Subject } from '../types/index'
import type { AnyProjectionDefinition, EntityProjection, EntitySelection, EventTypeProjection, EventTypeSelection, ProjectionBase, ProjectionDefinition } from './utilsProjections.types'
import { projectionQueries } from './projectionQueries'

export { ProjectionNotRegisteredError } from './projectionQueries'

/**
 * Creates a projection definition for handling events and evolving state in a type safe manner.
 * @param config - The configuration for the projection definition
 * @param config.name - The name of the projection
 * @param config.canHandle - The event types the projection folds, from any stream carrying them.
 * Use this for projections that observe a chosen subset of events.
 * @param config.entity - The entity whose streams the projection folds completely: every event of
 * every stream under `<entity>/`. Use this for aggregate projections, whose `evolve` handles all
 * events of its own stream; there is no event type list that could drift from `evolve`.
 * @param config.evolve - Function to evolve the state based on an event
 * @param config.initialState - Function to create the initial state
 * @returns A projection definition object
 * @template TState - The type of the state
 * @template TEvent - The type of the event
 */
export function createProjectionDefinition<Name extends string, State extends object, Event extends AnyDomainEvent>(
  config: ProjectionBase<State, Name, Event> & EntitySelection,
): EntityProjection<State, Name, Event>
export function createProjectionDefinition<Name extends string, State extends object, Event extends AnyDomainEvent>(
  config: ProjectionBase<State, Name, Event> & EventTypeSelection<Event>,
): EventTypeProjection<State, Name, Event>
export function createProjectionDefinition<Name extends string, State extends object, Event extends AnyDomainEvent>(
  config: ProjectionDefinition<State, Name, Event>,
) {
  const projection = { ...config }
  if (config.entity !== undefined)
    return Object.assign(projection, projectionQueries<State>(projection, config.entity))

  return Object.assign(projection, {
    forEntity: (entity: string) => projectionQueries<State>(projection, entity),
  })
}

/**
 * Thrown when a projection's `evolve` returns `undefined` for an event, which
 * means it has no case for that event type. An entity-selected projection
 * receives every event of its streams, so a type missing from `evolve` would
 * otherwise leave the projection silently stale.
 */
export class UnhandledProjectionEventError extends Error {
  constructor(
    public readonly projectionName: string,
    public readonly eventType: string,
  ) {
    super(`Projection "${projectionName}" returned undefined for event type "${eventType}"; evolve must return a state or null for every event it receives`)
    this.name = 'UnhandledProjectionEventError'
  }
}

/**
 * The events of one append that a projection folds: all of them when the
 * stream belongs to the projection's entity, the ones whose type is listed in
 * `canHandle` otherwise. An empty result means the projection does not apply
 * to this append.
 * @param projection - The projection definition
 * @param streamSubject - The subject of the stream being appended to
 * @param events - The events being appended to that stream
 * @returns The events the projection folds, in append order
 */
export function selectEventsForProjection<TDomainEvent extends AnyDomainEvent>(
  projection: AnyProjectionDefinition,
  streamSubject: Subject,
  events: readonly TDomainEvent[],
): TDomainEvent[] {
  if (projection.entity !== undefined) {
    return streamSubject.startsWith(`${projection.entity}/`) ? [...events] : []
  }
  return events.filter(event => projection.canHandle.includes(event.type))
}
