import type { DomainEvent, EventStore, Subject } from '../index'
import { expectTypeOf, test } from 'vitest'
import { createEventStore, createProjectionDefinition, defineAggregate } from '../index'

interface Profile {
  email: string
  visits: number
  address?: { city: string }
  members: { id: string }[]
}

type Created = DomainEvent<'user.created', { email: string }, undefined, Subject<'user'>>
function evolve(_state: Profile | null, event: Created): Profile {
  return {
    email: event.data.email,
    visits: 0,
    members: [],
  }
}
const user = defineAggregate({ name: 'user', evolve })
const order = defineAggregate({ name: 'order', evolve: () => ({ total: 0 }) })
declare const store: EventStore

test('queries infer state independently of the store configuration', async () => {
  const app = createEventStore({ connectionString: 'mongodb://localhost', projections: [user.projection, order.projection] })
  expectTypeOf(app).toExtend<EventStore>()
  expectTypeOf(await user.projection.findById(app, '1')).toEqualTypeOf<Profile | null>()
  expectTypeOf(await user.projection.findOne(store)).toEqualTypeOf<Profile | null>()
  expectTypeOf(await user.projection.findMany(store)).toEqualTypeOf<Profile[]>()
  expectTypeOf(await order.projection.findMany(store)).toEqualTypeOf<{ total: number }[]>()
  expectTypeOf(await user.projection.count(store)).toEqualTypeOf<number>()
})

test('filters and sorting follow the projected state', () => {
  user.projection.findMany(store, {
    filter: { $or: [{ 'members.id': '1' }, { visits: { $gt: 1 } }] },
    sort: { 'address.city': 1 },
    limit: 10,
  })
  // @ts-expect-error - no such field
  user.projection.findOne(store, { filter: { total: 2 } })
  // @ts-expect-error - visits is numeric
  user.projection.count(store, { filter: { visits: { $gt: '1' } } })
  // @ts-expect-error - nested ids are strings
  user.projection.findMany(store, { filter: { 'members.id': 1 } })
  // @ts-expect-error - unknown sort field
  user.projection.findMany(store, { sort: { total: 1 } })
})

test('event type projections require an entity from their event subjects', async () => {
  const profile = createProjectionDefinition({
    name: 'profile',
    canHandle: ['user.created'],
    initialState: () => null,
    evolve,
  })
  expectTypeOf(await profile.forEntity('user').findMany(store)).toEqualTypeOf<Profile[]>()
  // @ts-expect-error - the event subject only targets users
  profile.forEntity('order')
  // @ts-expect-error - no implicit collection for an event type selection
  profile.findMany(store)
})
