/**
 * Short-lived values between two requests of one sign-in or setup, in memory: a restart only means starting that
 * over. Bounded, as anyone can start a sign-in.
 */
export class TtlStore<T> {
  private entries = new Map<string, { value: T; expires: number }>();

  constructor(
    private ttlMs: number,
    private max = 10_000
  ) {}

  set(key: string, value: T): void {
    const now = Date.now();
    this.entries.delete(key);
    // Oldest first, so the expired ones are at the front.
    for (const [k, e] of this.entries) {
      if (e.expires > now && this.entries.size < this.max) break;
      this.entries.delete(k);
    }
    this.entries.set(key, { value, expires: now + this.ttlMs });
  }

  get(key: string): T | undefined {
    const e = this.entries.get(key);
    return e && e.expires > Date.now() ? e.value : undefined;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  /** Gets a value that may be used only once. */
  take(key: string): T | undefined {
    const value = this.get(key);
    this.delete(key);
    return value;
  }
}
