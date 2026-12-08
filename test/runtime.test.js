const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const { Client } = require('pg');
const { main } = require('../main');
const { openSession, applyCommit } = require('../src/runtime');
const { HttpError } = require('../src/errors');

test('health and a missing code do not touch the database', async () => {
  const health = await main({ __ce_method: 'GET', __ce_path: '/scorm-runtime/health' });
  assert.equal(health.statusCode, 200);
  assert.equal(health.body.status, 'ok');

  const missing = await main({
    __ce_method: 'POST',
    __ce_path: '/scorm-runtime/initialize',
    __ce_headers: {},
    __ce_body: '{}',
  });
  assert.equal(missing.statusCode, 401);
  assert.equal(missing.body.error, 'invalid_access_code');
});

test('initialize, commit and resume against the database', async (t) => {
  const connectionString = resolveConnection();
  if (!connectionString) {
    t.skip('No database connection string');
    return;
  }
  const client = new Client({ connectionString, application_name: 'crmc-scorm-function-test' });
  try {
    await client.connect();
  } catch {
    t.skip('Database is not reachable');
    return;
  }

  const suffix = `${Date.now()}`;
  try {
    await client.query('BEGIN');
    const role = await client.query(`SELECT role_id FROM campus.role WHERE code = 'LEARNER'`);
    if (role.rows.length === 0) {
      await client.query('ROLLBACK');
      t.skip('LEARNER role is not seeded');
      return;
    }

    const org = await client.query(
      `INSERT INTO campus.organization (name, abbreviation) VALUES ($1, $2) RETURNING organization_id`,
      [`SCORM Test ${suffix}`, `ST${suffix.slice(-6)}`],
    );
    const user = await client.query(
      `INSERT INTO campus.user_account (organization_id, user_code, email, first_name, last_name, role_id)
       VALUES ($1, $2, $2, 'Ana', 'López', $3) RETURNING user_id`,
      [org.rows[0].organization_id, `scorm-${suffix}@example.test`, role.rows[0].role_id],
    );
    const category = await client.query(
      `INSERT INTO campus.course_category (code, name) VALUES ($1, 'SCORM test') RETURNING course_category_id`,
      [`SCORM${suffix.slice(-8)}`],
    );
    const course = await client.query(
      `INSERT INTO campus.course (course_category_id, code, name, status) VALUES ($1, $2, 'SCORM test', 'PUBLISHED')
       RETURNING course_id`,
      [category.rows[0].course_category_id, `C${suffix.slice(-8)}`],
    );
    const first = await insertActivity(client, course.rows[0].course_id, 1, 'One', 70, 4);
    const second = await insertActivity(client, course.rows[0].course_id, 2, 'Two', null);
    const enrollment = await client.query(
      `INSERT INTO campus.enrollment (user_id, course_id, enrollment_source) VALUES ($1, $2, 'ADMIN')
       RETURNING access_code`,
      [user.rows[0].user_id, course.rows[0].course_id],
    );
    const code = enrollment.rows[0].access_code;

    await assert.rejects(
      () => openSession(client, code, second.activityId),
      (error) => error instanceof HttpError && error.code === 'activity_locked',
    );

    const opened = await openSession(client, code, first.activityId);
    assert.equal(opened.entry, 'ab-initio');
    assert.equal(opened.studentName, 'López, Ana');
    assert.equal(opened.lessonStatus, 'not attempted');
    assert.equal(opened.launchPath, 'scormdriver/indexAPI.html');

    await applyCommit(client, code, {
      courseActivityId: first.activityId,
      lessonStatus: 'incomplete',
      location: 'slide-2',
      suspendData: riseSuspend({ a: { c: 1, p: 100 }, b: { c: 0, p: 50 } }),
      sessionTime: '0000:01:05.50',
      exit: 'suspend',
      interactions: [{
        index: 0,
        id: 'q1',
        type: 'choice',
        learnerResponse: 'a',
        result: 'correct',
        weighting: 1,
        latency: '0000:00:03.00',
        time: '10:15:00',
        correctResponses: ['a'],
        objectiveIds: ['obj1'],
      }],
    });

    const afterFirst = await readAttempt(client, first.activityId);
    assert.ok(Math.abs(Number(afterFirst.total_seconds) - 65.5) < 0.01);
    assert.equal(afterFirst.location, 'slide-2');
    assert.equal(afterFirst.interaction_id, 'q1');
    assert.deepEqual(afterFirst.correct_responses, ['a']);
    assert.equal(Number(afterFirst.progress_percentage), 37.5);

    const partialCourse = await client.query(
      `SELECT progress_percentage FROM campus.enrollment WHERE access_code = $1::uuid`,
      [code],
    );
    assert.equal(Number(partialCourse.rows[0].progress_percentage), 18.75);

    await applyCommit(client, code, {
      courseActivityId: first.activityId,
      lessonStatus: 'incomplete',
      suspendData: 'bookmark',
    });
    const kept = await readAttempt(client, first.activityId);
    assert.equal(Number(kept.progress_percentage), 37.5, 'an unrecognized suspend blob keeps the last percentage');

    await applyCommit(client, code, {
      courseActivityId: first.activityId,
      lessonStatus: 'completed',
      scoreRaw: 8,
      scoreMin: 0,
      scoreMax: 10,
      sessionTime: '0000:02:00.00',
      suspendData: 'bookmark',
      exit: 'suspend',
    });
    const afterSecond = await readAttempt(client, first.activityId);
    assert.ok(Math.abs(Number(afterSecond.total_seconds) - 120) < 0.01, 'a later commit replaces the session slice');
    assert.equal(afterSecond.activity_status, 'COMPLETED');
    assert.equal(afterSecond.is_passed, true);
    assert.equal(Number(afterSecond.score), 80);
    assert.equal(Number(afterSecond.progress_percentage), 100);

    const progress = await client.query(
      `SELECT status, progress_percentage, completed_activity_count, required_activity_count
       FROM campus.enrollment WHERE access_code = $1::uuid`,
      [code],
    );
    assert.equal(progress.rows[0].status, 'IN_PROGRESS');
    assert.equal(Number(progress.rows[0].progress_percentage), 50);
    assert.equal(progress.rows[0].completed_activity_count, 1);
    assert.equal(progress.rows[0].required_activity_count, 2);

    const resumed = await openSession(client, code, first.activityId);
    assert.equal(resumed.entry, 'resume');
    assert.equal(resumed.suspendData, 'bookmark');
    assert.equal(resumed.lessonStatus, 'completed');
    const sessions = await client.query(
      `SELECT session_count FROM campus.scorm_attempt WHERE scorm_attempt_id = $1`,
      [afterSecond.scorm_attempt_id],
    );
    assert.equal(sessions.rows[0].session_count, 2);

    await openSession(client, code, second.activityId);
    await applyCommit(client, code, { courseActivityId: second.activityId, lessonStatus: 'passed' });
    const done = await client.query(`SELECT status, progress_percentage FROM campus.enrollment WHERE access_code = $1::uuid`, [code]);
    assert.equal(done.rows[0].status, 'COMPLETED');
    assert.equal(Number(done.rows[0].progress_percentage), 100);

    await client.query(`UPDATE campus.enrollment SET expires_at = now() - interval '1 minute', enrolled_at = now() - interval '1 day' WHERE access_code = $1::uuid`, [code]);
    await assert.rejects(
      () => openSession(client, code, first.activityId),
      (error) => error instanceof HttpError && error.code === 'enrollment_expired',
    );
  } finally {
    await client.query('ROLLBACK');
    await client.end();
  }
});

