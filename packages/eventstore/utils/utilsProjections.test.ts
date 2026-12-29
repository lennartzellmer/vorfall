import type { EventStoreInstance } from '../eventStore/eventStoreFactory'
import type { DomainEvent } from '../types'
import { MongoMemoryReplSet } from 'mongodb-memory-server'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createEventStore, DuplicateProjectionNameError } from '../eventStore/eventStoreFactory'
import { defineAggregate } from './utilsAggregate'
import { createDomainEvent } from './utilsEventStore'
import { InvalidEntityNameError, ProjectionNotRegisteredError } from './utilsProjectionQueries'
import { createProjectionDefinition, selectEventsForProjection } from './utilsProjections'
import { createSubject } from './utilsSubject'

describe('createProjectionDefinition', () => {
  it('should create a type save projection definition', async () => {
    type TestEventOne = DomainEvent<'test.eventOne', {
      value: string
    }, undefined>

    type TestEventTwo = DomainEvent<'test.eventTwo', {
      value: string
    }, undefined>

    type TestEvents = TestEventOne | TestEventTwo

    const evolve = (state: { value: string } | null, event: TestEvents) => {
      if (!state)
        return { value: event.data.value }
      return { ...state, value: event.data.value }
    }

    const projectionDefinition = createProjectionDefinition({
      name: 'testProjection',
      evolve,
      canHandle: ['test.eventOne', 'test.eventTwo'],
      initialState: () => ({ value: '' }),
    })

    expect(projectionDefinition.name).toBe('testProjection')
    expect(projectionDefinition.canHandle).toEqual(['test.eventOne', 'test.eventTwo'])
    expect(projectionDefinition.evolve).toBeDefined()
    expect(projectionDefinition.initialState).toBeDefined()
  })

  it('should create a projection selected by entity instead of event types', () => {
    type TestEvent = DomainEvent<'test.eventOne', { value: string }, undefined>

    const projectionDefinition = createProjectionDefinition({
      name: 'testProjection',
      entity: 'test',
      evolve: (state: { value: string } | null, event: TestEvent) => ({ value: event.data.value }),
      initialState: () => ({ value: '' }),
    })

    expect(projectionDefinition.entity).toBe('test')
    expect(projectionDefinition.canHandle).toBeUndefined()
  })

  it('should keep canHandle when entity is present but undefined', () => {
    type TestEvent = DomainEvent<'test.eventOne', { value: string }, undefined>

    const projectionDefinition = createProjectionDefinition({
      name: 'testProjection',
      canHandle: ['test.eventOne'],
      entity: undefined,
      evolve: (state: { value: string } | null, event: TestEvent) => ({ value: event.data.value }),
      initialState: () => ({ value: '' }),
    })

    expect(projectionDefinition.canHandle).toEqual(['test.eventOne'])
    expect(projectionDefinition.entity).toBeUndefined()
  })
})

describe('selectEventsForProjection', () => {
  const userSubject = createSubject('user/1')
  const orderSubject = createSubject('order/1')
  const created = createDomainEvent({ type: 'user.created', subject: userSubject, data: { name: 'A' } })
  const renamed = createDomainEvent({ type: 'user.renamed', subject: userSubject, data: { name: 'B' } })
  const evolve = (state: { count: number } | null) => ({ count: (state?.count ?? 0) + 1 })
  const initialState = () => ({ count: 0 })

  it('should select every event of a stream that belongs to the projection entity', () => {
    const projection = createProjectionDefinition({ name: 'users', entity: 'user', evolve, initialState })

    expect(selectEventsForProjection(projection, userSubject, [created, renamed])).toEqual([created, renamed])
  })

  it('should select nothing from a stream of another entity', () => {
    const projection = createProjectionDefinition({ name: 'orders', entity: 'order', evolve, initialState })

    expect(selectEventsForProjection(projection, userSubject, [created, renamed])).toEqual([])
    expect(selectEventsForProjection(projection, orderSubject, [])).toEqual([])
  })

  it('should select only the listed event types for a canHandle projection', () => {
    const projection = createProjectionDefinition({ name: 'renames', canHandle: ['user.renamed'], evolve, initialState })

    expect(selectEventsForProjection(projection, userSubject, [created, renamed])).toEqual([renamed])
  })
})

