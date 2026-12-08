const { HttpError } = require('./errors');
const {
  deriveLessonStatus,
  entryForSession,
  formatScormTime,
  isPassed,
  numericString,
  parseScormTime,
  readDecimal,
  readExitMode,
  scoreOutOf100,
  scormStudentName,
} = require('./cmi');
const { loadInteractions, saveInteractions } = require('./interactions');
const { riseActivityProgress } = require('./rise-progress');

const CORE_CMI_KEYS = new Set([
  'cmi.core.student_id',
  'cmi.core.student_name',
  'cmi.core.lesson_location',
  'cmi.core.credit',
  'cmi.core.lesson_status',
  'cmi.core.entry',
  'cmi.core.score.raw',
  'cmi.core.score.min',
  'cmi.core.score.max',
  'cmi.core.total_time',
  'cmi.core.lesson_mode',
  'cmi.core.exit',
  'cmi.core.session_time',
  'cmi.suspend_data',
  'cmi.launch_data',
  'cmi.student_data.mastery_score',
  'cmi.student_data.max_time_allowed',
  'cmi.student_data.time_limit_action',
]);

/**
 * @param {import('pg').PoolClient} client
 * @param {string} accessCode
 */
async function lockEnrollment(client, accessCode) {
  const result = await client.query(
    `SELECT e.enrollment_id, e.user_id, e.course_id, e.status, e.expires_at, e.certificate_id,
            u.first_name, u.last_name, u.is_active AS user_active, u.is_deleted AS user_deleted,
            o.is_active AS organization_active, o.is_deleted AS organization_deleted,
            c.status AS course_status, c.is_deleted AS course_deleted,
            c.available_from, c.available_until
     FROM campus.enrollment e
     JOIN campus.user_account u ON u.user_id = e.user_id
     JOIN campus.organization o ON o.organization_id = u.organization_id
     JOIN campus.course c ON c.course_id = e.course_id
     WHERE e.access_code = $1::uuid
     FOR UPDATE OF e`,
    [accessCode],
  );
  const row = result.rows[0];
  if (!row) {
    throw new HttpError(401, 'invalid_access_code', 'The enrollment access code was not accepted.');
  }
  if (!row.user_active || row.user_deleted) {
    throw new HttpError(403, 'user_inactive', 'The learner cannot open this enrollment.');
  }
  if (!row.organization_active || row.organization_deleted) {
    throw new HttpError(403, 'organization_inactive', 'The organization cannot open this enrollment.');
  }
  if (row.course_deleted || row.course_status !== 'PUBLISHED') {
    throw new HttpError(403, 'course_unavailable', 'The course is not available.');
  }
  if (row.available_from && new Date(row.available_from).getTime() > Date.now()) {
    throw new HttpError(403, 'course_unavailable', 'The course is not available yet.');
  }
  if (row.available_until && new Date(row.available_until).getTime() <= Date.now()) {
    throw new HttpError(403, 'course_unavailable', 'The course is no longer available.');
  }
  if (row.status === 'EXPIRED' || row.status === 'CANCELLED') {
    throw new HttpError(403, 'enrollment_closed', 'The enrollment is closed.');
  }
  if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) {
    throw new HttpError(403, 'enrollment_expired', 'The enrollment has expired.');
  }
  if (row.status !== 'ENROLLED' && row.status !== 'IN_PROGRESS' && row.status !== 'COMPLETED') {
    throw new HttpError(403, 'enrollment_closed', 'The enrollment is closed.');
  }
  return row;
}

/**
 * @param {import('pg').PoolClient} client
 * @param {{ course_id: number }} enrollment
 * @param {unknown} requestedActivityId
 */
async function resolveActivity(client, enrollment, requestedActivityId) {
  const requested = requestedActivityId == null || requestedActivityId === ''
    ? null
    : Number(requestedActivityId);
  if (requested != null && (!Number.isInteger(requested) || requested <= 0)) {
    throw new HttpError(400, 'invalid_activity', 'courseActivityId is not a valid activity.');
  }

  const result = await client.query(
    `SELECT ca.course_activity_id, ca.passing_score, ca.display_order, ca.is_required,
            sp.scorm_package_id, sp.scorm_version, sp.launch_path, sp.launch_data,
            sp.mastery_score, sp.time_limit_action,
            EXTRACT(EPOCH FROM sp.max_time_allowed) AS max_time_seconds
     FROM campus.course_activity ca
     JOIN campus.scorm_package sp
       ON sp.course_activity_id = ca.course_activity_id AND sp.is_current
     WHERE ca.course_id = $1
       AND ca.is_active
       AND ca.activity_type = 'SCORM'
       AND ($2::integer IS NULL OR ca.course_activity_id = $2)
     ORDER BY ca.display_order`,
    [enrollment.course_id, requested],
  );

  if (requested != null && result.rows.length === 0) {
    throw new HttpError(404, 'activity_not_found', 'The activity is not part of this enrollment.');
  }
  if (result.rows.length === 0) {
    throw new HttpError(409, 'package_missing', 'The course has no current SCORM package.');
  }
  if (requested == null && result.rows.length > 1) {
    throw new HttpError(400, 'activity_required', 'courseActivityId is required when the course has several activities.');
  }
  const activity = result.rows[0];
  if (activity.scorm_version !== '1.2') {
    throw new HttpError(422, 'unsupported_scorm_version', 'This runtime plays SCORM 1.2 packages.');
  }
  return activity;
}

