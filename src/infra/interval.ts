import { Logger } from '@nestjs/common';

/**
 * A loop that never overlaps itself and drains on stop. When `task` returns
 * true there is more work waiting, so the next run starts without a pause.
 */
export class IntervalLoop {
  private readonly logger = new Logger('IntervalLoop');
  private timer?: NodeJS.Timeout;
  private running: Promise<void> = Promise.resolve();
  private stopped = true;

  constructor(
    private readonly name: string,
    private readonly intervalMs: number,
    private readonly task: () => Promise<boolean | void>,
  ) {}

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  private schedule(delay: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.running = this.runOnce();
    }, delay);
  }

  private async runOnce(): Promise<void> {
    let more = false;
    try {
      more = (await this.task()) === true;
    } catch (error) {
      this.logger.error(`${this.name} failed; retrying`, (error as Error).stack);
    }
    this.schedule(more ? 0 : this.intervalMs);
  }
}
