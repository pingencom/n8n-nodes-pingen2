import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { extractErrorMessage, getHttpBody, getHttpStatus, isNetworkError, toNodeError } from '../../errors';
import { n8nApiError, n8nNetworkError, TEST_NODE } from '../helpers/nodeApiError';

describe('getHttpStatus', () => {
  it('reads response.status from raw axios-style errors', () => {
    expect(getHttpStatus(Object.assign(new Error('x'), { response: { status: 429 } }))).toBe(429);
  });

  it('reads httpCode from NodeApiError built by n8n-core', () => {
    const err = n8nApiError(404, { message: 'gone' });
    expect(err.httpCode).toBe('404');
    expect(getHttpStatus(err)).toBe(404);
  });

  it.each([
    ['null', null],
    ['a string', 'boom'],
    ['an error without status', new Error('x')],
    ['a non-numeric httpCode', { httpCode: 'abc' }],
    ['an out-of-range httpCode', { httpCode: '42' }],
    ['a null httpCode', { httpCode: null }],
  ])('returns undefined for %s', (_label, error) => {
    expect(getHttpStatus(error)).toBeUndefined();
  });
});

describe('getHttpBody', () => {
  it('prefers response.data', () => {
    expect(getHttpBody({ response: { data: 'raw' }, context: { data: 'ctx' } })).toBe('raw');
  });

  it('falls back to NodeApiError context.data', () => {
    expect(getHttpBody(n8nApiError(422, { errors: [{ detail: 'bad zip' }] }))).toEqual({
      errors: [{ detail: 'bad zip' }],
    });
  });

  it('returns undefined for non-objects', () => {
    expect(getHttpBody(undefined)).toBeUndefined();
  });
});

describe('extractErrorMessage', () => {
  it('extracts JSON:API details and status from a NodeApiError', () => {
    expect(extractErrorMessage(n8nApiError(422, { errors: [{ detail: 'bad zip' }] }))).toBe('[422] bad zip');
  });

  it('falls back to NodeApiError description when there is no usable body', () => {
    const err = n8nApiError(500, 'plain text body');
    err.description = 'Upstream exploded';
    expect(extractErrorMessage(err)).toBe('[500] Upstream exploded');
  });

  it('stringifies non-object errors', () => {
    expect(extractErrorMessage('plain')).toBe('plain');
    expect(extractErrorMessage(null)).toBe('null');
  });
});

describe('toNodeError', () => {
  it('returns NodeApiError unchanged', () => {
    const err = n8nApiError(500);
    expect(toNodeError(TEST_NODE, err)).toBe(err);
    expect(err.context.itemIndex).toBeUndefined();
  });

  it('attaches the item index to a passed-through NodeApiError', () => {
    const err = n8nApiError(422);
    expect(toNodeError(TEST_NODE, err, 3)).toBe(err);
    expect(err.context.itemIndex).toBe(3);
  });

  it('keeps an item index that is already set', () => {
    const err = new NodeOperationError(TEST_NODE, 'bad', { itemIndex: 1 });
    toNodeError(TEST_NODE, err, 5);
    expect(err.context.itemIndex).toBe(1);
  });

  it.each([
    ['a thrown string', 'boom'],
    ['null', null],
  ])('wraps %s in NodeOperationError', (_label, error) => {
    const result = toNodeError(TEST_NODE, error, 2);
    expect(result).toBeInstanceOf(NodeOperationError);
    expect(result.message).toBe(String(error));
  });

  it.each([
    ['a network error code', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['an axios error without response', Object.assign(new Error('aborted'), { isAxiosError: true })],
    ['an error with a response', Object.assign(new Error('bad'), { response: { status: 400 } })],
  ])('wraps %s in NodeApiError', (_label, error) => {
    expect(toNodeError(TEST_NODE, error)).toBeInstanceOf(NodeApiError);
  });

  it('treats non-network error codes as operation errors', () => {
    const err = Object.assign(new Error('missing file'), { code: 'ENOENT' });
    expect(toNodeError(TEST_NODE, err)).toBeInstanceOf(NodeOperationError);
  });
});

describe('isNetworkError', () => {
  it.each([
    ['a raw system error code', Object.assign(new Error('reset'), { code: 'ECONNRESET' })],
    ['NodeApiError httpCode from n8n-core', n8nNetworkError('ETIMEDOUT')],
  ])('detects %s', (_label, error) => {
    expect(isNetworkError(error)).toBe(true);
  });

  it.each([
    ['an HTTP error', n8nApiError(503)],
    ['a non-network code', Object.assign(new Error('missing'), { code: 'ENOENT' })],
    ['a plain error', new Error('x')],
    ['null', null],
    ['a string', 'ECONNRESET'],
  ])('ignores %s', (_label, error) => {
    expect(isNetworkError(error)).toBe(false);
  });
});
