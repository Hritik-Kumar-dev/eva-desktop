import { EvaError, classifyFailure } from '@eva/shared';

export function resolveFetch(provided?: typeof fetch): typeof fetch {
  return provided ?? globalThis.fetch.bind(globalThis);
}

/** Maps an HTTP failure to a typed EvaError without leaking credentials. */
export async function assertOk(response: Response, provider: string): Promise<void> {
  if (response.ok) return;
  let bodyText = '';
  try {
    bodyText = (await response.text()).slice(0, 2_000);
  } catch {
    bodyText = '';
  }

  const classified = classifyFailure(`${response.status} ${bodyText}`);
  const code =
    classified.code !== 'internal'
      ? classified.code
      : response.status === 404
        ? 'provider_misconfigured'
        : 'provider_unavailable';

  throw new EvaError(code, `${provider} request failed (HTTP ${response.status})`, {
    hint: classified.hint,
    details: { status: response.status, body: bodyText },
  });
}

export async function fetchJson<T>(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  provider: string
): Promise<T> {
  try {
    const response = await fetchImpl(url, init);
    await assertOk(response, provider);
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof EvaError) throw error;
    throw EvaError.from(error);
  }
}

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}
