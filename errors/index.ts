import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import type { INode, JsonObject } from 'n8n-workflow';
import { tryParseJson } from '../utils/response';
import type { RetryableError } from '../types';

type HttpErrorLike = RetryableError & {
  httpCode?: unknown;
  context?: { data?: unknown };
};

/**
 * HTTP status of a failed request. Raw axios-style errors (helpers.httpRequest) carry
 * `response.status`; errors from `httpRequestWithAuthentication` arrive already wrapped by
 * n8n-core in a NodeApiError, which drops `.response` and keeps the status only as the string
 * `httpCode`. Read both so status-based logic (404 tolerance, retries) works either way.
 */
export function getHttpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }
  const e = error as HttpErrorLike;
  const status = e.response?.status;
  if (typeof status === 'number' && status > 0) {
    return status;
  }
  const code = Number(e.httpCode);
  return Number.isInteger(code) && code >= 100 && code < 600 ? code : undefined;
}

/** Response body of a failed request: `response.data`, or NodeApiError's `context.data`. */
export function getHttpBody(error: unknown): unknown {
  if (error === null || typeof error !== 'object') {
    return undefined;
  }
  const e = error as HttpErrorLike;
  return e.response?.data ?? e.context?.data;
}

// Transport-level failures that should surface as service (API) errors rather than input errors.
const NETWORK_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
]);

/**
 * True for transport-level failures (connection reset, timeout, DNS…). Raw axios errors carry the
 * code in `.code`; NodeApiError (from httpRequestWithAuthentication) keeps it as the string `httpCode`.
 */
export function isNetworkError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const e = error as { code?: unknown; httpCode?: unknown };
  return [e.code, e.httpCode].some((c) => typeof c === 'string' && NETWORK_ERROR_CODES.has(c));
}

export function extractErrorMessage(error: unknown): string {
  if (error === null || typeof error !== 'object') {
    return String(error);
  }
  const err = error as RetryableError & { description?: unknown };
  // NodeApiError (from httpRequestWithAuthentication) replaces `message` with a generic status text
  // and keeps the service's own explanation in `description`; prefer it as the fallback.
  let message = typeof err.description === 'string' && err.description ? err.description : err.message;
  const body = getHttpBody(error);

  if (body != null) {
    const parsed = tryParseJson(body);
    if (parsed && typeof parsed === 'object') {
      const b = parsed as {
        error?: { message?: unknown };
        message?: unknown;
        errors?: unknown;
      };
      const joinedErrors = Array.isArray(b.errors)
        ? (b.errors as Array<{ detail?: unknown; title?: unknown }>)
            .map((e) => (typeof e?.detail === 'string' ? e.detail : typeof e?.title === 'string' ? e.title : ''))
            .filter((s) => s.length > 0)
            .join('; ')
        : '';
      const errMsg = typeof b.error?.message === 'string' ? b.error.message : '';
      const plainMsg = typeof b.message === 'string' ? b.message : '';
      message = errMsg || plainMsg || joinedErrors || message;
    } else if (typeof body === 'string') {
      message = 'Server returned a non-JSON response.';
    }
  }

  const status = getHttpStatus(error);
  if (status) {
    message = `[${status}] ${message}`;
  }
  return message;
}

/**
 * Normalise anything caught in a node into an n8n error class. Errors that already are
 * NodeApiError/NodeOperationError pass through unchanged. HTTP failures carry a `.response`
 * (non-2xx), are axios errors, or carry a network `.code` (e.g. ECONNRESET) and become NodeApiError so the n8n UI
 * keeps the full response context. Everything else is a user-input/validation error thrown by
 * the handlers and becomes NodeOperationError, since NodeApiError would mislabel it as a
 * service fault.
 */
export function toNodeError(node: INode, error: unknown, itemIndex?: number): NodeApiError | NodeOperationError {
  if (error instanceof NodeOperationError || error instanceof NodeApiError) {
    // n8n-core throws NodeApiError without an item index; attach it so the UI can point at the item.
    if (itemIndex !== undefined && error.context.itemIndex === undefined) {
      error.context.itemIndex = itemIndex;
    }
    return error;
  }
  const options = itemIndex === undefined ? {} : { itemIndex };
  if (error === null || typeof error !== 'object') {
    return new NodeOperationError(node, String(error), options);
  }
  const e = error as { response?: unknown; isAxiosError?: unknown };
  const isHttpError = e.response !== undefined || e.isAxiosError === true || isNetworkError(error);
  if (isHttpError) {
    return new NodeApiError(node, error as JsonObject, options);
  }
  return new NodeOperationError(node, error as Error, options);
}
