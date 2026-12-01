export class ModelTurnTimeout extends Error {}

/** Times only model output. A slow tool or a customer follow-up cannot reset a model deadline. */
export class ModelTurnWatchdog {
  readonly controller = new AbortController();
  private idle?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private startedAt = 0;
  private firstEventAt?: number;
  private lastEventAt?: number;

  start() {
    this.stop();
    this.startedAt = Date.now();
    this.firstEventAt = this.lastEventAt = undefined;
    this.idle = setTimeout(() => this.expire('idle'), 60_000);
    this.deadline = setTimeout(() => this.expire('total'), 180_000);
  }

  progress() {
    if (!this.idle) return;
    this.lastEventAt = Date.now();
    this.firstEventAt ??= this.lastEventAt;
    this.idle.refresh();
  }

  stop() {
    clearTimeout(this.idle);
    clearTimeout(this.deadline);
    this.idle = this.deadline = undefined;
  }

  private expire(limit: string) {
    this.stop();
    const offset = (time?: number) => time === undefined ? 'none' : `${time - this.startedAt}ms`;
    this.controller.abort(new ModelTurnTimeout(`Model turn exceeded ${limit} limit after ${offset(Date.now())} ` +
      `(first stream event: ${offset(this.firstEventAt)}, last: ${offset(this.lastEventAt)})`));
  }
}
