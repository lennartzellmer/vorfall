import type { EventStore } from '../eventStore/eventStoreFactory'
import type { AnyProjectionDefinition, ProjectionFilter, ProjectionQueries, ProjectionSort } from './utilsProjections.types'
import { bySubject } from '../eventStore/eventStreamDocument'
import { transformFilterForNestedPath } from './utilsMongoFilter'
import { createStreamSubject } from './utilsSubject'

export class ProjectionNotRegisteredError extends Error {
  constructor(public readonly projectionName: string) {
    super(`Projection "${projectionName}" is not registered in this event store`)
    this.name = 'ProjectionNotRegisteredError'
  }
}

/** Thrown when a query names an entity that cannot select a collection. */
export class InvalidEntityNameError extends Error {
  constructor(public readonly entity: string) {
    super(`Invalid entity name "${entity}"`)
    this.name = 'InvalidEntityNameError'
  }
}

export function projectionQueries<TState>(projection: AnyProjectionDefinition, entity: string): ProjectionQueries<TState> {
  const path = `projections.${projection.name}`
  const fields = { [path]: 1, _id: 0 }
  interface Row { projections: Record<string, TState> }

  function collection(store: EventStore) {
    if (!store.hasProjection(projection))
      throw new ProjectionNotRegisteredError(projection.name)
    if (!entity || entity.includes('/'))
      throw new InvalidEntityNameError(entity)
    return store.getCollectionByEntity(entity)
  }

  function where(filter?: ProjectionFilter<TState>) {
    const exists = { [path]: { $exists: true } }
    return filter ? { $and: [exists, transformFilterForNestedPath(filter, path)] } : exists
  }

  function sortBy(sort?: ProjectionSort<TState>) {
    return sort ? transformFilterForNestedPath(sort, path) : {}
  }

  return {
    async findById(store, id) {
      const subject = createStreamSubject(`${entity}/${id}` as `${string}/${string}`)
      const row = await collection(store).findOne<Row>(bySubject(subject), { projection: fields, useBigInt64: true })
      return row?.projections?.[projection.name] ?? null
    },
    async findOne(store, { filter, sort } = {}) {
      const row = await collection(store).findOne<Row>(where(filter), {
        projection: fields,
        useBigInt64: true,
        sort: sortBy(sort),
      })
      return row?.projections?.[projection.name] ?? null
    },
    async findMany(store, { filter, sort, skip = 0, limit = 0 } = {}) {
      const rows = await collection(store).find<Row>(where(filter), {
        projection: fields,
        useBigInt64: true,
        sort: sortBy(sort),
        skip,
        limit,
      }).toArray()
      return rows.map(row => row.projections[projection.name]!)
    },
    async count(store, { filter } = {}) {
      return collection(store).countDocuments(where(filter))
    },
  }
}
