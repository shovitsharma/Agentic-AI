import test from 'node:test';
import assert from 'node:assert/strict';
import whatsappRouter from '../routes/whatsapp.js';

// Route-registration contract: every WhatsApp endpoint group must stay mounted.
// Catches accidental route deletions/renames (e.g. campaign pause/resume/retry,
// Flow publish/preview/sync) without needing Mongo/Redis.

const collectRoutes = (router) => {
  const routes = [];
  const walk = (stack, prefix = '') => {
    for (const layer of stack || []) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods || {})) {
          if (layer.route.methods[method]) routes.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
        }
      } else if (layer.handle?.stack) {
        const match = /^\^?\\\/?(.*?)\\\?\?\$$/.exec(layer.regexp?.toString() || '');
        walk(layer.handle.stack, `${prefix}/${match ? match[1].replace(/\\\//g, '/') : ''}`.replace(/\/+/g, '/').replace(/\/$/, ''));
      }
    }
  };
  walk(router.stack);
  return routes;
};

const routes = collectRoutes(whatsappRouter);
const has = (method, path) => routes.includes(`${method} ${path}`);

// method -> paths that must exist (relative to /whatsapp mount)
const expected = {
  onboarding: [['GET', '/onboarding/status'], ['POST', '/onboarding/manual'], ['POST', '/onboarding/callback'], ['DELETE', '/onboarding']],
  chats: [['GET', '/chats'], ['GET', '/chats/:id'], ['GET', '/chats/:id/messages'], ['POST', '/chats/:id/messages'], ['POST', '/chats/:id/assign'], ['POST', '/chats/:id/read']],
  contacts: [['GET', '/contacts'], ['POST', '/contacts'], ['GET', '/contacts/stats'], ['GET', '/contacts/export']],
  campaigns: [['GET', '/campaigns'], ['POST', '/campaigns'], ['GET', '/campaigns/:id'], ['PUT', '/campaigns/:id'], ['DELETE', '/campaigns/:id'], ['GET', '/campaigns/:id/metrics'], ['POST', '/campaigns/:id/publish'], ['POST', '/campaigns/:id/duplicate'], ['POST', '/campaigns/start'], ['POST', '/campaigns/:id/pause'], ['POST', '/campaigns/:id/resume'], ['POST', '/campaigns/:id/retry']],
  flows: [['GET', '/flows'], ['POST', '/flows'], ['GET', '/flows/:id'], ['PUT', '/flows/:id'], ['DELETE', '/flows/:id'], ['POST', '/flows/:id/publish'], ['GET', '/flows/:id/preview'], ['GET', '/flows/history'], ['GET', '/flows/templates'], ['POST', '/flows/sync'], ['GET', '/flows/endpoint-url'], ['POST', '/flows/:id/resync-keys']],
  templates: [['GET', '/templates'], ['POST', '/templates'], ['POST', '/templates/sync']],
  commerce: [['GET', '/commerce/catalog'], ['GET', '/commerce/products'], ['GET', '/commerce/product-sets'], ['POST', '/commerce/send-product'], ['POST', '/commerce/send-product-list']],
  media: [['POST', '/media'], ['GET', '/media/:mediaId']],
  analytics: [['GET', '/analytics/campaigns/:campaignId'], ['GET', '/analytics/campaigns/:campaignId/logs'], ['GET', '/analytics/flows/:id/responses']],
};

for (const [group, entries] of Object.entries(expected)) {
  test(`mounts every ${group} route`, () => {
    const missing = entries.filter(([method, path]) => !has(method, path)).map(([method, path]) => `${method} ${path}`);
    assert.deepEqual(missing, [], `${group} routes missing: ${missing.join(', ')}`);
  });
}

test('campaign pause/resume/retry stay mounted (no 404 regressions)', () => {
  assert.ok(has('POST', '/campaigns/:id/pause'));
  assert.ok(has('POST', '/campaigns/:id/resume'));
  assert.ok(has('POST', '/campaigns/:id/retry'));
});

test('flow publish gate stays mounted (dry_run is a body flag on the same route)', () => {
  assert.ok(has('POST', '/flows/:id/publish'));
  assert.ok(has('GET', '/flows/templates'));
});
