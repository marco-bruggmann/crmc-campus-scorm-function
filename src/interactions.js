const { HttpError } = require('./errors');
const { formatScormTime, occurredAt, parseScormTime, readDecimal, readInteractionType } = require('./cmi');

const MAX_INTERACTIONS = 2000;

/**
 * @param {unknown} body
 * @returns {Array<Record<string, unknown>>}
 */
function readInteractionList(body) {
  if (body == null) return [];
  if (!Array.isArray(body)) {
    throw new HttpError(400, 'invalid_interactions', 'interactions must be an array.');
  }
  if (body.length > MAX_INTERACTIONS) {
    throw new HttpError(400, 'invalid_interactions', 'Too many interactions in one commit.');
  }
  return body.filter((item) => item && typeof item === 'object');
}

/**
 * @param {Record<string, unknown>} item
 * @returns {Record<string, unknown> | null}
 */
function normalizeInteraction(item) {
  const index = Number(item.index);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_INTERACTIONS) {
    throw new HttpError(400, 'invalid_interactions', 'An interaction index is out of range.');
  }
  const id = item.id == null ? '' : String(item.id).trim();
  if (!id) return null;

  const latencySeconds = item.latency == null || item.latency === ''
    ? null
    : parseScormTime(item.latency);
  if (item.latency != null && item.latency !== '' && latencySeconds == null) {
    throw new HttpError(400, 'invalid_interactions', 'An interaction latency is not a SCORM time.');
  }

  const correct = Array.isArray(item.correctResponses)
    ? item.correctResponses.map((value) => String(value))
    : null;
  const objectives = Array.isArray(item.objectiveIds)
    ? item.objectiveIds.map((value) => String(value))
    : null;
  const when = occurredAt(item.time);

  return {
    index,
    id: id.slice(0, 4000),
    type: readInteractionType(item.type),
    description: item.description == null ? null : String(item.description).slice(0, 4000),
    learnerResponse: item.learnerResponse == null ? null : String(item.learnerResponse),
    correctResponses: correct,
    result: item.result == null || item.result === '' ? null : String(item.result).slice(0, 32),
    weighting: readDecimal(item.weighting),
    latencySeconds,
    objectiveIds: objectives,
    occurredAt: when,
  };
}

/**
 * Upsert by (attempt, index). Rows the commit does not mention are kept:
 * Rise grows the list as the learner answers.
 * @param {import('pg').PoolClient} client
 * @param {number | string} attemptId
 * @param {unknown} interactions
 */
async function saveInteractions(client, attemptId, interactions) {
  for (const item of readInteractionList(interactions)) {
    const row = normalizeInteraction(/** @type {Record<string, unknown>} */ (item));
    if (!row) continue;
    await client.query(
      `INSERT INTO campus.scorm_interaction (
         scorm_attempt_id, interaction_index, interaction_id, interaction_type,
         description, learner_response, correct_responses, result, weighting,
         latency, objective_ids, occurred_at
       ) VALUES (
         $1, $2, $3, $4,
         $5, $6, $7::jsonb, $8, $9,
         CASE WHEN $10::double precision IS NULL THEN NULL
              ELSE $10::double precision * interval '1 second' END,
         $11::jsonb, $12
       )
       ON CONFLICT (scorm_attempt_id, interaction_index) DO UPDATE SET
         interaction_id = EXCLUDED.interaction_id,
         interaction_type = EXCLUDED.interaction_type,
         description = EXCLUDED.description,
         learner_response = EXCLUDED.learner_response,
         correct_responses = EXCLUDED.correct_responses,
         result = EXCLUDED.result,
         weighting = EXCLUDED.weighting,
         latency = EXCLUDED.latency,
         objective_ids = EXCLUDED.objective_ids,
         occurred_at = EXCLUDED.occurred_at`,
      [
        attemptId,
        row.index,
        row.id,
        row.type,
        row.description,
        row.learnerResponse,
        row.correctResponses ? JSON.stringify(row.correctResponses) : null,
        row.result,
        row.weighting,
        row.latencySeconds,
        row.objectiveIds ? JSON.stringify(row.objectiveIds) : null,
        row.occurredAt,
      ],
    );
  }
}

/**
 * @param {import('pg').PoolClient} client
 * @param {number | string} attemptId
 */
async function loadInteractions(client, attemptId) {
  const result = await client.query(
    `SELECT interaction_index, interaction_id, interaction_type, description,
            learner_response, correct_responses, result, weighting, objective_ids,
            EXTRACT(EPOCH FROM latency) AS latency_seconds,
            to_char(occurred_at AT TIME ZONE 'UTC', 'HH24:MI:SS') AS time_of_day
     FROM campus.scorm_interaction
     WHERE scorm_attempt_id = $1
     ORDER BY interaction_index`,
    [attemptId],
  );
  return result.rows.map((row) => ({
    index: row.interaction_index,
    id: row.interaction_id,
    type: row.interaction_type,
    description: row.description,
    learnerResponse: row.learner_response,
    correctResponses: row.correct_responses,
    result: row.result,
    weighting: row.weighting == null ? null : Number(row.weighting),
    latency: row.latency_seconds == null ? '' : formatScormTime(Number(row.latency_seconds)),
    objectiveIds: row.objective_ids,
    time: row.time_of_day || '',
  }));
}

module.exports = { saveInteractions, loadInteractions, normalizeInteraction };
