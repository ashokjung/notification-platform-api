import type { INestApplication } from '@nestjs/common';

/**
 * On SIGTERM: stop intake, finish in-flight work, close connections, then send
 * the remaining spans. Nest's own hook would exit before the spans are flushed.
 */
export function closeOnSignal(app: INestApplication, sdk?: { shutdown(): Promise<void> }): void {
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    try {
      await app.close();
      await sdk?.shutdown();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void close());
}
