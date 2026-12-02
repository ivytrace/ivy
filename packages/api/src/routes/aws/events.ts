import type { Context } from 'hono';
import { EVENT_SECRET_HEADER } from '../../lib/aws/config.js';
import { allowEvent } from '../../lib/aws/event-limit.js';
import { triggerFunctionSync, triggerSync } from '../../lib/aws/scheduler.js';
import { awsStore } from '../../lib/aws/store.js';
import { accountRegions } from '../../lib/aws/sync.js';
import type { AwsAccount } from '../../lib/aws/types.js';

/**
 * The parts of an event Ivy reads: a Lambda function state event (`resources`), or an
 * "AWS API Call via CloudTrail" event (`detail`) from a stack created before the template used state events.
 */
interface FunctionEvent {
  'detail-type'?: string;
  account?: string;
  region?: string;
  resources?: string[];
  detail?: {
    errorCode?: string;
    userIdentity?: { sessionContext?: { sessionIssuer?: { arn?: string } } };
    requestParameters?: { functionName?: string } | null;
    responseElements?: { functionName?: string } | null;
  };
}

/** A name, an ARN (with or without a version) or a partial ARN (`<account>:function:<name>`). */
const functionNameOf = (id: string) => /(?:^|:)function:([^:]+)/.exec(id)?.[1] ?? id;

const isVersionArn = (id: string) => /:function:[^:]+:[^:]+$/.test(id);

function ignoreReason(account: AwsAccount, event: FunctionEvent): string | null {
  if (account.status === 'pending') return 'account not connected yet';
  if (event.detail?.errorCode) return 'failed call';
  if (event.detail?.userIdentity?.sessionContext?.sessionIssuer?.arn === account.role_arn) return "Ivy's own call";
  if (event.region && !accountRegions(account).includes(event.region)) return 'region not synced';
  // Deleting one published version leaves the function in place.
  if (event['detail-type'] === 'Event Function Version Deleted' && isVersionArn(event.resources?.[0] ?? '')) return 'version deleted';
  return null;
}

/**
 * EventBridge API destination target (optional, see the template). Authenticated by the
 * per-connection secret, not by user auth. Syncs the function the event names, else the event's region;
 * a deleted function is found missing by that sync and removed from the list.
 */
export async function postAwsEvent(c: Context) {
  const account = await awsStore().findAccountByEventSecret(c.req.header(EVENT_SECRET_HEADER) ?? '');
  if (!account) return c.json({ error: 'Unauthorized' }, 401);
  const event = (await c.req.json().catch(() => ({}))) as FunctionEvent;
  if (event.account && event.account !== account.account_id) return c.json({ error: 'Account mismatch' }, 403);

  const ignored = ignoreReason(account, event);
  if (ignored) return c.json({ accepted: false, ignored }, 202);

  const id = event.resources?.[0] ?? event.detail?.responseElements?.functionName ?? event.detail?.requestParameters?.functionName;
  const fn = event.region && id ? functionNameOf(id) : null;
  if (!allowEvent(`${account.tenant_id}/${account.id}/${event.region ?? '*'}/${fn ?? '*'}`)) {
    console.warn(`aws events ${account.tenant_id}/${account.id}: too many events for ${event.region ?? '*'}/${fn ?? '*'}, leaving it to the next sync`);
    return c.json({ accepted: false, ignored: 'too many events' }, 202);
  }

  if (event.region && fn) void triggerFunctionSync(account, event.region, fn);
  else void triggerSync(account, event.region ? [event.region] : undefined);
  return c.json({ accepted: true }, 202);
}
