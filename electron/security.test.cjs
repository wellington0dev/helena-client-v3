const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const {
  isAllowedRendererUrl,
  isAllowedApiPath,
  isAllowedApiMethod,
  isAllowedApiRequest,
  isValidApiOptions,
  isAllowedExternalUrl,
} = require('./security.cjs');

test('development renderer requires exact configured origin', () => {
  const options = { isDev: true, devUrl: 'http://127.0.0.1:4200' };
  assert.equal(isAllowedRendererUrl('http://127.0.0.1:4200/auth', options), true);
  assert.equal(isAllowedRendererUrl('http://localhost:4200/auth', options), false);
  assert.equal(isAllowedRendererUrl('https://127.0.0.1:4200/auth', options), false);
  assert.equal(isAllowedRendererUrl('file:///tmp/index.html', options), false);
});

test('packaged renderer is confined to the bundled Angular UI directory', () => {
  const uiRoot = path.resolve('/opt/helena/desktop-ui/dist');
  const allowed = `file://${path.join(uiRoot, 'index.html')}`;
  const nested = `file://${path.join(uiRoot, 'assets', 'main.js')}`;
  const outside = `file://${path.resolve(uiRoot, '..', 'secret.txt')}`;
  const options = { isDev: false, uiRoot };
  assert.equal(isAllowedRendererUrl(allowed, options), true);
  assert.equal(isAllowedRendererUrl(nested, options), true);
  assert.equal(isAllowedRendererUrl(outside, options), false);
  assert.equal(isAllowedRendererUrl('https://example.test/', options), false);
});

test('renderer API is allowlisted to routes used by the shared desktop UI', () => {
  assert.equal(isAllowedApiPath('/v1/backend/chat/messages'), true);
  assert.equal(isAllowedApiPath('/v1/notifications'), true);
  assert.equal(isAllowedApiPath('/v1/notifications?limit=30'), true);
  assert.equal(isAllowedApiPath('/v1/automation/history?limit=50'), true);
  assert.equal(isAllowedApiPath('/v1/session/status'), true);
  assert.equal(isAllowedApiPath('/v1/executions/exec-1/cancel'), true);
  for (const readRoute of [
    '/v1/capabilities',
    '/v1/config',
    '/v1/machine',
    '/v1/doctor',
  ]) {
    assert.equal(isAllowedApiPath(readRoute), true, readRoute);
  }
  for (const denied of [
    '/api/users',
    '/v1/../etc/passwd',
    '/v1/foo\\bar',
    'https://evil.test/v1/',
    '/v1/local-token/rotate',
    '/v1/local-documents/00000000-0000-0000-0000-000000000000/download?token=abc',
    '/v1/notifications/../../etc',
    '/v1/notifications#fragment',
    '/v1/backendish/secret',
  ]) {
    assert.equal(isAllowedApiPath(denied), false, denied);
  }
  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.equal(isAllowedApiMethod(method), true);
  }
  for (const method of ['OPTIONS', 'TRACE', 'CONNECT', 'get']) {
    assert.equal(isAllowedApiMethod(method), false);
  }
  assert.equal(isAllowedApiRequest('/v1/doctor', 'GET'), true);
  assert.equal(isAllowedApiRequest('/v1/doctor', 'POST'), false);
  assert.equal(isAllowedApiRequest('/v1/config', 'GET'), true);
  assert.equal(isAllowedApiRequest('/v1/config', 'PATCH'), false);
  assert.equal(isAllowedApiRequest('/v1/channels', 'POST'), false);
  assert.equal(isAllowedApiRequest('/v1/channels/whatsapp/logout', 'POST'), true);
  assert.equal(isAllowedApiRequest('/v1/notifications?limit=30', 'GET'), true);
  assert.equal(isAllowedApiRequest('/v1/notifications?limit=30', 'DELETE'), false);
  assert.equal(isAllowedApiRequest('/v1/notifications', 'DELETE'), false);
  assert.equal(isAllowedApiRequest('/v1/notifications/preferences', 'PATCH'), true);
  assert.equal(isAllowedApiRequest('/v1/notifications/preferences', 'PUT'), false);
  assert.equal(isAllowedApiRequest('/v1/automation/run', 'POST'), true);
  assert.equal(isAllowedApiRequest('/v1/automation/run', 'GET'), false);
  assert.equal(isAllowedApiRequest('/v1/backend/auth/me', 'GET'), true);
  assert.equal(isAllowedApiRequest('/v1/backend', 'GET'), false);
  assert.equal(isAllowedApiPath('/v1/notifications?limit=30&evil=%2f'), true);
  assert.equal(isAllowedApiPath('/v1/notifications?bad=%ZZ'), false);
  assert.equal(isAllowedApiPath('/v1/automation/history#frag'), false);
  assert.equal(isValidApiOptions(undefined, 'GET'), true);
  assert.equal(isValidApiOptions({ method: 'POST', body: { ok: true } }, 'POST'), true);
  assert.equal(isValidApiOptions({ method: 'GET', body: { unexpected: true } }, 'GET'), false);
  assert.equal(isValidApiOptions({ method: 'POST', extra: true }, 'POST'), false);
  assert.equal(isValidApiOptions({ body: 'x'.repeat(2_000_001) }, 'POST'), false);
  assert.equal(isValidApiOptions([], 'GET'), false);
  assert.equal(isValidApiOptions(null, undefined), false);
  assert.equal(isAllowedExternalUrl('https://docs.example.test/path'), true);
  assert.equal(isAllowedExternalUrl('http://docs.example.test/'), false);
  assert.equal(isAllowedExternalUrl('https://user:pass@example.test/'), false);
  assert.equal(isAllowedExternalUrl('file:///etc/passwd'), false);
  assert.equal(isAllowedExternalUrl({ href: 'https://example.test' }), false);
});
