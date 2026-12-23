import type { Channel } from '@prisma/client';
import { byCodeUnit } from '../common/sort';

export interface TemplateContent {
  subject: string | null;
  body: string;
  version?: number;
  /** Set for ad-hoc content, which is sent as is. */
  literal?: boolean;
}

export interface RenderedContent {
  subject: string | null;
  body: string;
}

const PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]{0,63})\s*\}\}/g;
const HTML: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = (v: string) => v.replace(/[&<>"']/g, (c) => HTML[c]!);
/** Line breaks in a subject could inject extra email headers. */
const singleLine = (v: string) => v.replace(/[\r\n]+/g, ' ').trim();

export function variablesOf(...texts: (string | null | undefined)[]): string[] {
  const names = texts.flatMap((t) => [...(t ?? '').matchAll(PLACEHOLDER)].map((m) => m[1]!));
  return [...new Set(names)].sort(byCodeUnit);
}

/**
 * Plain substitution, with no expressions or includes, so a template cannot run
 * code. Values are HTML-escaped in email bodies because callers often pass
 * user-supplied text.
 */
export function render(
  channel: Channel,
  template: TemplateContent,
  variables: Record<string, unknown>,
): { content: RenderedContent; missing: string[] } {
  if (template.literal)
    return {
      content: { subject: template.subject && singleLine(template.subject), body: template.body },
      missing: [],
    };
  const usable = (name: string) =>
    Object.hasOwn(variables, name) && ['string', 'number', 'boolean'].includes(typeof variables[name]);
  const fill = (text: string, escape: (v: string) => string) =>
    text.replace(PLACEHOLDER, (_, name: string) => (usable(name) ? escape(String(variables[name])) : ''));
  return {
    content: {
      subject: template.subject === null ? null : singleLine(fill(template.subject, (v) => v)),
      body: fill(template.body, channel === 'EMAIL' ? escapeHtml : (v) => v),
    },
    missing: variablesOf(template.subject, template.body).filter((name) => !usable(name)),
  };
}
