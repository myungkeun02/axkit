import type { KeyValueStore } from '../../core/store/types.js';

const WATERMARKS_KEY = 'read-watermarks';

/**
 * Per-channel read watermarks (§21.4 `read-sync`), persisted in kv.
 * Cursors are strictly monotonic: a stale client can never move a room's read position backwards.
 */
export class ReadWatermarks {
  private state: Record<string, number> = {};
  private loaded: Promise<void> | undefined;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly kv: KeyValueStore) {}

  async get(channel = ''): Promise<number> {
    await this.load();
    return this.state[channel] ?? 0;
  }

  async all(): Promise<Readonly<Record<string, number>>> {
    await this.load();
    return { ...this.state };
  }

  /** Advances `channel`'s read watermark if `upTo` is strictly newer. Writes are serialized. */
  async advance(channel: string, upTo: number): Promise<{ changed: boolean; seq: number }> {
    await this.load();
    const next = this.writing.then(async () => {
      const prev = this.state[channel] ?? 0;
      if (upTo <= prev) return { changed: false, seq: prev };
      this.state = { ...this.state, [channel]: upTo };
      await this.kv.set(WATERMARKS_KEY, this.state);
      return { changed: true, seq: upTo };
    });
    this.writing = next.catch(() => undefined);
    return await next;
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      const stored = await this.kv.get<Record<string, unknown>>(WATERMARKS_KEY);
      if (stored === undefined || typeof stored !== 'object' || Array.isArray(stored)) return;
      const clean: Record<string, number> = {};
      for (const [key, value] of Object.entries(stored)) {
        if (typeof value === 'number' && Number.isInteger(value) && value >= 0) clean[key] = value;
      }
      this.state = clean;
    })();
    return this.loaded;
  }
}