describe('aggregate projection queries', () => {
  let replSet: MongoMemoryReplSet
  let eventStore: EventStoreInstance<typeof projectionDefinition[]>
  let connectionString: string

  const testSubject = createSubject('recepie/123')
  const testEvent = createDomainEvent({
    type: 'recepie.salt.added',
    subject: testSubject,
    data: { amount: 1 },
  })

  const { projection: projectionDefinition } = defineAggregate({
    name: 'recepie',
    evolve: (_state: { saltAdded: number } | null, event: typeof testEvent) => ({ saltAdded: event.data.amount }),
  })

  beforeAll(async () => {
    // Start in-memory MongoDB replica set for transaction support
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1 }, // Single member: transactions work, elections cannot happen
    })
    connectionString = replSet.getUri()
    eventStore = createEventStore({ connectionString, projections: [projectionDefinition] })
    await eventStore.getInstanceMongoClientWrapper().waitForConnection()
  })

  afterEach(async () => {
    // Clean up collections between tests
    const db = eventStore.getInstanceMongoClientWrapper().getDatabase()
    const collections = await db.collections()
    for (const collection of collections) {
      await collection.drop()
    }
  })

  afterAll(async () => {
    await eventStore.getInstanceMongoClientWrapper().close()
    await replSet.stop()
  })

  it('returns the state by id or null for a missing stream', async () => {
    await eventStore.appendOrCreateStream([testEvent], { expectedVersions: 'any' })
    expect(await projectionDefinition.findById(eventStore, '123')).toEqual({ saltAdded: 1 })
    expect(await projectionDefinition.findById(eventStore, '456')).toBeNull()
    await expect(projectionDefinition.findById(eventStore, '123/invalid')).rejects.toThrow()
  })

  it('applies the same filter to single, list and count queries', async () => {
    await eventStore.appendOrCreateStream([testEvent], { expectedVersions: 'any' })
    const filter = { saltAdded: { $gt: 0 } }
    expect(await projectionDefinition.findOne(eventStore, { filter })).toEqual({ saltAdded: 1 })
    expect(await projectionDefinition.findOne(eventStore, { filter: { saltAdded: 2 } })).toBeNull()
    expect(await projectionDefinition.findMany(eventStore, { filter })).toEqual([{ saltAdded: 1 }])
    expect(await projectionDefinition.count(eventStore, { filter })).toBe(1)
    expect(await projectionDefinition.count(eventStore, { filter: { saltAdded: 2 } })).toBe(0)
  })

  it('rejects a different definition even when it shares the registered name', async () => {
    const { projection } = defineAggregate({ name: 'recepie', evolve: () => ({ other: true }) })
    await expect(projection.findById(eventStore, '123')).rejects.toThrow(ProjectionNotRegisteredError)
    await expect(projection.findOne(eventStore)).rejects.toThrow(ProjectionNotRegisteredError)
    await expect(projection.findMany(eventStore)).rejects.toThrow(ProjectionNotRegisteredError)
    await expect(projection.count(eventStore)).rejects.toThrow(ProjectionNotRegisteredError)
  })

  it('rejects entity names that cannot select a collection', async () => {
    const byType = createProjectionDefinition({
      name: 'byType',
      canHandle: ['test.eventOne'],
      evolve: (_state: { seen: boolean } | null, _event: DomainEvent<'test.eventOne', { value: string }, undefined>) => ({ seen: true }),
      initialState: () => null,
    })
    const store = createEventStore({ connectionString, projections: [byType] })
    try {
      await expect(byType.forEntity('a/b').count(store)).rejects.toThrow(InvalidEntityNameError)
      await expect(byType.forEntity('').count(store)).rejects.toThrow(InvalidEntityNameError)
    }
    finally {
      await store.getInstanceMongoClientWrapper().close()
    }
  })

  it('rejects queries against a store with no projections', async () => {
    const empty = createEventStore({ connectionString })
    try {
      await expect(projectionDefinition.count(empty)).rejects.toThrow(ProjectionNotRegisteredError)
    }
    finally {
      await empty.getInstanceMongoClientWrapper().close()
    }
  })

  it('rejects duplicate names when creating the store', () => {
    const other = defineAggregate({ name: 'recepie', evolve: () => ({}) })
    expect(() => createEventStore({ connectionString, projections: [projectionDefinition, other.projection] }))
      .toThrow(DuplicateProjectionNameError)
  })
})

