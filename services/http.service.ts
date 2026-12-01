import { randomUUID } from 'node:crypto';
import { sleep } from 'n8n-workflow';
import type { IHttpRequestOptions } from 'n8n-workflow';
import type { RetryableError } from '../types';
import { getHttpStatus, isNetworkError } from '../errors';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

const IDEMPOTENT_METHODS = new Set<HttpMethod>(['GET', 'PUT', 'DELETE']);
const MUTATION_METHODS = new Set<HttpMethod>(['POST', 'PATCH']);
// Cap server-suggested Retry-After so a misbehaving server can't stall the worker indefinitely.
const MAX_RETRY_AFTER_MS = 10_000;
// Base for exponential backoff; attempt N waits BASE * 2^N ms (+jitter).
const BASE_BACKOFF_MS = 250;
// 429 backoff base. Authenticated calls fail with NodeApiError, which drops response headers, so
// Retry-After is usually unavailable; sub-second retries would just burn more of the rate limit.
const RATE_LIMIT_BACKOFF_MS = 2_000;

type Sender = (options: IHttpRequestOptions) => Promise<unknown>;

type AuthRequestCtx = {
  helpers: {
    httpRequestWithAuthentication: (credentialsType: string, options: IHttpRequestOptions) => Promise<unknown>;
  };
};

type RawRequestCtx = {
  helpers: {
    httpRequest: (options: IHttpRequestOptions) => Promise<unknown>;
  };
};

// Authenticated Pingen API request. n8n's oAuth2Api credential injects the Bearer token via
// `httpRequestWithAuthentication`; we only add the JSON:API/idempotency plumbing + retries.
export async function pingenRequest(
  ctx: AuthRequestCtx,
  credentialsType: string,
  options: object,
  maxAttempts = 3,
): Promise<unknown> {
  const send: Sender = (o) => ctx.helpers.httpRequestWithAuthentication.call(ctx, credentialsType, o);
  return runWithRetry(send, options, maxAttempts);
}

// Unauthenticated request — used for the pre-signed storage upload URL, which must NOT
// carry the Pingen bearer token (it is a short-lived signed URL to object storage).
export async function pingenRawRequest(ctx: RawRequestCtx, options: object, maxAttempts = 3): Promise<unknown> {
  const send: Sender = (o) => ctx.helpers.httpRequest(o);
  return runWithRetry(send, options, maxAttempts);
}

// Retry policy:
//   429 — always safe (server rejected before processing); honours Retry-After when present.
//   5xx and network failures (ECONNRESET, ETIMEDOUT, …) — only for idempotent methods
//         (GET/PUT/DELETE). POST/PATCH are NOT retried: a gateway timeout or dropped connection
//         can happen after Pingen already created/sent the letter, and a retry would duplicate a
//         billable letter unless the API deduplicates by Idempotency-Key.
//   Mutations still carry one Idempotency-Key reused across all attempts (429 retries included),
//   so a server that supports it can deduplicate.
//   A 404 on a *retried* DELETE means an earlier attempt already deleted the resource (its response
//   was lost to a network error/5xx), so it resolves as success (`undefined`) instead of failing.
async function runWithRetry(send: Sender, options: object, maxAttempts: number): Promise<unknown> {
  const method = ((options as { method?: string }).method ?? 'GET').toUpperCase() as HttpMethod;
  const isMutation = MUTATION_METHODS.has(method);
  const finalOptions = isMutation ? withHeader(options, 'Idempotency-Key', randomUUID()) : options;
  return attemptRequest(send, finalOptions, method, 0, maxAttempts);
}

async function attemptRequest(
  send: Sender,
  options: object,
  method: HttpMethod,
  attempt: number,
  maxAttempts: number,
): Promise<unknown> {
  try {
    return await send(options as IHttpRequestOptions);
  } catch (err) {
    const e = err as RetryableError;
    const status = getHttpStatus(err) ?? 0;
    if (method === 'DELETE' && attempt > 0 && status === 404) {
      return undefined;
    }
    const isIdempotent = IDEMPOTENT_METHODS.has(method);
    const retryable = status === 429 || (isIdempotent && (status >= 500 || isNetworkError(err)));
    if (!retryable || attempt === maxAttempts - 1) {
      throw err;
    }
    const backoffBase = status === 429 ? RATE_LIMIT_BACKOFF_MS : BASE_BACKOFF_MS;
    const base = Math.max(extractRetryAfterMs(e), backoffBase * 2 ** attempt);
    const waitMs = Math.round(base * (0.8 + Math.random() * 0.4));
    await sleep(waitMs);
    return attemptRequest(send, options, method, attempt + 1, maxAttempts);
  }
}

function withHeader(options: object, name: string, value: string): object {
  const base = options as { headers?: Record<string, string> };
  return { ...options, headers: { ...(base.headers ?? {}), [name]: value } };
}

// Only raw axios-style errors keep response headers; NodeApiError (authenticated requests) does
// not, in which case this returns 0 and the exponential backoff applies. Not worked around with
// `ignoreHttpStatusErrors`, because n8n's OAuth2 token refresh relies on the 401 being thrown.
function extractRetryAfterMs(e: RetryableError): number {
  const v = e.response?.headers?.['retry-after'];
  if (typeof v !== 'string') {
    return 0;
  }
  const seconds = parseInt(v, 10);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
}