/**
 * @param {import('pg').PoolClient} client
 * @param {{ enrollment_id: number, course_id: number }} enrollment
 * @param {{ course_activity_id: number, display_order: number }} activity
 */
async function assertUnlocked(client, enrollment, activity) {
  const blocking = await client.query(
    `SELECT ca.course_activity_id
     FROM campus.course_activity ca
     LEFT JOIN campus.enrollment_activity ea
       ON ea.course_activity_id = ca.course_activity_id
      AND ea.enrollment_id = $1
     WHERE ca.course_id = $2
       AND ca.is_active
       AND ca.is_required
       AND ca.display_order < $3
       AND (ea.status IS DISTINCT FROM 'COMPLETED' OR ea.is_passed IS FALSE)`,
    [enrollment.enrollment_id, enrollment.course_id, activity.display_order],
  );
  if (blocking.rows.length > 0) {
    throw new HttpError(403, 'activity_locked', 'A previous activity of the course is still pending.');
  }
}

/**
 * @param {Record<string, unknown> | null | undefined} existing
 * @param {unknown} incoming
 */
function mergeExtra(existing, incoming) {
  /** @type {Record<string, unknown>} */
  const merged = {};
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    for (const [key, value] of Object.entries(existing)) merged[key] = value;
  }
  if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
    for (const [key, value] of Object.entries(incoming)) {
      if (key.startsWith('_') || key.startsWith('cmi.interactions.') || CORE_CMI_KEYS.has(key)) continue;
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * @param {Record<string, unknown>} extra
 */
function publicExtra(extra) {
  /** @type {Record<string, unknown>} */
  const copy = {};
  for (const [key, value] of Object.entries(extra || {})) {
    if (!key.startsWith('_')) copy[key] = value;
  }
  return copy;
}

/**
 * @param {import('pg').QueryResultRow} activity
 * @param {import('pg').QueryResultRow} attempt
 * @param {import('pg').QueryResultRow} enrollment
 * @param {Array<Record<string, unknown>>} interactions
 */
function sessionPayload(activity, attempt, enrollment, interactions) {
  const totalSeconds = Number(attempt.total_seconds ?? 0);
  return {
    courseActivityId: activity.course_activity_id,
    scormVersion: activity.scorm_version,
    launchPath: activity.launch_path,
    studentId: String(enrollment.user_id),
    studentName: scormStudentName(enrollment.last_name, enrollment.first_name),
    lessonStatus: attempt.lesson_status || 'not attempted',
    location: attempt.location || '',
    suspendData: attempt.suspend_data || '',
    entry: attempt.entry ?? '',
    credit: attempt.credit || 'credit',
    lessonMode: attempt.lesson_mode || 'normal',
    scoreRaw: attempt.score_raw == null ? null : Number(attempt.score_raw),
    scoreMin: attempt.score_min == null ? null : Number(attempt.score_min),
    scoreMax: attempt.score_max == null ? null : Number(attempt.score_max),
    totalTime: formatScormTime(totalSeconds),
    launchData: activity.launch_data || '',
    masteryScore: numericString(activity.mastery_score),
    maxTimeAllowed: activity.max_time_seconds == null ? '' : formatScormTime(Number(activity.max_time_seconds)),
    timeLimitAction: activity.time_limit_action || '',
    interactions,
    extra: publicExtra(attempt.cmi_extra || {}),
  };
}

/**
 * Opens the SCORM session behind LMSInitialize. The player calls this before
 * it creates the course iframe, so the synchronous LMSInitialize stays local.
 * @param {import('pg').PoolClient} client
 * @param {string} accessCode
 * @param {unknown} courseActivityId
 */
async function openSession(client, accessCode, courseActivityId) {
  const enrollment = await lockEnrollment(client, accessCode);
  const activity = await resolveActivity(client, enrollment, courseActivityId);
  await assertUnlocked(client, enrollment, activity);

  await client.query(
    `INSERT INTO campus.enrollment_activity (enrollment_id, course_activity_id, status, started_at, last_accessed_at)
     VALUES ($1, $2, 'IN_PROGRESS', now(), now())
     ON CONFLICT (enrollment_id, course_activity_id) DO NOTHING`,
    [enrollment.enrollment_id, activity.course_activity_id],
  );

  const activityRow = await client.query(
    `SELECT enrollment_activity_id
     FROM campus.enrollment_activity
     WHERE enrollment_id = $1 AND course_activity_id = $2
     FOR UPDATE`,
    [enrollment.enrollment_id, activity.course_activity_id],
  );
  const enrollmentActivityId = activityRow.rows[0].enrollment_activity_id;

  const inserted = await client.query(
    `INSERT INTO campus.scorm_attempt (
       enrollment_activity_id, scorm_package_id, attempt_number,
       completion_status, success_status, lesson_status, entry,
       session_count, first_launched_at, cmi_extra, is_current
     )
     SELECT $1, $2,
            COALESCE((SELECT MAX(attempt_number) FROM campus.scorm_attempt WHERE enrollment_activity_id = $1), 0) + 1,
            'not attempted', 'unknown', 'not attempted', 'ab-initio',
            1, now(), '{"_sessionTotalBase":0}'::jsonb, true
     WHERE NOT EXISTS (
       SELECT 1 FROM campus.scorm_attempt WHERE enrollment_activity_id = $1 AND is_current
     )
     RETURNING scorm_attempt_id`,
    [enrollmentActivityId, activity.scorm_package_id],
  );
  const createdAttempt = inserted.rows.length > 0;

  const locked = await client.query(
    `SELECT scorm_attempt_id, lesson_status, location, suspend_data, entry, credit, lesson_mode,
            exit_mode, score_raw, score_min, score_max, cmi_extra, session_count,
            EXTRACT(EPOCH FROM total_time) AS total_seconds
     FROM campus.scorm_attempt
     WHERE enrollment_activity_id = $1 AND is_current
     FOR UPDATE`,
    [enrollmentActivityId],
  );
  const attempt = locked.rows[0];
  if (!attempt) {
    throw new HttpError(500, 'internal', 'The attempt could not be opened.');
  }

  const totalSeconds = Number(attempt.total_seconds ?? 0);
  const entry = createdAttempt
    ? 'ab-initio'
    : entryForSession(false, attempt.exit_mode, attempt.suspend_data);
  const extra = mergeExtra(attempt.cmi_extra, null);
  extra._sessionTotalBase = totalSeconds;

  if (!createdAttempt) {
    await client.query(
      `UPDATE campus.scorm_attempt
       SET entry = $2,
           session_count = session_count + 1,
           first_launched_at = COALESCE(first_launched_at, now()),
           cmi_extra = $3::jsonb
       WHERE scorm_attempt_id = $1`,
      [attempt.scorm_attempt_id, entry, JSON.stringify(extra)],
    );
    attempt.entry = entry;
    attempt.session_count += 1;
    attempt.cmi_extra = extra;
  }

  await client.query(
    `UPDATE campus.enrollment_activity
     SET status = CASE WHEN status = 'NOT_STARTED' THEN 'IN_PROGRESS' ELSE status END,
         started_at = COALESCE(started_at, now()),
         last_accessed_at = now(),
         attempt_count = attempt_count + $2,
         updated_at = now()
     WHERE enrollment_activity_id = $1`,
    [enrollmentActivityId, createdAttempt ? 1 : 0],
  );

  await client.query(
    `UPDATE campus.enrollment
     SET status = CASE WHEN status = 'ENROLLED' THEN 'IN_PROGRESS' ELSE status END,
         started_at = COALESCE(started_at, now()),
         last_accessed_at = now(),
         updated_at = now()
     WHERE enrollment_id = $1`,
    [enrollment.enrollment_id],
  );

  const interactions = await loadInteractions(client, attempt.scorm_attempt_id);
  return sessionPayload(activity, attempt, enrollment, interactions);
}

/**
 * @param {Record<string, unknown>} body
 * @param {import('pg').QueryResultRow} attempt
 */
function readSnapshot(body, attempt) {
  let derived = null;
  if (body.lessonStatus != null && String(body.lessonStatus).trim() !== '') {
    try {
      derived = deriveLessonStatus(body.lessonStatus);
    } catch (error) {
      throw new HttpError(400, /** @type {{ code?: string }} */ (error).code || 'invalid_lesson_status', error.message);
    }
  }

  const exitMode = body.exit == null ? attempt.exit_mode : readExitMode(body.exit);
  const scoreRaw = body.scoreRaw === undefined ? attempt.score_raw : readDecimal(body.scoreRaw);
  const scoreMin = body.scoreMin === undefined ? attempt.score_min : readDecimal(body.scoreMin);
  const scoreMax = body.scoreMax === undefined ? attempt.score_max : readDecimal(body.scoreMax);
  for (const [name, value] of [['score', scoreRaw], ['score min', scoreMin], ['score max', scoreMax]]) {
    if (value != null && Math.abs(Number(value)) > 1e8) {
      throw new HttpError(400, 'invalid_number', `The ${name} is out of range.`);
    }
  }

  let location = attempt.location;
  if (body.location != null) location = String(body.location).slice(0, 1000);

  let suspendData = attempt.suspend_data;
  if (body.suspendData != null) suspendData = String(body.suspendData);

  const base = Number(attempt.cmi_extra?._sessionTotalBase ?? attempt.total_seconds ?? 0);
  let totalSeconds = Number(attempt.total_seconds ?? base);
  if (body.sessionTime != null && String(body.sessionTime).trim() !== '') {
    const sessionSeconds = parseScormTime(body.sessionTime);
    if (sessionSeconds == null) {
      throw new HttpError(400, 'invalid_session_time', 'cmi.core.session_time is not a SCORM 1.2 time.');
    }
    totalSeconds = base + sessionSeconds;
  }

  const extra = mergeExtra(attempt.cmi_extra, body.extra);
  extra._sessionTotalBase = base;

  return {
    lessonStatus: derived ? derived.lessonStatus : attempt.lesson_status,
    completionStatus: derived ? derived.completionStatus : null,
    successStatus: derived ? derived.successStatus : null,
    exitMode: exitMode ?? null,
    scoreRaw,
    scoreMin,
    scoreMax,
    location,
    suspendData,
    totalSeconds,
    extra,
  };
}

/**
 * @param {import('pg').PoolClient} client
 * @param {{ enrollment_id: number, course_id: number, certificate_id: number | null, status: string }} enrollment
 * @param {number} enrollmentActivityId
 * @param {{ completionStatus: string | null, lessonStatus: string | null, scoreRaw: unknown, scoreMin: unknown, scoreMax: unknown, suspendData: unknown }} snapshot
 * @param {unknown} passingScore
 * @param {unknown} trackableLessonCount lesson count of the attempt's package, not the current one
 */
async function rollup(client, enrollment, enrollmentActivityId, snapshot, passingScore, trackableLessonCount) {
  const score = scoreOutOf100(snapshot.scoreRaw, snapshot.scoreMin, snapshot.scoreMax);
  const passed = isPassed(snapshot.lessonStatus, score, passingScore);
  const activityStatus = snapshot.completionStatus === 'completed' ? 'COMPLETED' : 'IN_PROGRESS';
  const approvedNow = activityStatus === 'COMPLETED' && passed !== false;
  // An approved activity is fully done. An unrecognized suspend blob leaves the previous percentage.
  const measured = approvedNow ? 100 : riseActivityProgress(snapshot.suspendData, trackableLessonCount);

  await client.query(
    `UPDATE campus.enrollment_activity
     SET status = $2,
         is_passed = $3,
         score = $4,
         progress_percentage = CASE WHEN $5::numeric IS NULL THEN progress_percentage ELSE $5 END,
         last_accessed_at = now(),
         completed_at = CASE WHEN $2::varchar = 'COMPLETED' THEN COALESCE(completed_at, now()) ELSE NULL END,
         updated_at = now()
     WHERE enrollment_activity_id = $1`,
    [enrollmentActivityId, activityStatus, passed, score, measured],
  );

  const rows = await client.query(
    `SELECT ca.is_required, ea.status, ea.is_passed, ea.score, ea.progress_percentage
     FROM campus.course_activity ca
     LEFT JOIN campus.enrollment_activity ea
       ON ea.course_activity_id = ca.course_activity_id
      AND ea.enrollment_id = $1
     WHERE ca.course_id = $2 AND ca.is_active`,
    [enrollment.enrollment_id, enrollment.course_id],
  );

  let required = 0;
  let approved = 0;
  let contribution = 0;
  /** @type {number[]} */
  const scores = [];
  for (const row of rows.rows) {
    if (!row.is_required) continue;
    required += 1;
    if (row.status === 'COMPLETED' && row.is_passed !== false) {
      approved += 1;
      contribution += 1;
    } else if (row.progress_percentage != null && row.progress_percentage !== '') {
      const partial = Number(row.progress_percentage);
      if (Number.isFinite(partial)) contribution += Math.min(100, Math.max(0, partial)) / 100;
    }
    if (row.score != null) scores.push(Number(row.score));
  }
  const progress = required === 0 ? 0 : Math.round((contribution / required) * 10000) / 100;
  const courseScore = scores.length === 0
    ? null
    : Math.round((scores.reduce((sum, value) => sum + value, 0) / scores.length) * 100) / 100;

  let status = enrollment.status;
  if (!enrollment.certificate_id) {
    if (required > 0 && approved === required) status = 'COMPLETED';
    else if (status === 'ENROLLED' || status === 'IN_PROGRESS' || status === 'COMPLETED') status = 'IN_PROGRESS';
  }

  await client.query(
    `UPDATE campus.enrollment
     SET status = $2,
         completed_at = CASE
           WHEN $2::varchar = 'COMPLETED' THEN COALESCE(completed_at, now())
           WHEN $2::varchar = 'IN_PROGRESS' THEN NULL
           ELSE completed_at
         END,
         progress_percentage = $3,
         completed_activity_count = $4,
         required_activity_count = $5,
         score = $6,
         last_accessed_at = now(),
         updated_at = now()
     WHERE enrollment_id = $1`,
    [enrollment.enrollment_id, status, progress, approved, required, courseScore],
  );
}

/**
 * Persists one LMSCommit or LMSFinish. The session slice of cmi.core.session_time
 * is added to the total captured when the session opened, so a second commit in
 * the same session replaces that slice instead of stacking it.
 * @param {import('pg').PoolClient} client
 * @param {string} accessCode
 * @param {Record<string, unknown>} body
 */
async function applyCommit(client, accessCode, body) {
  const enrollment = await lockEnrollment(client, accessCode);
  const activity = await resolveActivity(client, enrollment, body.courseActivityId);

  const found = await client.query(
    `SELECT a.scorm_attempt_id, a.enrollment_activity_id, a.lesson_status, a.location, a.suspend_data,
            a.exit_mode, a.score_raw, a.score_min, a.score_max, a.cmi_extra,
            a.completion_status, a.success_status, sp.trackable_lesson_count,
            EXTRACT(EPOCH FROM a.total_time) AS total_seconds
     FROM campus.scorm_attempt a
     JOIN campus.enrollment_activity ea ON ea.enrollment_activity_id = a.enrollment_activity_id
     JOIN campus.scorm_package sp ON sp.scorm_package_id = a.scorm_package_id
     WHERE ea.enrollment_id = $1
       AND ea.course_activity_id = $2
       AND a.is_current
     FOR UPDATE OF a`,
    [enrollment.enrollment_id, activity.course_activity_id],
  );
  const attempt = found.rows[0];
  if (!attempt) {
    throw new HttpError(409, 'not_initialized', 'The course session has not been initialized.');
  }

  const snapshot = readSnapshot(body, attempt);
  const completionStatus = snapshot.completionStatus || attempt.completion_status;
  const successStatus = snapshot.successStatus || attempt.success_status;

  await client.query(
    `UPDATE campus.scorm_attempt
     SET completion_status = $2,
         success_status = $3,
         lesson_status = $4,
         score_raw = $5,
         score_min = $6,
         score_max = $7,
         location = $8,
         suspend_data = $9,
         exit_mode = $10,
         total_time = $11::double precision * interval '1 second',
         last_committed_at = now(),
         completed_at = CASE
           WHEN $2::varchar = 'completed' THEN COALESCE(completed_at, now())
           ELSE completed_at
         END,
         cmi_extra = $12::jsonb
     WHERE scorm_attempt_id = $1`,
    [
      attempt.scorm_attempt_id,
      completionStatus,
      successStatus,
      snapshot.lessonStatus,
      snapshot.scoreRaw,
      snapshot.scoreMin,
      snapshot.scoreMax,
      snapshot.location,
      snapshot.suspendData,
      snapshot.exitMode,
      snapshot.totalSeconds,
      JSON.stringify(snapshot.extra),
    ],
  );

  await saveInteractions(client, attempt.scorm_attempt_id, body.interactions);
  await rollup(client, enrollment, attempt.enrollment_activity_id, {
    completionStatus,
    lessonStatus: snapshot.lessonStatus,
    scoreRaw: snapshot.scoreRaw,
    scoreMin: snapshot.scoreMin,
    scoreMax: snapshot.scoreMax,
    suspendData: snapshot.suspendData,
  }, activity.passing_score, attempt.trackable_lesson_count);

  return { ok: true };
}

module.exports = { openSession, applyCommit };