describe('projection deletion via null evolve return', () => {
  let replSet: MongoMemoryReplSet
  let eventStore: EventStoreInstance<typeof projectionDefinition[]>
  let connectionString: string

  type SaltAddedEvent = DomainEvent<'recepie.salt.added', { amount: number }, undefined>
  type SaltRemovedEvent = DomainEvent<'recepie.salt.removed', undefined, undefined>
  type TestEvents = SaltAddedEvent | SaltRemovedEvent

  const projectionDefinition = createProjectionDefinition({
    name: 'testProjection',
    evolve: (state: { saltAdded: number } | null, event: TestEvents) => {
      if (event.type === 'recepie.salt.removed')
        return null
      if (!state)
        return { saltAdded: event.data.amount }
      return { ...state, saltAdded: state.saltAdded + event.data.amount }
    },
    canHandle: ['recepie.salt.added', 'recepie.salt.removed'],
    initialState: () => null,
  })

  beforeAll(async () => {
    // Start in-memory MongoDB replica set for transaction support
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1 }, // Single member: transactions work, elections cannot happen
    })
    connectionString = replSet.getUri()
    eventStore = createEventStore({ connectionString, projections: [projectionDefinition] })
    await eventStore.getInstanceMongoClientWrapper().waitForConnection()
  })

  afterEach(async () => {
    // Clean up collections between tests
    const db = eventStore.getInstanceMongoClientWrapper().getDatabase()
    const collections = await db.collections()
    for (const collection of collections) {
      await collection.drop()
    }
  })

  afterAll(async () => {
    await eventStore.getInstanceMongoClientWrapper().close()
    await replSet.stop()
  })

  it('should no longer find a deleted projection by id', async () => {
    const testSubject = createSubject('recepie/555')

    await eventStore.appendOrCreateStream([
      createDomainEvent({ type: 'recepie.salt.added', subject: testSubject, data: { amount: 1 } }),
    ], { expectedVersions: 'any' })
    await eventStore.appendOrCreateStream([
      createDomainEvent({ type: 'recepie.salt.removed', subject: testSubject }),
    ], { expectedVersions: 'any' })

    const projection = await projectionDefinition.forEntity('recepie').findById(eventStore, '555')

    expect(projection).toBeNull()
  })

  it('should exclude a deleted projection from lists and counts', async () => {
    const keptSubject = createSubject('recepie/601')
    const deletedSubject = createSubject('recepie/602')

    await eventStore.appendOrCreateStream([
      createDomainEvent({ type: 'recepie.salt.added', subject: keptSubject, data: { amount: 1 } }),
    ], { expectedVersions: 'any' })
    await eventStore.appendOrCreateStream([
      createDomainEvent({ type: 'recepie.salt.added', subject: deletedSubject, data: { amount: 1 } }),
    ], { expectedVersions: 'any' })
    await eventStore.appendOrCreateStream([
      createDomainEvent({ type: 'recepie.salt.removed', subject: deletedSubject }),
    ], { expectedVersions: 'any' })

    const query = projectionDefinition.forEntity('recepie')

    const projections = await query.findMany(eventStore, { skip: 0, limit: 50 })
    expect(projections.length).toBe(1)

    const count = await query.count(eventStore)
    expect(count).toBe(1)
  })
})

describe('event type projection queries', () => {
  let replSet: MongoMemoryReplSet
  let eventStore: EventStoreInstance<typeof projectionDefinitions>
  let connectionString: string

  const testSubjects = Array.from({ length: 30 }, (_, i) => createSubject(`recepie/${i + 1}`))

  const testEventsForEventStream = testSubjects.map((subject, index) => createDomainEvent({
    type: 'recepie.salt.added',
    subject,
    data: { amount: index + 1 },
  }))

  type possibleEvents = typeof testEventsForEventStream[number]

  const projectionDefinition = createProjectionDefinition({
    name: 'testProjection',
    evolve: (state: { saltAdded: number, subject: string } | null, event: possibleEvents) => {
      if (!state)
        return { saltAdded: event.data.amount, subject: event.subject }
      return { ...state, saltAdded: state.saltAdded + event.data.amount }
    },
    canHandle: ['recepie.salt.added'],
    initialState: () => null,
  })

  const projectionDefinition2 = createProjectionDefinition({
    name: 'testProjection2',
    evolve: (state: { timesSaltAdded: number, subject: string } | null, event: possibleEvents) => {
      if (!state)
        return { timesSaltAdded: 1, subject: event.subject }
      return { ...state, timesSaltAdded: state.timesSaltAdded + 1 }
    },
    canHandle: ['recepie.salt.added'],
    initialState: () => null,
  })

  const projectionDefinitions = [projectionDefinition, projectionDefinition2] as const

  beforeAll(async () => {
    // Start in-memory MongoDB replica set for transaction support
    replSet = await MongoMemoryReplSet.create({
      replSet: { count: 1 }, // Single member: transactions work, elections cannot happen
    })
    connectionString = replSet.getUri()
    eventStore = createEventStore({ connectionString, projections: projectionDefinitions })
    await eventStore.getInstanceMongoClientWrapper().waitForConnection()

    for (const event of testEventsForEventStream) {
      await eventStore.appendOrCreateStream([event], { expectedVersions: 'any' })
    }
  })

  afterAll(async () => {
    await eventStore.getInstanceMongoClientWrapper().close()
    await replSet.stop()
  })

  const query = projectionDefinition.forEntity('recepie')

  it('lists and counts every matching projection', async () => {
    expect(await query.findMany(eventStore)).toHaveLength(30)
    expect(await query.count(eventStore)).toBe(30)
    expect(await query.findById(eventStore, '1')).toEqual({ subject: 'recepie/1', saltAdded: 1 })
  })

  it('queries a second projection independently', async () => {
    const other = projectionDefinition2.forEntity('recepie')
    const rows = await other.findMany(eventStore, { limit: 20 })
    expect(rows).toHaveLength(20)
    expect(rows[0]?.timesSaltAdded).toBe(1)
  })

  it('applies sorting before pagination', async () => {
    const rows = await query.findMany(eventStore, { sort: { saltAdded: 1 }, skip: 10, limit: 5 })
    expect(rows).toHaveLength(5)
    expect(rows[0]?.subject).toBe('recepie/11')
    expect((await query.findOne(eventStore, { sort: { saltAdded: -1 } }))?.saltAdded).toBe(30)
  })

  it('applies logical operators to projection fields', async () => {
    const filter = { $or: [{ saltAdded: 1 }, { saltAdded: { $gt: 28 } }] }
    expect(await query.count(eventStore, { filter })).toBe(3)
    expect(await query.findMany(eventStore, { filter })).toHaveLength(3)
  })
})
