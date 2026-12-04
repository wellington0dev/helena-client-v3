const path = require('node:path');
const { fileURLToPath } = require('node:url');

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const API_ROUTES = [
  { pattern: /^\/v1\/capabilities$/, methods: ['GET'] },
  { pattern: /^\/v1\/config$/, methods: ['GET'] },
  { pattern: /^\/v1\/machine$/, methods: ['GET'] },
  { pattern: /^\/v1\/doctor$/, methods: ['GET'] },
  { pattern: /^\/v1\/backend\/[A-Za-z0-9_./:@-]+$/, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
  { pattern: /^\/v1\/session\/status$/, methods: ['GET'] },
  { pattern: /^\/v1\/session\/(?:login|register|logout)$/, methods: ['POST'] },
  { pattern: /^\/v1\/channels$/, methods: ['GET'] },
  { pattern: /^\/v1\/channels\/(?:whatsapp|telegram)\/(?:start|stop|logout)$/, methods: ['POST'] },
  { pattern: /^\/v1\/channels\/telegram\/token$/, methods: ['PUT', 'DELETE'] },
  { pattern: /^\/v1\/notifications$/, methods: ['GET'] },
  { pattern: /^\/v1\/notifications\/unread-count$/, methods: ['GET'] },
  { pattern: /^\/v1\/notifications\/preferences$/, methods: ['GET', 'PATCH'] },
  { pattern: /^\/v1\/notifications\/[A-Za-z0-9_.:-]{1,128}\/(?:read|dismiss)$/, methods: ['POST'] },
  { pattern: /^\/v1\/notifications\/[A-Za-z0-9_.:-]{1,128}\/open$/, methods: ['POST'] },
  { pattern: /^\/v1\/notifications\/pending-route$/, methods: ['GET'] },
  { pattern: /^\/v1\/automation\/(?:capabilities|skills|policy|previews)$/, methods: ['GET'] },
  { pattern: /^\/v1\/automation\/history$/, methods: ['GET'] },
  { pattern: /^\/v1\/automation\/(?:run|approve|reject)$/, methods: ['POST'] },
  { pattern: /^\/v1\/automation\/grants\/[A-Za-z0-9_.:@-]{1,128}\/revoke$/, methods: ['POST'] },
  { pattern: /^\/v1\/desktop\/status$/, methods: ['GET'] },
  { pattern: /^\/v1\/executions$/, methods: ['GET'] },
  { pattern: /^\/v1\/executions\/[A-Za-z0-9_.:-]{1,200}\/cancel$/, methods: ['POST'] },
];

function isAllowedRendererUrl(raw, { isDev, devUrl, uiRoot }) {
  if (isDev) {
    try {
      return new URL(raw).origin === new URL(devUrl).origin;
    } catch {
      return false;
    }
  }
  if (typeof raw !== 'string' || !raw.startsWith('file://')) return false;
  try {
    const filePath = fileURLToPath(raw);
    const root = path.resolve(uiRoot);
    return (
      filePath === path.join(root, 'index.html') ||
      filePath.startsWith(root + path.sep)
    );
  } catch {
    return false;
  }
}

function normalizeApiPath(requestPath) {
  if (
    typeof requestPath !== 'string' ||
    !requestPath.startsWith('/v1/') ||
    requestPath.includes('..') ||
    requestPath.includes('\\') ||
    requestPath.includes('#')
  ) {
    return null;
  }
  const queryIndex = requestPath.indexOf('?');
  const pathname = queryIndex === -1 ? requestPath : requestPath.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : requestPath.slice(queryIndex);
  if (query && !/^\?(?:[A-Za-z0-9_.~%+-]+=[A-Za-z0-9_.~%+-]*(?:&[A-Za-z0-9_.~%+-]+=[A-Za-z0-9_.~%+-]*)*)?$/.test(query)) {
    return null;
  }
  if (query && /%(?![0-9A-Fa-f]{2})/.test(query)) return null;
  return { pathname, query };
}

function isAllowedApiPath(requestPath) {
  const normalized = normalizeApiPath(requestPath);
  return Boolean(normalized && API_ROUTES.some(({ pattern }) => pattern.test(normalized.pathname)));
}

function isAllowedApiMethod(method) {
  return ALLOWED_METHODS.has(method);
}

function isAllowedApiRequest(requestPath, method) {
  const normalized = normalizeApiPath(requestPath);
  if (!normalized || !isAllowedApiMethod(method)) {
    return false;
  }
  return API_ROUTES.some(({ pattern, methods }) =>
    pattern.test(normalized.pathname) && methods.includes(method),
  );
}

function isValidApiOptions(options, method) {
  if (options === undefined) return true;
  if (!options || typeof options !== 'object' || Array.isArray(options)) return false;
  if (Object.keys(options).some((key) => key !== 'method' && key !== 'body')) return false;
  if (options.method !== undefined && typeof options.method !== 'string') return false;
  if (options.method !== undefined && !ALLOWED_METHODS.has(options.method)) return false;
  if ((method === 'GET' || method === 'DELETE') && options.body !== undefined) return false;
  if (options.body === undefined) return true;
  try {
    const body = JSON.stringify(options.body);
    return typeof body === 'string' && Buffer.byteLength(body, 'utf8') <= 2_000_000;
  } catch {
    return false;
  }
}

function isAllowedExternalUrl(target) {
  if (typeof target !== 'string' || target.length > 4096) return false;
  try {
    const url = new URL(target);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

module.exports = {
  isAllowedRendererUrl,
  isAllowedApiPath,
  isAllowedApiMethod,
  isAllowedApiRequest,
  isValidApiOptions,
  isAllowedExternalUrl,
};
