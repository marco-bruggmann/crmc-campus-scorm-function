const { withTransaction } = require('./db');
const { accessCodeFrom, json, readBody, routeOf } = require('./http');
const { applyCommit, openSession } = require('./runtime');

/**
 * @param {string} path
 * @returns {string | null}
 */
function actionName(path) {
  if (path === '/' || path === '') return 'health';
  const name = path.split('/').filter(Boolean).pop() || '';
  if (name === 'initialize' || name === 'commit' || name === 'finish' || name === 'health') return name;
  return null;
}

/**
 * @param {Record<string, unknown>} params Code Engine request (method, path, headers, body).
 */
async function dispatch(params) {
  const { method, path } = routeOf(params);
  if (method === 'OPTIONS') return json(204, {});

  const action = actionName(path);
  if (!action) return json(404, { error: 'not_found', message: 'Unknown runtime route.' });
  if (action === 'health') {
    if (method !== 'GET' && method !== 'POST') {
      return json(405, { error: 'method_not_allowed', message: 'Use GET or POST.' });
    }
    return json(200, { status: 'ok' });
  }
  if (method !== 'POST') return json(405, { error: 'method_not_allowed', message: 'Use POST.' });

  const body = readBody(params);
  const accessCode = accessCodeFrom(params, body);
  const payload = await withTransaction((client) => (
    action === 'initialize'
      ? openSession(client, accessCode, body.courseActivityId)
      : applyCommit(client, accessCode, body)
  ));
  return json(200, payload);
}

module.exports = { dispatch };
