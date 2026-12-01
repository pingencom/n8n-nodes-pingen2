import { randomBytes } from 'node:crypto';
import type {
  IHookFunctions,
  ILoadOptionsFunctions,
  INodePropertyOptions,
  INodeType,
  INodeTypeDescription,
  IWebhookFunctions,
  IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes } from 'n8n-workflow';
import { getApiUrl, normalizeEnvironment } from '../../utils/constants';
import { credentialNameForEnvironment, getPingenHeaders } from '../../services/auth.service';
import { loadOrganisationOptions } from '../../services/organisations.service';
import { flattenPingenWebhookPayload, isPingenJsonApiContentType, verifyPingenSignature } from '../../utils/webhook';
import { getHttpStatus, toNodeError } from '../../errors';

// n8n's webhook handler decorates the incoming Node request with a `rawBody` Buffer
// (the bytes as received, before body-parser touches them). Declared here because
// n8n-workflow doesn't publicly export the augmented type.
type N8nWebhookRequest = { rawBody?: Buffer };

// eventType values double as Pingen's webhook `event_category` values — keep them in sync.
const EVENT_TYPES = [
  {
    name: 'Issues',
    value: 'issues',
    description: 'Pre-send validation problems — content inspection failures. Letter is not dispatched.',
  },
  { name: 'Sent', value: 'sent', description: 'Letter dispatched to postal carrier' },
  { name: 'Delivered', value: 'delivered', description: 'Letter successfully delivered to recipient' },
  {
    name: 'Undeliverable',
    value: 'undeliverable',
    description: 'Carrier could not deliver and returned the letter (wrong address discovered at delivery time)',
  },
];

interface TriggerContext {
  apiUrl: string;
  credentialsType: string;
  orgId: string;
}

// Pingen caps a webhook's signing_key at 32 characters; 16 random bytes hex-encode to exactly 32.
function generateSigningKey(): string {
  return randomBytes(16).toString('hex');
}

// Delete a webhook in Pingen. A 404 means it is already gone (e.g. deleted in the Pingen UI) —
// that is the desired end state, so it counts as success. Anything else is a real failure.
async function deleteWebhook(ctx: IHookFunctions, tc: TriggerContext, webhookId: string): Promise<void> {
  try {
    await ctx.helpers.httpRequestWithAuthentication.call(ctx, tc.credentialsType, {
      method: 'DELETE',
      url: `${tc.apiUrl}/organisations/${tc.orgId}/webhooks/${encodeURIComponent(webhookId)}`,
      headers: getPingenHeaders(),
    });
  } catch (error) {
    if (getHttpStatus(error) !== 404) {
      throw toNodeError(ctx.getNode(), error);
    }
  }
}

// Resolve the environment-dependent request context shared by all three webhook lifecycle
// hooks. `orgId` is URL-encoded because it is interpolated straight into the request path.
function getTriggerContext(ctx: IHookFunctions): TriggerContext {
  const env = normalizeEnvironment(ctx.getNodeParameter('environment') as string);
  return {
    apiUrl: getApiUrl(env),
    credentialsType: credentialNameForEnvironment(env),
    orgId: encodeURIComponent(ctx.getNodeParameter('organisationId') as string),
  };
}

export class PingenTrigger implements INodeType {
  description: INodeTypeDescription = {
    displayName: 'Pingen Trigger',
    name: 'pingenTrigger',
    icon: { light: 'file:../Pingen/pingen.svg', dark: 'file:../Pingen/pingen.svg' },
    group: ['trigger'],
    version: 1,
    subtitle: '={{$parameter["eventType"] + " (" + $parameter["environment"] + ")"}}',
    description: 'Starts the workflow when Pingen pushes a webhook (pick one event type per node)',
    defaults: { name: 'Pingen Trigger' },
    inputs: [],
    outputs: [NodeConnectionTypes.Main],
    credentials: [
      {
        name: 'pingenOAuth2Api',
        required: true,
        displayOptions: { show: { environment: ['production'] } },
      },
      {
        name: 'pingenStagingOAuth2Api',
        required: true,
        displayOptions: { show: { environment: ['staging'] } },
      },
    ],
    codex: {
      alias: ['pingen', 'pingen-webhook', 'postal-webhook'],
      categories: ['Communication'],
      subcategories: { Communication: ['Postal Mail'] },
    },
    properties: [
      {
        displayName:
          'When this workflow is activated, n8n registers this URL as a webhook in your Pingen organisation for the selected Event Type (and removes it on deactivation). A random signing secret is generated and stored automatically; every incoming request is verified against it. Add a second Pingen Trigger node if you need to react to more than one event type.',
        name: 'notice',
        type: 'notice',
        default: '',
      },
      {
        displayName: 'Environment',
        name: 'environment',
        type: 'options',
        noDataExpression: true,
        default: 'production',
        options: [
          { name: 'Production', value: 'production' },
          { name: 'Staging', value: 'staging', description: 'Free test environment — no real letters sent' },
        ],
        description: 'Which Pingen environment to use. Each maps to a separate credential.',
      },
      {
        displayName: 'Organisation Name or ID',
        name: 'organisationId',
        type: 'options',
        typeOptions: {
          loadOptionsMethod: 'getOrganisations',
        },
        default: '',
        required: true,
        description:
          'Pingen organisation the webhook is registered in. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
      },
      {
        displayName: 'Event Type',
        name: 'eventType',
        type: 'options',
        default: 'delivered',
        noDataExpression: true,
        options: EVENT_TYPES,
        description: 'Which Pingen event category this node subscribes to',
      },
      // Legacy (≤0.3.x): the user-supplied signing secret. Hidden and no longer set by new nodes, but
      // kept in the description because n8n drops parameters it doesn't know when loading a workflow.
      // `webhook()` falls back to it only until `checkExists` re-registers the webhook with a generated
      // key (on the next n8n start or workflow activation); after that the old secret is worthless,
      // since the webhook it belonged to has been deleted in Pingen.
      {
        displayName: 'Webhook Secret (Legacy)',
        name: 'webhookSecret',
        type: 'hidden',
        default: '',
      },
    ],
    // Dynamic path: URL ends in e.g. `.../webhook/<id>/delivered` so each event-type node
    // gets a distinct, self-documenting URL without needing four separate node classes.
    webhooks: [
      {
        name: 'default',
        httpMethod: 'POST',
        responseMode: 'onReceived',
        path: '={{$parameter["eventType"]}}',
      },
    ],
  };

