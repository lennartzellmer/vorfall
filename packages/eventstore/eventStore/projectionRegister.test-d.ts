import type { DomainEvent, Subject } from '../types/index'
import type { RegisteredEventStore, RegisteredProjections } from './projectionRegister'
import { expectTypeOf, test } from 'vitest'
import { defineAggregate } from '../utils/utilsAggregate'
import { countProjections, findMultipleProjections } from '../utils/utilsProjections'
import { createEventStore } from './eventStoreFactory'
import { registeredProjections } from './projectionRegister'

type UserRegistered = DomainEvent<'user.registered', { name: string }, undefined, Subject<'user'>>
type OrderPlaced = DomainEvent<'order.placed', { total: number }, undefined, Subject<'order'>>

// Two modules of an application, each defining and registering its own
// aggregate without knowing the other.
const user = defineAggregate({
  name: 'user',
  evolve: (_state: { name: string } | null, event: UserRegistered) => ({ name: event.data.name }),
})

const order = defineAggregate({
  name: 'order',
  evolve: (_state: { total: number } | null, event: OrderPlaced) => ({ total: event.data.total }),
})

declare module './projectionRegister' {
  interface ProjectionRegister {
    user: typeof user.projection
    order: typeof order.projection
  }
}

declare const eventStore: RegisteredEventStore

test('types queries on the registered event store by projection name', async () => {
  const users = await findMultipleProjections(eventStore, 'user', { projectionName: 'user' }, {})
  const orders = await findMultipleProjections(eventStore, 'order', { projectionName: 'order' }, {})

  expectTypeOf(users).toEqualTypeOf<Array<{ name: string }>>()
  expectTypeOf(orders).toEqualTypeOf<Array<{ total: number }>>()
})

test('rejects a projection that is not registered', async () => {
  // @ts-expect-error - no projection 'invoice' is registered
  await countProjections(eventStore, 'invoice', { projectionName: 'invoice' })
})

test('creates the registered event store from the complete register', () => {
  const created = createEventStore({
    connectionString: 'mongodb://localhost',
    projections: registeredProjections({ user: user.projection, order: order.projection }),
  })

  expectTypeOf(created).toEqualTypeOf<RegisteredEventStore>()
  expectTypeOf(registeredProjections).returns.toEqualTypeOf<RegisteredProjections>()
})

test('requires every registered projection exactly once, under its own name', () => {
  // @ts-expect-error - the registered projection 'order' is missing
  registeredProjections({ user: user.projection })

  // @ts-expect-error - 'user' holds the projection named 'order'
  registeredProjections({ user: order.projection, order: order.projection })

  registeredProjections({
    user: user.projection,
    order: order.projection,
    // @ts-expect-error - 'invoice' is not registered
    invoice: user.projection,
  })
})

test('rejects unregistered keys in variables and spreads', () => {
  const extra = { invoice: user.projection }
  const projections = { user: user.projection, order: order.projection, ...extra }

  // @ts-expect-error - a variable still contains the unregistered invoice key
  registeredProjections(projections)
  // @ts-expect-error - spreading extra keys must not bypass the register
  registeredProjections({ user: user.projection, order: order.projection, ...extra })
})
