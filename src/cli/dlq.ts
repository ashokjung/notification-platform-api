import { connect, type ConfirmChannel, type GetMessage } from 'amqplib';
import { DEAD_LETTER_QUEUE } from '../messaging/topology';

interface Result {
  inspected: number;
  replayed: number;
  skipped: number;
}

/** The queue that first rejected the message, which RabbitMQ records on it. */
function originOf(msg: GetMessage): string | undefined {
  const headers = msg.properties.headers ?? {};
  const first = headers['x-first-death-queue'] as string | undefined;
  return first ?? headers['x-death']?.[0]?.queue;
}

/**
 * Lists or replays dead letters. Each one goes back to its original queue only,
 * and leaves the dead-letter queue after the broker confirms the new copy.
 */
export async function drainDeadLetters(
  url: string,
  options: { limit: number; replay: boolean },
  log: (line: string) => void = console.log,
): Promise<Result> {
  const connection = await connect(url);
  const result: Result = { inspected: 0, replayed: 0, skipped: 0 };
  try {
    const channel: ConfirmChannel = await connection.createConfirmChannel();
    const held: GetMessage[] = [];
    while (result.inspected < options.limit) {
      const msg = await channel.get(DEAD_LETTER_QUEUE);
      if (!msg) break;
      result.inspected++;
      const origin = originOf(msg);
      const reason = String(msg.properties.headers?.['x-first-death-reason'] ?? 'unknown');
      log(
        `${msg.properties.messageId ?? '(no id)'} from=${origin ?? '?'} reason=${reason} key=${msg.fields.routingKey}`,
      );
      if (!options.replay || !origin) {
        held.push(msg); // returned below; returning it now would fetch it again
        result.skipped++;
        continue;
      }
      channel.sendToQueue(origin, msg.content, {
        persistent: true,
        contentType: 'application/json',
        messageId: msg.properties.messageId as string,
      });
      await channel.waitForConfirms();
      channel.ack(msg);
      result.replayed++;
    }
    for (const msg of held) channel.nack(msg, false, true);
    await channel.close();
  } finally {
    await connection.close();
  }
  return result;
}

if (require.main === module) {
  const url = process.env['RABBITMQ_URL'];
  const limit = Number(process.argv.find((a) => a.startsWith('--limit='))?.slice(8) ?? 100);
  if (!url || !Number.isInteger(limit) || limit < 1) {
    console.error('Usage: RABBITMQ_URL=... node dist/cli/dlq.js [--limit=100] [--replay]');
    process.exit(1);
  }
  drainDeadLetters(url, { limit, replay: process.argv.includes('--replay') })
    .then((r) => console.log(JSON.stringify(r)))
    .catch((error: Error) => {
      console.error(error.message);
      process.exit(1);
    });
}
