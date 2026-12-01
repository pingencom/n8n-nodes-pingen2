// Backoff waits are asserted, not actually slept.
jest.mock('n8n-workflow', () => ({ ...jest.requireActual('n8n-workflow'), sleep: jest.fn(async () => undefined) }));

import { sleep } from 'n8n-workflow';
import { pingenRequest, pingenRawRequest } from '../../services/http.service';
import { n8nApiError, n8nNetworkError } from '../helpers/nodeApiError';

const CRED = 'pingenOAuth2Api';

// Build a ctx whose authenticated helper is driven by the given jest mock.
const authCtx = (mock: jest.Mock) => ({ helpers: { httpRequestWithAuthentication: mock } });

const sleepMock = sleep as jest.MockedFunction<typeof sleep>;

beforeEach(() => sleepMock.mockClear());

describe('pingenRequest (authenticated, with retry)', () => {
  it('returns on first success and forwards the credential type', async () => {
    const req = jest.fn().mockResolvedValue('ok');
    const result = await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(result).toBe('ok');
    expect(req).toHaveBeenCalledTimes(1);
    expect(req.mock.calls[0][0]).toBe(CRED);
  });

  it('retries on 5xx up to maxAttempts', async () => {
    const err = Object.assign(new Error('fail'), { response: { status: 503 } });
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' }, 2)).rejects.toThrow(/fail/);
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('retries 5xx NodeApiError thrown by httpRequestWithAuthentication', async () => {
    const req = jest.fn().mockRejectedValueOnce(n8nApiError(503)).mockResolvedValueOnce('ok');
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).resolves.toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx NodeApiError', async () => {
    const err = n8nApiError(404);
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).rejects.toBe(err);
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('retries on 429 and honours Retry-After header', async () => {
    const err429 = Object.assign(new Error('limit'), {
      response: { status: 429, headers: { 'retry-after': '1' } },
    });
    const req = jest.fn().mockRejectedValueOnce(err429).mockResolvedValueOnce('ok');
    const result = await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(result).toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['GET', 400],
    ['POST', 400],
    ['GET', 404],
  ])('does not retry %s on %i (non-429 4xx)', async (method, statusCode) => {
    const err = Object.assign(new Error('bad'), { response: { status: statusCode } });
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method, url: 'x' })).rejects.toThrow();
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('handles non-string retry-after', async () => {
    const err500 = Object.assign(new Error('boom'), {
      response: { status: 500, headers: { 'retry-after': ['bad'] } },
    });
    const req = jest.fn().mockRejectedValueOnce(err500).mockResolvedValueOnce('ok');
    const result = await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(result).toBe('ok');
  });

  it('handles error with no response status', async () => {
    const err = new Error('network');
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).rejects.toThrow(/network/);
    expect(req).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['NodeApiError from httpRequestWithAuthentication', () => n8nNetworkError('ECONNRESET')],
    ['raw system error', () => Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })],
  ])('retries an idempotent GET after a network failure (%s)', async (_label, makeErr) => {
    const req = jest.fn().mockRejectedValueOnce(makeErr()).mockResolvedValueOnce('ok');
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).resolves.toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledTimes(1);
  });

  it.each(['PUT', 'DELETE'])('retries idempotent %s after a network failure', async (method) => {
    const req = jest.fn().mockRejectedValueOnce(n8nNetworkError('ECONNRESET')).mockResolvedValueOnce('ok');
    await expect(pingenRequest(authCtx(req), CRED, { method, url: 'x' })).resolves.toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('gives up after maxAttempts network failures', async () => {
    const err = n8nNetworkError('ECONNREFUSED');
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).rejects.toBe(err);
    expect(req).toHaveBeenCalledTimes(3);
  });

  it.each(['POST', 'PATCH'])('does NOT retry %s after a network failure (could duplicate a letter)', async (method) => {
    const err = n8nNetworkError('ECONNRESET');
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method, url: 'x' })).rejects.toBe(err);
    expect(req).toHaveBeenCalledTimes(1);
  });

  it.each(['POST', 'PATCH'])('does NOT retry %s on 5xx (could duplicate a letter)', async (method) => {
    const err = n8nApiError(504);
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method, url: 'x' })).rejects.toBe(err);
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('backs off for seconds on 429 when Retry-After is unavailable (NodeApiError)', async () => {
    const req = jest.fn().mockRejectedValueOnce(n8nApiError(429)).mockResolvedValueOnce('ok');
    await expect(pingenRequest(authCtx(req), CRED, { method: 'POST', url: 'x' })).resolves.toBe('ok');
    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(sleepMock.mock.calls[0]![0]).toBeGreaterThanOrEqual(1_600);
  });

  it('honours a Retry-After header larger than the backoff', async () => {
    const err = Object.assign(new Error('limit'), { response: { status: 429, headers: { 'retry-after': '8' } } });
    const req = jest.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');
    await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(sleepMock.mock.calls[0]![0]).toBeGreaterThanOrEqual(6_400);
  });

  it('uses a short backoff for idempotent 5xx retries', async () => {
    const req = jest.fn().mockRejectedValueOnce(n8nApiError(503)).mockResolvedValueOnce('ok');
    await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(sleepMock.mock.calls[0]![0]).toBeLessThan(1_000);
  });

  it('retries PATCH on 429 (always safe)', async () => {
    const err = Object.assign(new Error('limit'), { response: { status: 429 } });
    const req = jest.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');
    const result = await pingenRequest(authCtx(req), CRED, { method: 'PATCH', url: 'x' });
    expect(result).toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('attaches Idempotency-Key on POST and reuses it across retries', async () => {
    const err = Object.assign(new Error('limit'), { response: { status: 429 } });
    const req = jest.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');
    await pingenRequest(authCtx(req), CRED, { method: 'POST', url: 'x', headers: { 'X-Other': 'preserved' } });
    const call1 = req.mock.calls[0][1] as { headers: Record<string, string> };
    const call2 = req.mock.calls[1][1] as { headers: Record<string, string> };
    expect(call1.headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/i);
    expect(call1.headers['Idempotency-Key']).toBe(call2.headers['Idempotency-Key']);
    expect(call1.headers['X-Other']).toBe('preserved');
  });

  it('does NOT attach Idempotency-Key on GET', async () => {
    const req = jest.fn().mockResolvedValue('ok');
    await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    const call = req.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(call.headers?.['Idempotency-Key']).toBeUndefined();
  });

  it.each([
    ['zero/negative', '-5'],
    ['non-numeric', 'later'],
  ])('ignores invalid Retry-After value (%s)', async (_label, retryAfter) => {
    const err429 = Object.assign(new Error('limit'), {
      response: { status: 429, headers: { 'retry-after': retryAfter } },
    });
    const req = jest.fn().mockRejectedValueOnce(err429).mockResolvedValueOnce('ok');
    const result = await pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' });
    expect(result).toBe('ok');
  });

  it('defaults method to GET when omitted', async () => {
    const err = Object.assign(new Error('fail'), { response: { status: 503 } });
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { url: 'x' }, 2)).rejects.toThrow();
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('treats 404 on a retried DELETE as success (an earlier attempt already deleted it)', async () => {
    const req = jest.fn().mockRejectedValueOnce(n8nNetworkError('ECONNRESET')).mockRejectedValueOnce(n8nApiError(404));
    await expect(pingenRequest(authCtx(req), CRED, { method: 'DELETE', url: 'x' })).resolves.toBeUndefined();
    expect(req).toHaveBeenCalledTimes(2);
  });

  it('still fails a DELETE that returns 404 on the first attempt', async () => {
    const err = n8nApiError(404);
    const req = jest.fn().mockRejectedValue(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'DELETE', url: 'x' })).rejects.toBe(err);
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('does not swallow 404 on a retried GET', async () => {
    const err = n8nApiError(404);
    const req = jest.fn().mockRejectedValueOnce(n8nApiError(503)).mockRejectedValueOnce(err);
    await expect(pingenRequest(authCtx(req), CRED, { method: 'GET', url: 'x' })).rejects.toBe(err);
  });
});

