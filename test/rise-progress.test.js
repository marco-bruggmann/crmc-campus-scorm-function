const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { riseActivityProgress } = require('../src/rise-progress');

const lzw = require(path.resolve(
  __dirname, '..', '..', 'crmc-course-bucket-no-exit-btn', 'crmc', 'scormcontent', 'lib', 'lzwcompress.js',
));

/**
 * @param {unknown} progress
 */
function riseSuspend(progress) {
  return JSON.stringify({
    v: 2,
    d: lzw.pack(JSON.stringify(progress)),
    cpv: 'xmVG2SFQ',
  });
}

const sample = {
  progress: {
    lessons: {
      a: { c: 1, p: 100, i: { 0: { c: 1 } } },
      b: { c: 0, p: 50 },
      c: { c: 1 },
    },
  },
  score: 80,
};

test('Rise v2 suspend is the average over the package lesson count', () => {
  const suspend = riseSuspend(sample);
  // 100 + 50 + 100, and the fourth lesson was never opened.
  assert.equal(riseActivityProgress(suspend, 4), 62.5);
  assert.equal(riseActivityProgress(suspend, '4'), 62.5);
  assert.equal(riseActivityProgress(JSON.stringify(sample), 4), 62.5);
});

test('a lesson percent above 100 is clamped before the average', () => {
  const suspend = riseSuspend({ progress: { lessons: { a: { p: 110 } } } });
  assert.equal(riseActivityProgress(suspend, 1), 100);
});

test('an unrecognized suspend blob does not yield a percentage', () => {
  const suspend = riseSuspend(sample);
  assert.equal(riseActivityProgress('bookmark', 4), null);
  assert.equal(riseActivityProgress('', 4), null);
  assert.equal(riseActivityProgress(JSON.stringify({ v: 1, d: [65] }), 4), null);
  assert.equal(riseActivityProgress(JSON.stringify({ v: 2, d: [999999] }), 4), null);
  assert.equal(riseActivityProgress(suspend, null), null);
  assert.equal(riseActivityProgress(suspend, 0), null);
});
