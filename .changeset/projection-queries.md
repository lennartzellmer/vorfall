---
"vorfall": minor
---

Breaking change: replace the standalone projection query functions with typed `findById`, `findOne`, `findMany` and `count` methods on the projection. Single-result queries return the state or null. Use `forEntity(name)` on event-type projections and `EventStore` for shared store parameters. Stores reject duplicate names and queries reject unregistered definitions. Existing documents need no migration.
