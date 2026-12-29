import type { CompleteProjectionRegister } from './projectionRegister'
import { describe, expect, it } from 'vitest'
import { defineAggregate } from '../utils/utilsAggregate'
import { registeredProjections } from './projectionRegister'

describe('registeredProjections', () => {
  it('returns every projection of the register for createEventStore', () => {
    const user = defineAggregate({ name: 'user', evolve: () => ({}) })
    const order = defineAggregate({ name: 'order', evolve: () => ({}) })

    // This program registers nothing; the cast stands in for an application's register.
    const register = { user: user.projection, order: order.projection } as unknown as CompleteProjectionRegister

    expect(registeredProjections(register)).toEqual([user.projection, order.projection])
  })
})
