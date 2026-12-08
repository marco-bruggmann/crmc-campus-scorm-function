const assert = require('node:assert/strict');
const test = require('node:test');
const cmi = require('../src/cmi');

test('SCORM time round-trips through seconds', () => {
  assert.equal(cmi.formatScormTime(0), '0000:00:00.00');
  assert.equal(cmi.formatScormTime(65.5), '0000:01:05.50');
  assert.equal(cmi.formatScormTime(3661.2), '0001:01:01.20');
  assert.equal(cmi.parseScormTime('0000:01:05.50'), 65.5);
  assert.equal(cmi.parseScormTime('0001:01:01.2'), 3661.2);
  assert.equal(cmi.parseScormTime('00:61:00'), null);
  assert.equal(cmi.parseScormTime('nope'), null);
});

test('lesson status is split into completion and success', () => {
  assert.deepEqual(cmi.deriveLessonStatus('passed'), {
    lessonStatus: 'passed',
    completionStatus: 'completed',
    successStatus: 'passed',
  });
  assert.deepEqual(cmi.deriveLessonStatus('incomplete'), {
    lessonStatus: 'incomplete',
    completionStatus: 'incomplete',
    successStatus: 'unknown',
  });
  assert.equal(cmi.deriveLessonStatus(''), null);
  assert.throws(() => cmi.deriveLessonStatus('done'), { code: 'invalid_lesson_status' });
});

test('resume prefers suspend data, and the first launch is ab-initio', () => {
  assert.equal(cmi.entryForSession(true, null, null), 'ab-initio');
  assert.equal(cmi.entryForSession(false, 'suspend', ''), 'resume');
  assert.equal(cmi.entryForSession(false, 'logout', 'bookmark'), 'resume');
  assert.equal(cmi.entryForSession(false, 'logout', ''), '');
});

test('score is normalized to 0-100 and passing follows the activity', () => {
  assert.equal(cmi.scoreOutOf100(8, 0, 10), 80);
  assert.equal(cmi.scoreOutOf100(80, null, null), 80);
  assert.equal(cmi.scoreOutOf100(150, null, null), null);
  assert.equal(cmi.isPassed('passed', 10, 80), true);
  assert.equal(cmi.isPassed('failed', 90, 80), false);
  assert.equal(cmi.isPassed('completed', 70, 80), false);
  assert.equal(cmi.isPassed('completed', 80, null), null);
});

test('the learner name uses the SCORM Last, First form', () => {
  assert.equal(cmi.scormStudentName('López', 'Ana'), 'López, Ana');
  assert.equal(cmi.scormStudentName(null, 'Ana'), 'Ana');
});

test('an access code is a UUID', () => {
  assert.equal(cmi.readAccessCode('550E8400-E29B-41D4-A716-446655440000'), '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(cmi.readAccessCode('not-a-uuid'), null);
  assert.equal(cmi.readAccessCode(12), null);
});
