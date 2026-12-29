---
"vorfall": minor
---

Add `ProjectionRegister`: modules register their projections by module augmentation, `RegisteredEventStore` types the event store with all of them, and `registeredProjections` checks at compile time that the store is created with exactly the registered projections.
