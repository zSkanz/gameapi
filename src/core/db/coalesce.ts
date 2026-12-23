import { Errors } from '../errors/app-error';

interface Waiting<I, O> {
  item: I;
  queuedAt: number;
  resolve: (o: O) => void;
  reject: (e: unknown) => void;
}

/**
 * Turns many concurrent requests for ONE key into one database transaction.
 *
 * While a batch of a key is running, new requests for that key wait in memory; when it ends, all
 * that arrived meanwhile go together in the next one. A lone request runs at once, alone. So a hot
 * key uses a single pooled connection per process, however many callers it has, and the busier it
 * gets the larger (and cheaper per item) each batch is.
 *
 * `run` answers one result per item, in order: a value, or an Error for that item only.
 */
export class Coalescer<I, O> {
  private readonly keys = new Map<string, Waiting<I, O>[]>();

  constructor(
    private readonly run: (key: string, items: I[]) => Promise<(O | Error)[]>,
    private readonly opts = { maxBatch: 500, maxQueue: 50_000, maxWaitMs: 5_000 },
  ) {}

  submit(key: string, item: I): Promise<O> {
    return new Promise<O>((resolve, reject) => {
      const q = this.keys.get(key);
      const w = { item, queuedAt: Date.now(), resolve, reject };
      if (!q) {
        this.keys.set(key, [w]);
        void this.drain(key);
      } else if (q.length >= this.opts.maxQueue) reject(Errors.unavailable('This item is very busy right now. Try again.', 1));
      else q.push(w);
    });
  }

  private async drain(key: string): Promise<void> {
    const q = this.keys.get(key)!;
    while (q.length > 0) {
      const batch: Waiting<I, O>[] = [];
      for (const w of q.splice(0, this.opts.maxBatch)) {
        // Refused before touching the database, so it is safe to retry.
        if (Date.now() - w.queuedAt > this.opts.maxWaitMs) w.reject(Errors.unavailable('This item is very busy right now. Try again.', 1));
        else batch.push(w);
      }
      if (batch.length === 0) continue;
      try {
        const out = await this.run(key, batch.map((w) => w.item));
        batch.forEach((w, i) => {
          const r = out[i]!;
          if (r instanceof Error) w.reject(r);
          else w.resolve(r as O);
        });
      } catch (err) {
        for (const w of batch) w.reject(err);
      }
    }
    this.keys.delete(key);
  }
}
