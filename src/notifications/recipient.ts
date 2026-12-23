import type { Channel } from '@prisma/client';
import { isEmail } from 'class-validator';

/** Returns a problem description, or undefined when the address suits the channel. */
export function recipientProblem(channel: Channel, recipient: string): string | undefined {
  switch (channel) {
    case 'EMAIL':
      return isEmail(recipient) ? undefined : 'must be an email address';
    case 'SMS':
      return /^\+[1-9]\d{7,14}$/.test(recipient)
        ? undefined
        : 'must be a phone number in E.164 format, such as +919812345678';
    case 'PUSH':
      return /^[\w:.-]{20,512}$/.test(recipient) ? undefined : 'must be a device registration token';
  }
}