/**
 * @param {import('pg').Client} client
 * @param {number} courseId
 * @param {number} order
 * @param {string} name
 * @param {number | null} passingScore
 * @param {number | null} [lessonCount]
 */
async function insertActivity(client, courseId, order, name, passingScore, lessonCount = null) {
  const activity = await client.query(
    `INSERT INTO campus.course_activity (course_id, activity_type, name, display_order, passing_score)
     VALUES ($1, 'SCORM', $2, $3, $4) RETURNING course_activity_id`,
    [courseId, name, order, passingScore],
  );
  await client.query(
    `INSERT INTO campus.scorm_package (
       course_activity_id, scorm_version, manifest_identifier, launch_path, storage_path, is_current,
       trackable_lesson_count
     ) VALUES ($1, '1.2', $2, 'scormdriver/indexAPI.html', $3, true, $4)`,
    [activity.rows[0].course_activity_id, `manifest-${courseId}-${order}`, `storage/${courseId}/${order}`, lessonCount],
  );
  return { activityId: activity.rows[0].course_activity_id };
}

/**
 * @param {import('pg').Client} client
 * @param {number} activityId
 */
async function readAttempt(client, activityId) {
  const result = await client.query(
    `SELECT a.scorm_attempt_id, a.location, EXTRACT(EPOCH FROM a.total_time) AS total_seconds,
            ea.status AS activity_status, ea.is_passed, ea.score, ea.progress_percentage,
            i.interaction_id, i.correct_responses
     FROM campus.scorm_attempt a
     JOIN campus.enrollment_activity ea ON ea.enrollment_activity_id = a.enrollment_activity_id
     LEFT JOIN campus.scorm_interaction i ON i.scorm_attempt_id = a.scorm_attempt_id AND i.interaction_index = 0
     WHERE ea.course_activity_id = $1 AND a.is_current`,
    [activityId],
  );
  return result.rows[0];
}

/**
 * Same wrapper Articulate Rise writes: LZW of the JSON string, version 2.
 * @param {Record<string, { c?: number, p?: number }>} lessons
 */
function riseSuspend(lessons) {
  const lzw = require(path.resolve(
    __dirname, '..', '..', 'crmc-course-bucket-no-exit-btn', 'crmc', 'scormcontent', 'lib', 'lzwcompress.js',
  ));
  return JSON.stringify({
    v: 2,
    d: lzw.pack(JSON.stringify({ progress: { lessons } })),
    cpv: 'test',
  });
}

function resolveConnection() {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const file = path.resolve(__dirname, '..', '..', 'crmc-campus-api', 'Crmc.Campus.Api', 'appsettings.Development.json');
  if (!fs.existsSync(file)) return null;
  const match = fs.readFileSync(file, 'utf8').match(/"DefaultConnection"\s*:\s*"([^"]+)"/);
  if (!match) return null;
  const parts = Object.fromEntries(match[1].split(';').filter(Boolean).map((pair) => {
    const index = pair.indexOf('=');
    return [pair.slice(0, index).trim().toLowerCase(), pair.slice(index + 1).trim()];
  }));
  if (!parts.database) return null;
  const user = encodeURIComponent(parts.username || '');
  const password = encodeURIComponent(parts.password || '');
  return `postgres://${user}:${password}@${parts.host || 'localhost'}:${parts.port || '5432'}/${parts.database}`;
}
