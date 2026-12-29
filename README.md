# Vorfall

> Type-safe event sourcing with MongoDB and projections

[![npm version](https://badge.fury.io/js/vorfall.svg)](https://badge.fury.io/js/vorfall)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/%3C%2F%3E-TypeScript-%230074c1.svg)](http://www.typescriptlang.org/)

A modern, type-safe event sourcing library for Node.js applications using MongoDB as the event store. Events are stored as [CloudEvents](https://cloudevents.io/), grouped into streams by subject, with inline projections maintained on every append.

## Why This Package?

Most event sourcing solutions are either too complex for simple use cases or lack proper TypeScript support. Vorfall bridges this gap by providing:

- **Full TypeScript support** - End-to-end type safety from events to projections
- **MongoDB integration** - Leverages MongoDB's document model
- **Built-in projections** - Create inline read models automatically from events
- **CQRS pattern support** - Helper functions to handle commands and events with type safety

## Requirements

- Node.js >= 20 (the package is ESM-only)
- MongoDB 4.4 or later running as a **replica set** — appends use multi-document transactions, which are not available on standalone servers, and create a collection inside the transaction on the first append to a new entity

## Quick Start

```typescript
import type { DomainEvent, Subject } from 'vorfall'
import {
  createDomainEvent,
  createEventStore,
  createProjectionDefinition,
  createSubject,
} from 'vorfall'

// Define your domain events
type UserRegistered = DomainEvent<
  'user.registered',
  { userId: string, email: string, name: string },
  undefined,
  Subject<'user'>
>

type UserProfileUpdated = DomainEvent<
  'user.profileUpdated',
  { userId: string, name?: string, email?: string },
  undefined,
  Subject<'user'>
>

type UserEvent = UserRegistered | UserProfileUpdated

interface UserProfile {
  userId: string
  email: string
  name: string
}

// Create a projection for user profiles.
// canHandle is a list of event types; evolve only ever receives those.
// Returning null removes the projection from the stream document; the next
// applicable event starts again from initialState().
const userProfileProjection = createProjectionDefinition({
  name: 'userProfile',
  canHandle: ['user.registered', 'user.profileUpdated'],
  evolve: (state: UserProfile | null, event: UserEvent): UserProfile | null => {
    switch (event.type) {
      case 'user.registered':
        return { ...event.data }
      case 'user.profileUpdated': {
        if (!state)
          return state
        const { userId, ...changes } = event.data
        return { ...state, ...changes }
      }
    }
  },
  initialState: () => null,
})

// Setup event store (synchronous — the connection is established lazily)
const eventStore = createEventStore({
  connectionString: 'mongodb://localhost:27017',
  databaseName: 'myapp',
  projections: [userProfileProjection],
})

// Append events. The stream is derived from the event subject:
// "user/123/registered" belongs to the stream "user/123" in collection "user".
async function registerUser(userId: string, email: string, name: string) {
  const event = createDomainEvent({
    type: 'user.registered' as const,
    subject: createSubject(`user/${userId}/registered`),
    data: { userId, email, name },
  })

  // 'any' deliberately opts out of the concurrency check — see
  // Optimistic Concurrency Control below.
  await eventStore.appendOrCreateStream([event], { expectedVersions: 'any' })
}

// Query the projection maintained for a stream
async function getUserProfile(userId: string) {
  return userProfileProjection.forEntity('user').findById(eventStore, userId)
}

// Or rebuild state directly from the events
async function getUserState(userId: string) {
  const { state, version, streamExists } = await eventStore.aggregateStream<UserProfile | null, UserEvent>(
    createSubject(`user/${userId}`),
    {
      initialState: () => null,
      evolve: (state, event) => userProfileProjection.evolve(state, event),
    },
  )
  return state
}
```

## Optimistic Concurrency Control

Every stream document carries a `version` (the number of events in the stream). `aggregateStream` and `getEventStreamBySubject` return the version seen at read time; pass it back on append to make the write fail if the stream changed in between:

```typescript
import { ConcurrencyError } from 'vorfall'

const { state, version } = await eventStore.aggregateStream(streamSubject, { evolve, initialState })

try {
  await eventStore.appendOrCreateStream([event], {
    expectedVersions: new Map([[streamSubject, version]]),
  })
}
catch (error) {
  if (error instanceof ConcurrencyError) {
    // Someone else appended first: error.expectedVersion vs. error.actualVersion.
    // Re-read, re-decide, retry — or surface e.g. HTTP 409.
  }
  throw error
}
```

Expected versions per stream subject can be a number (exact event count, `0` means the stream must not exist yet), `'no-stream'` (append must create the stream) or `'any'` (no check). On a mismatch the whole append is rolled back, including all other streams in the same call.

Checking is the default: `expectedVersions` is required, and when it is a map, every stream the caller writes to must be listed — a missing entry throws `MissingExpectedVersionError` before anything is written. A stream that only [derived events](#derived-events) write to needs no entry. For the caller's streams, opting out is always explicit: list a stream with `'any'`, or pass `expectedVersions: 'any'` to skip the check for the whole append (e.g. order-insensitive logs or imports where no decision depends on prior state).

`handleCommand` wires this automatically: the versions observed while aggregating the configured streams are enforced on append, so a concurrent command on the same stream cannot silently interleave.

### Retrying commands on conflict

When the append fails with a `ConcurrencyError`, `handleCommand` runs the whole cycle again: it aggregates every listed stream anew, calls the handler with the fresh states and appends the new result. The decision of the stale attempt is discarded, never re-appended. This is safe as a default because the expected versions come only from `handleCommand`'s own reads: a conflict can only mean another writer got in between, and the retry decides as if the command had arrived a moment later.

- **Defaults:** 3 retries (4 attempts). Before retry *n* it waits a random delay between 0 and `min(maxDelayMs, baseDelayMs * 2^(n-1))`, with `baseDelayMs` 20 and `maxDelayMs` 200. The jitter keeps two colliding commands from colliding again in lockstep.
- **Only conflicts are retried.** Errors thrown by the handler, `StreamNotLoadedError` and every other error reject immediately.
- **When retries run out**, the last `ConcurrencyError` is rethrown unchanged, so mapping it to e.g. HTTP 409 keeps working.

```typescript
await handleCommand({
  eventStore,
  streams,
  command,
  commandHandlerFunction,
  retry: {
    maxRetries: 5, // missing fields keep their default
    onRetry: ({ error, attempt, delayMs }) => logger.warn({ error, attempt, delayMs }, 'command conflict, retrying'),
  },
})

await handleCommand({ eventStore, streams, command, commandHandlerFunction, retry: false }) // fail on the first conflict
```

**The handler may run more than once.** It must be a pure function of `command` and `states`: no emails, uploads or other external I/O inside it. Values that must stay stable across attempts, such as generated IDs or timestamps, belong in the command data. If the retried decision finds the command already satisfied, the handler can return `[]` and the command ends as a no-op (see [CQRS Pattern Support](#cqrs-pattern-support)).

This is separate from the MongoDB driver's own retry: `session.withTransaction` re-runs the append transaction on transient errors (`TransientTransactionError`, `UnknownTransactionCommitResult`) with the *same* expected versions. If a competing write committed in the meantime, that ends in a `ConcurrencyError`, which `handleCommand` then retries with a fresh read.

The `states` map handed to the command handler contains one entry per listed stream, with the initial state for streams that do not exist yet. Reading a subject that was not listed throws a `StreamNotLoadedError`, so a wiring mistake in the caller is not mistaken for a missing stream.

## Derived Events

`deriveEvents` is a `createEventStore` option for events that must exist whenever another event exists. It receives the events of an append and returns further events, which are written in the same transaction: either everything is stored or nothing is. A typical use is recording a task next to the domain event that requires it, so a crash cannot lose the task.

Build the option from typed derivations. `createEventDerivation` reacts to the event types listed in `canHandle`, and `combineEventDerivations` turns one or more derivations into the option:

```typescript
type OrderPlaced = DomainEvent<'order.placed', { amount: number }>

const taskForOrder = createEventDerivation({
  canHandle: ['order.placed'],
  derive: (event: OrderPlaced) => [createDomainEvent({
    type: 'task.created',
    subject: createStreamSubject(`task/${event.id}`),
    data: { order: event.subject },
  })],
})

const eventStore = createEventStore({
  connectionString,
  deriveEvents: combineEventDerivations(taskForOrder),
})

const result = await eventStore.appendOrCreateStream([orderPlaced], {
  expectedVersions: new Map([[orderStream, 'no-stream']]),
})

result.streamSubjects // ['order/1']
result.eventsWritten // { total: 2, direct: 1, derived: 1 }
```

Annotate the `derive` parameter with the event type. `canHandle` is then checked against it, so a misspelled type does not compile, and only events of a listed type reach `derive` at runtime. Each caller event goes to every derivation that lists its type, in the order the derivations are given.

`deriveEvents` also accepts a plain function that receives all of the caller's events at once, for rules that look at several of them together. Its events are untyped (`AnyDomainEvent`), so prefer derivations when one event is enough.

- **Once per append.** The function runs once per `appendOrCreateStream` call, before the transaction starts, and not again when the MongoDB driver retries the transaction. A `handleCommand` retry is a new append, so it runs again with the new events.
- **Only the caller's events.** Derived events are not passed through the function again.
- **Synchronous and pure.** It has no access to the database or the session and must have no side effects. If it throws, nothing is written and the error reaches the caller unchanged. Returning `[]` behaves as if the option were not set.
- **Order.** Within a stream, the caller's events come before the derived events.
- **Expected versions.** A stream listed in `expectedVersions` is checked as usual, even if only derived events write to it. A stream that only derived events write to needs no entry and is then written without a check. A conflict in any stream rolls back the whole append.
- **Projections.** Derived events update projections like any other event.
- **Result.** `streamSubjects` and `streams` only name streams the caller writes to, so technical streams stay out of responses built from them. If a derived event lands in a caller's stream, that stream's document contains it. The events in `streams` are typed as `UnknownDomainEvent`, because a stream holds its earlier events and any derived events, not only the appended ones: their `data` has to be checked before it is used. To read an event you appended, use the one you passed in. `eventsWritten` reports every event of the call: `total` counts all of them, `direct` the events passed to `appendOrCreateStream` and `derived` the events returned by `deriveEvents`.

Derived events are stored facts. Unlike projections they are never recomputed, so a later change to `deriveEvents` does not affect events already written.

## Installation

```bash
# Using npm
npm install vorfall

# Using pnpm
pnpm add vorfall

# Using yarn
yarn add vorfall
```

## Core Concepts

- **Events** - Immutable facts about what happened in your domain, stored as CloudEvents (`createDomainEvent`)
- **Subjects** - Hierarchical identifiers in the form `entity/id[/...]` (e.g. `user/123`, `user/123/registered`). The first segment is the MongoDB collection, the first two segments identify the stream (`createSubject`, `createStreamSubject`)
- **Event Store** - One document per stream, holding its events and projection states (`createEventStore`, `appendOrCreateStream`, `getEventStreamBySubject`, `aggregateStream`)
- **Projections** - Read models folded from events and persisted on the stream document on every append (`findById`, `findOne`, `findMany`, `count`)
- **Commands** - Operations that may produce events (`createCommand`, `handleCommand`)

## Storage Layout

Each stream is one document in a collection named after its entity, keyed by the stream subject: the document `_id` of the stream `user/123` is the string `'user/123'`, in the `user` collection. The document holds the events, the version, timestamps and the projection states. There is no other identifier and no secondary index; the `_id` index is what makes a subject unique, and a concurrent create of the same subject fails with a `ConcurrencyError`.

`getCollectionBySubject` and `getCollectionByEntity` hand out the stored shape (`StoredEventStream`), so a direct query filters on `_id`. `toDocument` and `fromDocument` translate between that shape and `EventStream`, which carries the subject under `streamSubject` and never an `_id`.

## Aggregates

`defineAggregate` derives everything one aggregate needs from a single `evolve` function: the stream subject, the `streams` entry for `handleCommand` and the projection definition for `createEventStore`. An aggregate has no state until its first event and none again after `evolve` returns `null`; both the command-side fold and the projection start from `null`, so the two never disagree.

```typescript
import { defineAggregate } from 'vorfall'

const user = defineAggregate({
  name: 'user',
  evolve: (state: UserProfile | null, event: UserEvent): UserProfile | null => { /* ... */ },
})

user.subject('123') // 'user/123'
user.stream('123') // { evolve, initialState, streamSubject: 'user/123' } for handleCommand
user.projection // for createEventStore({ projections: [user.projection] })
```

The aggregate's projection is selected by entity, not by event type: it folds every event of every stream under `user/`. `evolve` is therefore the only place that lists the aggregate's event types. An exhaustive `switch` in it is the completeness check at compile time; at runtime, an event whose type `evolve` has no case for fails the append with an `UnhandledProjectionEventError` instead of leaving the projection silently stale. A projection selected by `canHandle` remains the right tool when it deliberately observes a subset of events, possibly across entities:

```typescript
const registrations = createProjectionDefinition({
  name: 'registrations',
  canHandle: ['user.registered'],
  evolve: (state: { count: number } | null) => ({ count: (state?.count ?? 0) + 1 }),
  initialState: () => ({ count: 0 }),
})
```

## Querying projections

Pass the projection to the store once. Each module can then use its own projection and the shared `EventStore` type. The projection supplies the state type for results, filters and sorting.

```typescript
import type { EventStore } from 'vorfall'

const store = createEventStore({
  connectionString,
  projections: [user.projection, registrations],
})

function listUsers(store: EventStore) {
  return user.projection.findMany(store, {
    filter: { name: { $in: ['Ada', 'Sam'] } },
    sort: { name: 1 },
    skip: 0,
    limit: 20,
  })
}

const profile = await user.projection.findById(store, '123')
const match = await user.projection.findOne(store, { filter: { email: 'ada@example.org' } })
const total = await user.projection.count(store, { filter: { name: 'Ada' } })
```

`findById` takes the stream ID without the entity prefix. Both single-result methods return the projected state or `null`. `findMany` returns an array of states. Filters and sorting use paths relative to the state, including dotted paths through nested objects and arrays up to six levels deep. Filters support MongoDB field conditions and the logical operators `$and`, `$or` and `$nor`.

Aggregates and projections configured with `entity` already know their collection. For a projection configured with `canHandle`, select the collection explicitly because the event types can occur on different entities.

```typescript
const users = registrations.forEntity('user')
const registered = await users.count(store, { filter: { count: { $gt: 0 } } })
```

The store rejects duplicate projection names at creation. Queries check registration at runtime and throw `ProjectionNotRegisteredError` if the store lacks the exact definition. Reuse the same projection object when creating and querying the store.

### Migrating from the standalone query functions

Replace `findOneProjection` with `findById` for a stream ID or `findOne` for a collection filter. Read the returned state directly. Use `getEventStreamBySubject` when you need the full stream. Replace `findMultipleProjections` and `countProjections` with `findMany` and `count`. Move `projectionQuery` into `filter` alongside pagination and sorting options. The stored document format is unchanged.

## CQRS Pattern Support

`handleCommand` aggregates the current state of one or more streams, runs your command handler to produce new events, and appends them:

```typescript
import { createCommand, handleCommand } from 'vorfall'

const command = createCommand({
  type: 'registerUser',
  data: { userId: '123', email: 'alice@example.com', name: 'Alice' },
})

await handleCommand({
  eventStore,
  command,
  streams: [
    {
      streamSubject: createSubject('user/123'),
      initialState: () => null,
      evolve: (state: UserProfile | null, event: UserEvent) => state, // fold events into state
    },
  ],
  commandHandlerFunction: ({ command, states }) => {
    // Decide based on current state, return the event(s) to append
    return createDomainEvent({
      type: 'user.registered' as const,
      subject: createSubject(`user/${command.data.userId}/registered`),
      data: command.data,
    })
  },
})
```

A handler that finds the command already satisfied by the current state returns an empty array. `handleCommand` then appends nothing and resolves with `eventsWritten.total` at `0`, so an idempotent command needs no sentinel error:

```typescript
function changeEmail({ command, states }) {
  const subject = createSubject(`user/${command.data.userId}`)
  const user = states.get(subject)
  if (user?.email === command.data.email) {
    return [] // nothing changed, nothing to record
  }
  return createDomainEvent({ type: 'user.emailChanged' as const, subject, data: { email: command.data.email } })
}
```

## Development Setup

To contribute to this project:

```bash
# Clone the repository
git clone https://github.com/lennartzellmer/vorfall.git
cd vorfall

# Install dependencies
pnpm install

# Run tests
pnpm test

# Run linting
pnpm lint

# Build packages
pnpm build
```

### Running Tests

The project uses Vitest for testing with MongoDB Memory Server for integration tests:

```bash
# Run all tests
pnpm test

# Run tests in watch mode
pnpm test:watch

# Run tests for the eventstore package only
pnpm --filter vorfall test
```

## Contributing

We welcome contributions!

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

## Publishing

Releases are managed with [Changesets](https://github.com/changesets/changesets). Every user-facing change ships with a changeset; `pnpm release` versions the packages, and the "Publish Package to npmjs" GitHub Actions workflow publishes to npm on a GitHub release (or via manual dispatch).

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

---

Built with ❤️ using TypeScript, MongoDB, and CloudEvents.
