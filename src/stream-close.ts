import type { StreamReadError } from './stream.ts'

import { Left } from './either.ts'

// IteratorClose discards the return value on a bare break. Owners that
// explicitly join a reader can still account for its release failure.
// Distinguish this from a user generator returning a Left as ordinary data.
export class StreamCloseFailure extends Left<StreamReadError> {}
