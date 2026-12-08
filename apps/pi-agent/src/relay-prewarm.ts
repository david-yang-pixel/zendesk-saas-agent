import type { WorkerConfig } from './config.js';
import type { JobDeps } from './jobs/types.js';

export class RelayPrewarm {
  private controller?: AbortController;
  private needsRelease = false;
  private releasePromise?: Promise<void>;

  constructor(private readonly options: {
    ticketId: number;
    settings: WorkerConfig['browserRelay'];
    relay: JobDeps['relay'];
    hasOtherActiveJob: () => boolean;
  }) {}

  start(): void {
    const { ticketId, settings, relay } = this.options;
    if (!settings.prewarmEnabled || !settings.url || !settings.apiKey) return;
    this.controller = new AbortController();
    this.needsRelease = true;
    void relay.prepare(settings.url, settings.apiKey, ticketId, { signal: this.controller.signal })
      .then(result => {
        if (!result.ok) {
          // Relay keeps a tab open only when it confirms prepared / already_prepared.
          this.needsRelease = false;
        }
        console.log(
          `[Worker] Browser relay prewarm for ticket #${ticketId}: status=${result.status}` +
          `${result.total_duration_ms !== undefined ? ` (${result.total_duration_ms}ms)` : ''}` +
          `${result.error ? ` error=${result.error}` : ''}`,
        );
      })
      .catch((err: any) => {
        if (this.controller?.signal.aborted) return;
        console.warn(`[Worker] Browser relay prewarm failed for ticket #${ticketId}:`, err?.message ?? err);
      });
  }

  release(reason: string): Promise<void> {
    this.controller?.abort();
    if (this.releasePromise) return this.releasePromise;
    if (!this.needsRelease) return Promise.resolve();
    this.needsRelease = false;
    const { ticketId, settings, relay, hasOtherActiveJob } = this.options;
    if (hasOtherActiveJob()) return Promise.resolve();
    this.releasePromise = relay.release(settings.url, settings.apiKey, ticketId)
      .then(result => {
        if (result.released) {
          console.log(`[Worker] Released prewarmed relay tab for ticket #${ticketId} (${reason}).`);
        }
      })
      .catch((err: any) => {
        console.warn(`[Worker] Failed to release prewarmed relay tab for ticket #${ticketId} (${reason}):`, err?.message ?? err);
      });
    return this.releasePromise;
  }

  markSent(): void {
    this.needsRelease = false;
  }
}