  methods = {
    loadOptions: {
      async getOrganisations(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
        return loadOrganisationOptions(this);
      },
    },
  };

  // Pingen exposes programmatic webhook management, so these hooks register and tear down the
  // subscription automatically as the workflow is activated/deactivated. The created webhook's
  // id and the signing key generated for it are kept in the node's static data: `delete` targets
  // the id precisely and `webhook()` verifies every request against the key. Keeping the secret
  // out of the node parameters means it never ends up in exported workflow JSON.
  webhookMethods = {
    default: {
      async checkExists(this: IHookFunctions): Promise<boolean> {
        const webhookUrl = this.getNodeWebhookUrl('default');
        const eventType = this.getNodeParameter('eventType') as string;
        const staticData = this.getWorkflowStaticData('node');
        const tc = getTriggerContext(this);
        const res = await this.helpers.httpRequestWithAuthentication.call(this, tc.credentialsType, {
          method: 'GET',
          url: `${tc.apiUrl}/organisations/${tc.orgId}/webhooks`,
          headers: getPingenHeaders(),
        });
        const list =
          (res as { data?: Array<{ id: string; attributes?: { url?: string; event_category?: string } }> }).data ?? [];
        const matches = list.filter(
          (w) => w.attributes?.url === webhookUrl && w.attributes?.event_category === eventType,
        );
        const hasSigningKey = typeof staticData.signingKey === 'string' && staticData.signingKey.length > 0;
        if (hasSigningKey && matches.some((w) => w.id === staticData.webhookId)) {
          return true;
        }
        // Webhooks for this URL whose signing key we don't hold (registered by an older version of
        // this node with a user-supplied secret, or leftover duplicates) can't be verified. Remove
        // them so `create` registers a single webhook with a freshly generated key.
        for (const w of matches) {
          await deleteWebhook(this, tc, w.id);
        }
        return false;
      },

      async create(this: IHookFunctions): Promise<boolean> {
        const webhookUrl = this.getNodeWebhookUrl('default');
        const eventType = this.getNodeParameter('eventType') as string;
        const signingKey = generateSigningKey();
        const { apiUrl, credentialsType, orgId } = getTriggerContext(this);
        const res = await this.helpers.httpRequestWithAuthentication.call(this, credentialsType, {
          method: 'POST',
          url: `${apiUrl}/organisations/${orgId}/webhooks`,
          headers: getPingenHeaders(),
          body: JSON.stringify({
            data: {
              type: 'webhooks',
              attributes: { event_category: eventType, url: webhookUrl, signing_key: signingKey },
            },
          }),
        });
        const id = (res as { data?: { id?: string } }).data?.id;
        if (!id) {
          return false;
        }
        const staticData = this.getWorkflowStaticData('node');
        staticData.webhookId = id;
        staticData.signingKey = signingKey;
        return true;
      },

      async delete(this: IHookFunctions): Promise<boolean> {
        const staticData = this.getWorkflowStaticData('node');
        const webhookId = staticData.webhookId as string | undefined;
        if (webhookId) {
          await deleteWebhook(this, getTriggerContext(this), webhookId);
        }
        delete staticData.webhookId;
        delete staticData.signingKey;
        return true;
      },
    },
  };

  async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
    const storedKey = this.getWorkflowStaticData('node').signingKey;
    const secret =
      typeof storedKey === 'string' && storedKey
        ? storedKey
        : // Webhook still registered by ≤0.3.x with the user's secret (n8n not yet restarted/re-activated).
          String(this.getNodeParameter('webhookSecret', '') ?? '');
    const eventType = this.getNodeParameter('eventType', 'delivered') as string;
    const headers = this.getHeaderData() as Record<string, unknown>;
    const receivedSignature = headers.signature ?? headers.Signature;
    const req = this.getRequestObject() as unknown as N8nWebhookRequest;
    const raw = req.rawBody?.toString('utf8') ?? '';

    if (!verifyPingenSignature(raw, receivedSignature, secret)) {
      return { webhookResponse: { status: 401, body: { error: 'Invalid or missing signature' } } };
    }

    const contentType = headers['content-type'] ?? headers['Content-Type'];
    if (!isPingenJsonApiContentType(contentType)) {
      return {
        webhookResponse: { status: 415, body: { error: 'Expected Content-Type application/vnd.api+json' } },
      };
    }

    if (!raw) {
      return { webhookResponse: { status: 400, body: { error: 'Empty request body' } } };
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return { webhookResponse: { status: 400, body: { error: 'Invalid JSON payload' } } };
    }

    const flat = flattenPingenWebhookPayload(body);
    if (!flat) {
      return { webhookResponse: { status: 422, body: { error: 'Missing JSON:API data envelope' } } };
    }

    return { workflowData: [[{ json: { eventType, ...flat } }]] };
  }
}
