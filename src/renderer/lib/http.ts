import { invoke, isTauri } from '@tauri-apps/api/core';

export interface HttpRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface HttpResponse {
  status: number;
  body: string;
}

/**
 * Sends a request from the native side (Rust), where CORS does not
 * apply. Falls back to fetch in a plain browser and in tests.
 */
export async function httpRequest(request: HttpRequest): Promise<HttpResponse> {
  if (isTauri()) {
    return invoke<HttpResponse>('http_request', { request });
  }
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
  });
  return { status: response.status, body: await response.text() };
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Finds the human-readable message in the error shapes the supported databases use. */
function errorMessage(body: unknown): string | undefined {
  if (typeof body === 'string') return body.slice(0, 500) || undefined;
  if (Array.isArray(body)) return errorMessage(body[0]);
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    for (const key of ['message', 'errorMessage', 'reason', 'detail', 'errors', 'error', 'status']) {
      const found = b[key] ? errorMessage(b[key]) : undefined;
      if (found) return found;
    }
  }
  return undefined;
}

export async function requestJson<T>(
  method: string,
  url: string,
  headers: Record<string, string>,
  body?: unknown,
): Promise<T> {
  const response = await httpRequest({
    method,
    url,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  let parsed: unknown = response.body;
  try {
    parsed = response.body ? JSON.parse(response.body) : undefined;
  } catch {
    // Not JSON: keep the raw text, which is still useful in an error message.
  }

  if (response.status < 200 || response.status >= 300) {
    throw new HttpError(
      response.status,
      `Request failed (${response.status})${errorMessage(parsed) ? `: ${errorMessage(parsed)}` : ''}`,
    );
  }
  return parsed as T;
}

export function basicAuth(username = '', password = ''): string {
  const bytes = new TextEncoder().encode(`${username}:${password}`);
  return `Basic ${btoa(String.fromCharCode(...bytes))}`;
}
