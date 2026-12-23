/** Masking for anything a person could be identified by. Used in API output and logs. */
export function maskRecipient(value: string): string {
  const at = value.lastIndexOf('@');
  if (at > 0) return `${value[0]}***@${value.slice(at + 1)}`;
  if (/^\+?\d{6,15}$/.test(value)) return `***${value.slice(-4)}`;
  return value.length > 12 ? `${value.slice(0, 4)}***${value.slice(-4)}` : '***';
}

// Length limits from RFC 5321. Without them, long text with no address in it takes quadratic time.
const EMAIL = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,255}\.[A-Z]{2,}/gi;
const PHONE = /\+\d{8,15}/g;

/** Scrubs free text such as provider error messages, which often echo the recipient. */
export function scrubText(value: string, max = 500): string {
  return value.replace(EMAIL, maskRecipient).replace(PHONE, maskRecipient).slice(0, max);
}
