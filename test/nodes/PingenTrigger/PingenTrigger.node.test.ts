import type {
  IHookFunctions,
  ILoadOptionsFunctions,
  INode,
  IWebhookFunctions,
  IWebhookResponseData,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';
import { createHmac } from 'node:crypto';
import { PingenTrigger } from '../../../nodes/PingenTrigger/PingenTrigger.node';
import { WEBHOOK_DELIVERED, WEBHOOK_ISSUES, WEBHOOK_SENT, WEBHOOK_UNDELIVERABLE } from '../../fixtures/webhookFixtures';
import { createMockCtx } from '../../helpers/mockCtx';
import { n8nApiError } from '../../helpers/nodeApiError';

const SECRET = 'whsec_live_42';
const sign = (body: string, secret = SECRET) => createHmac('sha256', secret).update(body).digest('hex');
const JSON_API = 'application/vnd.api+json';

type MockOpts = {
  rawBody?: string | Buffer;
  headers?: Record<string, unknown>;
  params?: Record<string, unknown>;
  // Node static data; defaults to the signing key `create` would have stored.
  staticData?: Record<string, unknown>;
};

function mockWebhookCtx(opts: MockOpts = {}): IWebhookFunctions {
  const params = { eventType: 'delivered', ...opts.params };
  const staticData = opts.staticData ?? { webhookId: 'wh-1', signingKey: SECRET };
  const rawBody = typeof opts.rawBody === 'string' ? Buffer.from(opts.rawBody, 'utf8') : opts.rawBody;
  return {
    getNodeParameter: jest.fn((name: string, def?: unknown) =>
      name in params ? params[name as keyof typeof params] : def,
    ),
    getHeaderData: jest.fn(() => opts.headers ?? {}),
    getRequestObject: jest.fn(() => ({ rawBody })),
    getWorkflowStaticData: jest.fn(() => staticData),
  } as unknown as IWebhookFunctions;
}

const node = new PingenTrigger();
const run = (opts: MockOpts) => node.webhook.call(mockWebhookCtx(opts)) as Promise<IWebhookResponseData>;

const signedRequest = (fixture: object, eventType: string, overrides: Partial<MockOpts> = {}): MockOpts => {
  const raw = JSON.stringify(fixture);
  return {
    rawBody: raw,
    headers: { 'content-type': JSON_API, signature: sign(raw), ...overrides.headers },
    params: { eventType, ...overrides.params },
    ...overrides,
  };
};

describe('PingenTrigger.description', () => {
  it('declares trigger group and no inputs', () => {
    expect(node.description.group).toContain('trigger');
    expect(node.description.inputs).toEqual([]);
  });

  it('exposes a POST webhook whose path follows the selected Event Type', () => {
    const webhook = node.description.webhooks?.[0];
    expect(webhook?.httpMethod).toBe('POST');
    expect(webhook?.path).toBe('={{$parameter["eventType"]}}');
  });

  it('does not show a webhook secret field (it would leak into exported workflows)', () => {
    const visible = node.description.properties.filter((p) => p.type !== 'hidden').map((p) => p.name);
    expect(visible).not.toContain('webhookSecret');
  });

  it('keeps the legacy webhookSecret as a hidden parameter so n8n does not drop it from ≤0.3.x workflows', () => {
    const legacy = node.description.properties.find((p) => p.name === 'webhookSecret');
    expect(legacy).toMatchObject({ type: 'hidden', default: '' });
  });

  it('lists all four Pingen event types', () => {
    const eventProp = node.description.properties.find((p) => p.name === 'eventType');
    const values = (eventProp as { options: Array<{ value: string }> }).options.map((o) => o.value);
    expect(values).toEqual(['issues', 'sent', 'delivered', 'undeliverable']);
  });

  it('renders subtitle showing the selected event type', () => {
    expect(node.description.subtitle).toContain('eventType');
  });
});

describe('PingenTrigger.webhook() — JSON:API payloads from Pingen docs', () => {
  it.each([
    ['sent', WEBHOOK_SENT, 'webhook_sent'],
    ['issues', WEBHOOK_ISSUES, 'webhook_issues'],
    ['undeliverable', WEBHOOK_UNDELIVERABLE, 'webhook_undeliverable'],
    ['delivered', WEBHOOK_DELIVERED, 'webhook_delivered'],
  ])('flattens %s webhook with relationship ids', async (eventType, fixture, expectedType) => {
    const result = await run(signedRequest(fixture, eventType));
    expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({
      eventType,
      type: expectedType,
      id: fixture.data.id,
      letter_id: fixture.data.relationships.letter.data.id,
      event_id: fixture.data.relationships.event.data.id,
      organisation_id: fixture.data.relationships.organisation.data.id,
    });
  });

  it('surfaces the reason on issues events', async () => {
    const result = await run(signedRequest(WEBHOOK_ISSUES, 'issues'));
    expect(result.workflowData?.[0]?.[0]?.json).toMatchObject({ reason: 'Content failed inspection' });
  });

  it('surfaces corrected_address on undeliverable events', async () => {
    const result = await run(signedRequest(WEBHOOK_UNDELIVERABLE, 'undeliverable'));
    const json = result.workflowData?.[0]?.[0]?.json as { corrected_address: { zip: string } };
    expect(json.corrected_address).toMatchObject({ zip: '8051', city: 'Zürich' });
  });
});

describe('PingenTrigger.webhook() — protocol & security', () => {
  const raw = JSON.stringify(WEBHOOK_DELIVERED);

  it('accepts Signature header case-insensitively', async () => {
    const result = await run({ rawBody: raw, headers: { 'content-type': JSON_API, Signature: sign(raw) } });
    expect(result.workflowData).toBeDefined();
  });

  it('accepts Content-Type header case-insensitively and with charset', async () => {
    const result = await run({
      rawBody: raw,
      headers: { 'Content-Type': 'Application/VND.API+JSON; charset=utf-8', signature: sign(raw) },
    });
    expect(result.workflowData).toBeDefined();
  });

  it.each([
    ['missing Content-Type', {}],
    ['application/json only', { 'content-type': 'application/json' }],
    ['text/plain', { 'content-type': 'text/plain' }],
  ])('rejects with 415 when %s', async (_label, headers) => {
    const result = await run({ rawBody: raw, headers: { ...headers, signature: sign(raw) } });
    expect(result.webhookResponse).toMatchObject({ status: 415 });
  });

  it.each([
    ['missing signature', { 'content-type': JSON_API }],
    ['empty signature', { 'content-type': JSON_API, signature: '' }],
    ['wrong signature', { 'content-type': JSON_API, signature: sign(raw, 'other-secret') }],
    ['tampered payload', null], // special: tamper rawBody after signing
  ])('rejects with 401 when %s', async (label, headers) => {
    const opts: MockOpts =
      label === 'tampered payload'
        ? { rawBody: raw.replace('delivered', 'sent'), headers: { 'content-type': JSON_API, signature: sign(raw) } }
        : { rawBody: raw, headers: headers as Record<string, unknown> };
    const result = await run(opts);
    expect(result.webhookResponse).toMatchObject({ status: 401 });
  });

  it.each([
    ['empty string body', ''],
    ['undefined body', undefined],
  ])('returns 400 when %s', async (_label, rawBody) => {
    const result = await run({ rawBody, headers: { 'content-type': JSON_API, signature: sign('') } });
    expect(result.webhookResponse).toMatchObject({ status: 400 });
  });

  it('returns 400 when body is valid-signature garbage', async () => {
    const garbage = 'not-json-at-all';
    const result = await run({
      rawBody: garbage,
      headers: { 'content-type': JSON_API, signature: sign(garbage) },
    });
    expect(result.webhookResponse).toMatchObject({ status: 400 });
  });

  it('returns 422 when the JSON payload lacks a JSON:API data envelope', async () => {
    const bogus = JSON.stringify({ something: 'else' });
    const result = await run({
      rawBody: bogus,
      headers: { 'content-type': JSON_API, signature: sign(bogus) },
    });
    expect(result.webhookResponse).toMatchObject({ status: 422 });
  });

  it('runs signature check BEFORE content-type (unauthenticated callers get 401, not 415)', async () => {
    const result = await run({
      rawBody: raw,
      headers: { 'content-type': 'text/plain', signature: 'deadbeef' + 'f'.repeat(56) },
    });
    expect(result.webhookResponse).toMatchObject({ status: 401 });
  });

  it.each([
    ['empty', { webhookId: 'wh-1', signingKey: '' }],
    ['missing (webhook registered by an older node version)', { webhookId: 'wh-1' }],
    ['not a string', { webhookId: 'wh-1', signingKey: 42 }],
  ])('rejects when the stored signing key is %s (prevents accepting unsigned webhooks)', async (_label, staticData) => {
    const result = await run({
      rawBody: raw,
      headers: { 'content-type': JSON_API, signature: sign(raw, '') },
      staticData,
    });
    expect(result.webhookResponse).toMatchObject({ status: 401 });
  });

  describe('legacy webhookSecret fallback (webhook registered by ≤0.3.x, not yet re-registered)', () => {
    const LEGACY = 'legacy-user-secret';

    it('accepts a request signed with the legacy secret when no key is stored', async () => {
      const result = await run({
        rawBody: raw,
        headers: { 'content-type': JSON_API, signature: sign(raw, LEGACY) },
        params: { webhookSecret: LEGACY },
        staticData: {},
      });
      expect(result.workflowData).toBeDefined();
    });

    it('prefers the stored generated key over the legacy secret', async () => {
      const result = await run({
        rawBody: raw,
        headers: { 'content-type': JSON_API, signature: sign(raw, LEGACY) },
        params: { webhookSecret: LEGACY },
        staticData: { webhookId: 'wh-1', signingKey: SECRET },
      });
      expect(result.webhookResponse).toMatchObject({ status: 401 });
    });

    it('rejects when neither a stored key nor a legacy secret is present', async () => {
      const result = await run({
        rawBody: raw,
        headers: { 'content-type': JSON_API, signature: sign(raw, '') },
        params: { webhookSecret: undefined },
        staticData: {},
      });
      expect(result.webhookResponse).toMatchObject({ status: 401 });
    });
  });
});

const WEBHOOK_URL = 'https://n8n.example.com/webhook/abc/delivered';

function mockHookCtx(
  opts: {
    params?: Record<string, unknown>;
    staticData?: Record<string, unknown>;
    responses?: unknown[];
  } = {},
) {
  const staticData = opts.staticData ?? {};
  const authMock = jest.fn();
  (opts.responses ?? []).forEach((r) => {
    if (r instanceof Error) {
      authMock.mockRejectedValueOnce(r);
    } else {
      authMock.mockResolvedValueOnce(r);
    }
  });
  const params = {
    environment: 'production',
    organisationId: 'org-1',
    eventType: 'delivered',
    ...opts.params,
  };
  const ctx = {
    getNodeParameter: jest.fn((name: string, fallback?: unknown) =>
      name in params ? params[name as keyof typeof params] : fallback,
    ),
    getNodeWebhookUrl: jest.fn(() => WEBHOOK_URL),
    getNode: jest.fn(() => ({ name: 'Pingen Trigger', type: 'pingenTrigger', typeVersion: 1 })),
    getWorkflowStaticData: jest.fn(() => staticData),
    helpers: { httpRequestWithAuthentication: authMock },
  } as unknown as IHookFunctions;
  return { ctx, staticData, authMock };
}

const hooks = new PingenTrigger().webhookMethods.default;

describe('PingenTrigger.description — managed webhook wiring', () => {
  const n = new PingenTrigger();

  it('declares both production and staging OAuth2 credentials', () => {
    const credNames = n.description.credentials?.map((c) => c.name);
    expect(credNames).toEqual(expect.arrayContaining(['pingenOAuth2Api', 'pingenStagingOAuth2Api']));
  });

  it('exposes environment and organisation selectors', () => {
    const names = n.description.properties.map((p) => p.name);
    expect(names).toEqual(expect.arrayContaining(['environment', 'organisationId', 'eventType']));
  });
});

describe('PingenTrigger.webhookMethods.checkExists', () => {
  const ours = { id: 'wh-1', attributes: { url: WEBHOOK_URL, event_category: 'delivered' } };

  it('returns true when our stored webhook exists and we hold its signing key', async () => {
    const { ctx, staticData, authMock } = mockHookCtx({
      staticData: { webhookId: 'wh-1', signingKey: 'k'.repeat(32) },
      responses: [
        { data: [{ id: 'wh-other', attributes: { url: 'https://other', event_category: 'delivered' } }, ours] },
      ],
    });
    await expect(hooks.checkExists.call(ctx)).resolves.toBe(true);
    expect(staticData).toEqual({ webhookId: 'wh-1', signingKey: 'k'.repeat(32) });
    expect(authMock).toHaveBeenCalledTimes(1);
    expect(authMock.mock.calls[0][1]).toMatchObject({
      method: 'GET',
      url: expect.stringContaining('/organisations/org-1/webhooks'),
    });
  });

  it('replaces a matching webhook whose signing key we do not hold (registered by an older version)', async () => {
    const { ctx, authMock } = mockHookCtx({ staticData: { webhookId: 'wh-1' }, responses: [{ data: [ours] }, {}] });
    await expect(hooks.checkExists.call(ctx)).resolves.toBe(false);
    expect(authMock).toHaveBeenCalledTimes(2);
    expect(authMock.mock.calls[1][1]).toMatchObject({
      method: 'DELETE',
      url: expect.stringContaining('/webhooks/wh-1'),
    });
  });

  it('removes duplicate/foreign webhooks for this URL that are not the stored one', async () => {
    const dup = { ...ours, id: 'wh-dup' };
    const { ctx, authMock } = mockHookCtx({
      staticData: { webhookId: 'wh-gone', signingKey: 'k'.repeat(32) },
      responses: [{ data: [ours, dup] }, {}, n8nApiError(404)],
    });
    await expect(hooks.checkExists.call(ctx)).resolves.toBe(false);
    const deleted = authMock.mock.calls.slice(1).map((c) => (c[1] as { url: string }).url);
    expect(deleted).toEqual([expect.stringContaining('/webhooks/wh-1'), expect.stringContaining('/webhooks/wh-dup')]);
  });

  it('surfaces a failure to remove a stale webhook', async () => {
    const { ctx } = mockHookCtx({ responses: [{ data: [ours] }, n8nApiError(500)] });
    await expect(hooks.checkExists.call(ctx)).rejects.toBeInstanceOf(NodeApiError);
  });

  it('returns false without deleting anything when no webhook matches the URL + event category', async () => {
    const { ctx, staticData, authMock } = mockHookCtx({
      responses: [{ data: [{ id: 'wh-x', attributes: { url: WEBHOOK_URL, event_category: 'sent' } }] }],
    });
    await expect(hooks.checkExists.call(ctx)).resolves.toBe(false);
    expect(staticData.webhookId).toBeUndefined();
    expect(authMock).toHaveBeenCalledTimes(1);
  });

  it('handles an empty/absent webhook list', async () => {
    const { ctx } = mockHookCtx({ responses: [{}] });
    await expect(hooks.checkExists.call(ctx)).resolves.toBe(false);
  });
});

describe('PingenTrigger.webhookMethods.create', () => {
  it('registers the webhook with a generated signing key and stores id + key', async () => {
    const { ctx, staticData, authMock } = mockHookCtx({ responses: [{ data: { id: 'wh-new' } }] });
    await expect(hooks.create.call(ctx)).resolves.toBe(true);
    expect(staticData.webhookId).toBe('wh-new');
    expect(staticData.signingKey).toMatch(/^[0-9a-f]{32}$/);
    const body = JSON.parse(authMock.mock.calls[0][1].body);
    expect(body.data).toMatchObject({
      type: 'webhooks',
      attributes: { event_category: 'delivered', url: WEBHOOK_URL, signing_key: staticData.signingKey },
    });
    expect(authMock.mock.calls[0][1].method).toBe('POST');
  });

  it('generates a different signing key for every registration', async () => {
    const a = mockHookCtx({ responses: [{ data: { id: 'wh-a' } }] });
    const b = mockHookCtx({ responses: [{ data: { id: 'wh-b' } }] });
    await hooks.create.call(a.ctx);
    await hooks.create.call(b.ctx);
    expect(a.staticData.signingKey).not.toBe(b.staticData.signingKey);
  });

  it('returns false and stores nothing when the API response has no id', async () => {
    const { ctx, staticData } = mockHookCtx({ responses: [{ data: {} }] });
    await expect(hooks.create.call(ctx)).resolves.toBe(false);
    expect(staticData).toEqual({});
  });
});

describe('PingenTrigger.webhookMethods.delete', () => {
  it('deletes the stored webhook and clears id + signing key from static data', async () => {
    const { ctx, staticData, authMock } = mockHookCtx({
      staticData: { webhookId: 'wh-1', signingKey: 'k'.repeat(32) },
      responses: [{}],
    });
    await expect(hooks.delete.call(ctx)).resolves.toBe(true);
    expect(staticData).toEqual({});
    expect(authMock.mock.calls[0][1]).toMatchObject({
      method: 'DELETE',
      url: expect.stringContaining('/webhooks/wh-1'),
    });
  });

  it('is a no-op when there is no stored webhook id', async () => {
    const { ctx, authMock } = mockHookCtx({ staticData: {} });
    await expect(hooks.delete.call(ctx)).resolves.toBe(true);
    expect(authMock).not.toHaveBeenCalled();
  });

  it('treats a 404 as already-deleted', async () => {
    const err = Object.assign(new Error('gone'), { response: { status: 404 } });
    const { ctx, staticData } = mockHookCtx({ staticData: { webhookId: 'wh-1' }, responses: [err] });
    await expect(hooks.delete.call(ctx)).resolves.toBe(true);
    expect(staticData.webhookId).toBeUndefined();
  });

  it('treats a 404 NodeApiError from httpRequestWithAuthentication as already-deleted', async () => {
    const { ctx, staticData } = mockHookCtx({ staticData: { webhookId: 'wh-1' }, responses: [n8nApiError(404)] });
    await expect(hooks.delete.call(ctx)).resolves.toBe(true);
    expect(staticData.webhookId).toBeUndefined();
  });

  it('rethrows non-404 NodeApiError unchanged and keeps the webhook id and key', async () => {
    const err = n8nApiError(500);
    const { ctx, staticData } = mockHookCtx({
      staticData: { webhookId: 'wh-1', signingKey: 'k'.repeat(32) },
      responses: [err, err, err],
    });
    await expect(hooks.delete.call(ctx)).rejects.toBe(err);
    expect(staticData).toEqual({ webhookId: 'wh-1', signingKey: 'k'.repeat(32) });
  });

  it('wraps non-404 errors in NodeApiError', async () => {
    const err = Object.assign(new Error('boom'), { response: { status: 500 } });
    const { ctx, staticData } = mockHookCtx({ staticData: { webhookId: 'wh-1' }, responses: [err] });
    await expect(hooks.delete.call(ctx)).rejects.toBeInstanceOf(NodeApiError);
    expect(staticData.webhookId).toBe('wh-1');
  });

  it('passes through errors that already are n8n node errors', async () => {
    const node = { name: 'Pingen Trigger', type: 'pingenTrigger', typeVersion: 1 } as INode;
    const nodeErr = new NodeOperationError(node, 'already wrapped');
    const { ctx } = mockHookCtx({ staticData: { webhookId: 'wh-1' }, responses: [nodeErr] });
    await expect(hooks.delete.call(ctx)).rejects.toBe(nodeErr);
  });
});

describe('PingenTrigger.loadOptions.getOrganisations', () => {
  it('lists organisations via the shared loader', async () => {
    const ctx = createMockCtx({
      requests: [
        {
          data: [
            {
              id: 'org-a',
              type: 'organisations',
              attributes: { name: 'Acme', status: 'active', plan: 'pro' },
            },
          ],
        },
      ],
    });
    const result = await new PingenTrigger().methods.loadOptions.getOrganisations.call(
      ctx as unknown as ILoadOptionsFunctions,
    );
    expect(result).toEqual([{ name: 'Acme', value: 'org-a' }]);
  });
});
