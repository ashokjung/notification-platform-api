import { scrubText } from '../common/pii';
import { ProviderError } from './provider';

/** Connection never opened, so the provider cannot have seen the request. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT']);

/** fetch() that turns every failure into a ProviderError with the right retry semantics. */
export async function callProvider(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, redirect: 'error' });
  } catch (error) {
    if (init.signal?.aborted)
      throw new ProviderError('ambiguous', 'TIMEOUT', 'The provider did not answer in time');
    const code = ((error as Error).cause as { code?: string } | undefined)?.code ?? 'NETWORK_ERROR';
    throw new ProviderError(
      NOT_SENT.has(code) ? 'transient' : 'ambiguous',
      code,
      'Could not reach the provider',
    );
  }
  if (res.ok) return res;

  const text = scrubText(await res.text().catch(() => ''), 300);
  const detail = `HTTP ${res.status} ${text}`.trim();
  if (res.status === 429)
    throw new ProviderError('transient', 'PROVIDER_RATE_LIMITED', detail, retryAfter(res));
  // Our credentials are wrong, not the message: keep it retryable while someone fixes them.
  if (res.status === 401 || res.status === 403) throw new ProviderError('transient', 'PROVIDER_AUTH', detail);
  if (res.status === 503)
    throw new ProviderError('transient', 'PROVIDER_UNAVAILABLE', detail, retryAfter(res));
  if (res.status >= 500) throw new ProviderError('ambiguous', `HTTP_${res.status}`, detail);
  throw new ProviderError('permanent', `HTTP_${res.status}`, detail);
}

function retryAfter(res: Response): number | undefined {
  const seconds = Number(res.headers.get('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}
