import type { INode, JsonObject } from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

export const TEST_NODE: INode = {
  id: 'node-1',
  name: 'Pingen',
  type: 'n8n-nodes-pingen2.pingen',
  typeVersion: 1,
  position: [0, 0],
  parameters: {},
};

// NodeApiError only reads the status from errors whose constructor is literally named AxiosError.
class AxiosError extends Error {
  isAxiosError = true;
  constructor(
    message: string,
    public response: { status: number; headers?: Record<string, string>; data?: unknown },
  ) {
    super(message);
  }
}

/**
 * Builds the error `httpRequestWithAuthentication` rejects with: n8n-core wraps the axios error in
 * `new NodeApiError(node, axiosError)`, which drops `.response` (and its headers) and keeps the
 * status only as the string `httpCode`, with an object body in `context.data`.
 */
export function n8nApiError(status: number, data?: unknown, headers?: Record<string, string>): NodeApiError {
  const axiosError = new AxiosError(`Request failed with status code ${status}`, { status, data, headers });
  return new NodeApiError(TEST_NODE, axiosError as unknown as JsonObject);
}

/**
 * Builds the error `httpRequestWithAuthentication` rejects with when the connection itself fails
 * (no HTTP response): NodeApiError keeps the system error code (e.g. ECONNRESET) in `httpCode`.
 */
export function n8nNetworkError(code: string): NodeApiError {
  const systemError = Object.assign(new Error(`socket hang up (${code})`), { code });
  return new NodeApiError(TEST_NODE, systemError as unknown as JsonObject);
}
