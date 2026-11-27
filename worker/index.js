import redirectTargets from '../redirects.json' with { type: 'json' };
import { mailingList } from './mailing-list.js';
import { enqueueMailingListSync } from './sync-queue.js';
import { syncMailingListToSheets } from './sheets-sync.js';

const SITE_ORIGIN = 'https://seattleinfinity.org';

// Keep the edge redirect table in the same source-of-truth manifest used by
// the application and generated static-assets output.
export const PERMANENT_REDIRECTS = new Map(Object.entries(redirectTargets));

export default {
  async fetch(request, env, ctx) {
    const requestUrl = new URL(request.url);
    if (requestUrl.pathname.startsWith('/api/')) return mailingList(request, env, ctx);
    const redirectPath = PERMANENT_REDIRECTS.get(requestUrl.pathname);
    if (redirectPath && (request.method === 'GET' || request.method === 'HEAD')) {
      const destination = new URL(redirectPath, SITE_ORIGIN);
      destination.search = requestUrl.search;
      return Response.redirect(destination, 301);
    }

    return env.ASSETS.fetch(request);
  },

  async queue(batch, env) {
    try {
      await syncMailingListToSheets(env);
      batch.ackAll();
    } catch {
      console.error('Mailing-list Sheets sync failed; retrying from queue');
      for (const message of batch.messages) {
        message.retry({ delaySeconds: Math.min(30 * 2 ** Math.max(0, (message.attempts || 1) - 1), 900) });
      }
    }
  },

  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(enqueueMailingListSync(env));
  },
};
