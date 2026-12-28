/**
 * A one-way, bounded hand-off from a pushing producer (the archive reader's sink) to a pulling
 * consumer (a restore tool's stdin), with backpressure in both directions.
 *
 * - `write()` resolves once the consumer has taken the bytes (at most {@link CAPACITY} chunks
 *   wait), so a slow `pg_restore` slows the download instead of filling memory.
 * - If the consumer stops early (the tool failed), pending and later writes reject, so the
 *   reader stops too instead of decrypting the rest of a large archive for nobody.
 * - `fail(error)` ends the consumer's iteration with that error.
 *
 * @module
 */

import type { EntrySink } from './archive.ts'
import { BackupError } from './errors.ts'

/** Chunks that may wait for the consumer. */
const CAPACITY = 4

/**
 * A channel (see the module docs).
 *
 * @example
 * const channel = new Channel()
 * const restore = engine.restore(context, channel)
 * await readArchive(source, { ...options, onEntry: () => channel })
 */
export class Channel implements EntrySink, AsyncIterable<Buffer> {
  readonly #queue: Buffer[] = []
  #ended = false
  #error: unknown
  #closed = false
  #wakeConsumer: (() => void) | undefined
  readonly #waitingWriters: { resolve: () => void; reject: (error: unknown) => void }[] = []

  /** Bytes the consumer has taken so far. */
  taken = 0

  write(bytes: Buffer): Promise<void> {
    if (this.#closed)
      return Promise.reject(
        new BackupError('backup_aborted', 'The restore stopped reading its input.'),
      )
    this.#queue.push(bytes)
    this.#wakeConsumer?.()
    if (this.#queue.length <= CAPACITY) return Promise.resolve()
    return new Promise((resolve, reject) => this.#waitingWriters.push({ resolve, reject }))
  }

  end(): void {
    this.#ended = true
    this.#wakeConsumer?.()
  }

  /** End the consumer's iteration with an error. */
  fail(error: unknown): void {
    this.#error = error
    this.#ended = true
    this.#wakeConsumer?.()
  }

  /**
   * The consumer will never read (it failed before starting): reject every write, now and later.
   *
   * @example
   * consuming.catch(() => channel.abandon())
   */
  abandon(): void {
    this.#close()
  }

  #close(): void {
    this.#closed = true
    this.#queue.length = 0
    for (const writer of this.#waitingWriters.splice(0))
      writer.reject(new BackupError('backup_aborted', 'The restore stopped reading its input.'))
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Buffer> {
    try {
      for (;;) {
        const next = this.#queue.shift()
        if (next !== undefined) {
          this.taken += next.length
          if (this.#queue.length <= CAPACITY) this.#waitingWriters.shift()?.resolve()
          yield next
          continue
        }
        if (this.#error !== undefined) throw this.#error
        if (this.#ended) return
        await new Promise<void>((resolve) => {
          this.#wakeConsumer = resolve
        })
        this.#wakeConsumer = undefined
      }
    } finally {
      this.#close()
    }
  }
}
