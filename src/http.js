const { HttpError } = require('./errors');
const { readAccessCode } = require('./cmi');

/**
 * @param {number} statusCode
 * @param {Record<string, unknown>} payload
 */
function json(statusCode, payload) {
  const allowOrigin = process.env.CORS_ORIGIN || '*';
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': allowOrigin,
      'Access-Control-Allow-Headers': 'Content-Type, X-Enrollment-Code',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Private-Network': 'true',
    },
    body: payload,
  };
}

/**
 * Code Engine copies a JSON body onto the args object and leaves other
 * content types in __ce_body. text/plain is what the player sends: a JSON
 * POST with that content type is a "simple" CORS request, so LMSCommit can
 * stay synchronous and still be cross-origin.
 * @param {Record<string, unknown>} params
 * @returns {Record<string, unknown>}
 */
function readBody(params) {
  const raw = params.__ce_body;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      throw new HttpError(400, 'invalid_json', 'The request body is not JSON.');
    }
    throw new HttpError(400, 'invalid_json', 'The request body must be a JSON object.');
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return /** @type {Record<string, unknown>} */ (raw);

  /** @type {Record<string, unknown>} */
  const body = {};
  for (const [key, value] of Object.entries(params)) {
    if (!key.startsWith('__ce_')) body[key] = value;
  }
  return body;
}

/**
 * @param {Record<string, unknown>} params
 * @param {string} name
 * @returns {string}
 */
function header(params, name) {
  const headers = params.__ce_headers;
  if (!headers || typeof headers !== 'object') return '';
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '');
  }
  return '';
}

/**
 * @param {Record<string, unknown>} params
 * @param {Record<string, unknown>} body
 * @returns {string}
 */
function accessCodeFrom(params, body) {
  const fromHeader = readAccessCode(header(params, 'x-enrollment-code'));
  if (fromHeader) return fromHeader;
  const fromBody = readAccessCode(body.accessCode);
  if (fromBody) return fromBody;
  throw new HttpError(401, 'invalid_access_code', 'The enrollment access code is missing or is not a UUID.');
}

/**
 * @param {Record<string, unknown>} params
 * @returns {{ method: string, path: string }}
 */
function routeOf(params) {
  const method = String(params.__ce_method || 'POST').toUpperCase();
  let path = String(params.__ce_path || '/');
  const query = path.indexOf('?');
  if (query >= 0) path = path.slice(0, query);
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return { method, path };
}

module.exports = { json, readBody, header, accessCodeFrom, routeOf };
