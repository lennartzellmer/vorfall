import type { AnyProjectionDefinition } from '../utils/utilsProjections.types'
import type { EventStoreInstance } from './eventStoreFactory'

/**
 * The projections of the application, by projection name. Empty in vorfall:
 * every module that defines a projection adds its own by module augmentation,
 * so no module has to import all of them to type the event store.
 *
 * ```typescript
 * declare module 'vorfall' {
 *   interface ProjectionRegister {
 *     user: typeof user.projection
 *   }
 * }
 * ```
 *
 * The register is global to the program: `RegisteredEventStore` knows every
 * registered projection, wherever it is used.
 */
export interface ProjectionRegister {}

/** The projections of the register, as `createEventStore` takes them. */
export type RegisteredProjections = ReadonlyArray<
  Extract<ProjectionRegister[keyof ProjectionRegister], AnyProjectionDefinition>
>

/** The event store with every registered projection. */
export type RegisteredEventStore = EventStoreInstance<RegisteredProjections>

/**
 * Every registered projection under its own name. A missing, an additional or
 * a misnamed entry does not compile.
 */
export type CompleteProjectionRegister = {
  [TName in keyof ProjectionRegister]: ProjectionRegister[TName] & AnyProjectionDefinition & { name: TName }
}

/**
 * The projections for `createEventStore`, taken from the one place that knows
 * all of them. The compiler checks that the object holds exactly the
 * registered projections, so a projection that is registered but not passed
 * to the event store does not compile.
 * @param projections - Every registered projection under its own name
 * @returns The projections as `createEventStore` takes them
 */
export function registeredProjections<T extends CompleteProjectionRegister & object>(
  projections: T & Record<Exclude<keyof T, keyof ProjectionRegister>, never>,
): RegisteredProjections {
  return Object.values(projections)
}
