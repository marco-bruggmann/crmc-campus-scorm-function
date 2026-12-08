const { dispatch } = require('./src/dispatch');
const { HttpError } = require('./src/errors');
const { json } = require('./src/http');

/**
 * Code Engine calls main. A managed function has a single entry point;
 * initialize, commit and finish are distinguished by __ce_path.
 * @param {Record<string, unknown>} params
 */
async function main(params) {
  try {
    return await dispatch(params || {});
  } catch (error) {
    const rejected = asClientError(error);
    if (rejected) return json(rejected.status, { error: rejected.code, message: rejected.message });
    console.error('scorm runtime failed', error && error.code ? error.code : '', error && error.message ? error.message : error);
    return json(500, { error: 'internal', message: 'The runtime could not save the course data.' });
  }
}

/**
 * @param {unknown} error
 * @returns {HttpError | null}
 */
function asClientError(error) {
  if (error instanceof HttpError) return error;
  if (error && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('invalid_')) {
    return new HttpError(400, error.code, error.message || 'The SCORM data was rejected.');
  }
  return null;
}

module.exports.main = main;