describe('pingenRawRequest (unauthenticated signed-URL upload)', () => {
  it('sends via the plain httpRequest helper without a credential', async () => {
    const req = jest.fn().mockResolvedValue('stored');
    const ctx = { helpers: { httpRequest: req } };
    const result = await pingenRawRequest(ctx, { method: 'PUT', url: 'signed-url' });
    expect(result).toBe('stored');
    expect(req).toHaveBeenCalledTimes(1);
  });

  it('does NOT attach Idempotency-Key on PUT', async () => {
    const req = jest.fn().mockResolvedValue('ok');
    const ctx = { helpers: { httpRequest: req } };
    await pingenRawRequest(ctx, { method: 'PUT', url: 'signed-url' });
    const call = req.mock.calls[0][0] as { headers?: Record<string, string> };
    expect(call.headers?.['Idempotency-Key']).toBeUndefined();
  });

  it('retries PUT on 5xx (idempotent) then succeeds', async () => {
    const err = Object.assign(new Error('storage'), { response: { status: 502 } });
    const req = jest.fn().mockRejectedValueOnce(err).mockResolvedValueOnce('ok');
    const ctx = { helpers: { httpRequest: req } };
    const result = await pingenRawRequest(ctx, { method: 'PUT', url: 'signed-url' });
    expect(result).toBe('ok');
    expect(req).toHaveBeenCalledTimes(2);
  });
});
