/**
 * Progress Articulate Rise stores in cmi.suspend_data.
 *
 * The wrapper this export writes is { v: 2, d: <LZW integer array>, cpv }.
 * `d` is lzwCompress.pack of a JSON string (KeyOptimize is skipped because the
 * input is a string). Unpacked shape:
 * { progress: { lessons: { "<id>": { c: 0|1, p: 0-100 } } } }.
 * Lessons the learner has not opened are absent and count as 0. There is no
 * course-level percent in the blob; the denominator is the package's
 * trackable lesson count (Rise lessons other than type section).
 */

/**
 * LZW unpack matching scormcontent/lib/lzwcompress.js (codes 0-255 are
 * characters; a code equal to the next dictionary size is w + w[0]).
 * @param {unknown} compressed
 * @returns {string | null}
 */
function unpackLzw(compressed) {
  if (!Array.isArray(compressed) || compressed.length === 0) return null;
  /** @type {string[]} */
  const dictionary = new Array(256);
  for (let i = 0; i < 256; i += 1) dictionary[i] = String.fromCharCode(i);

  const first = compressed[0];
  if (!Number.isInteger(first) || first < 0 || first > 255) return null;
  let w = dictionary[first];
  let result = w;
  let dictSize = 256;

  for (let i = 1; i < compressed.length; i += 1) {
    const code = compressed[i];
    if (!Number.isInteger(code) || code < 0) return null;
    let entry;
    if (dictionary[code] !== undefined) {
      entry = dictionary[code];
    } else if (code === dictSize) {
      entry = w + w.charAt(0);
    } else {
      return null;
    }
    result += entry;
    dictionary[dictSize] = w + entry.charAt(0);
    dictSize += 1;
    w = entry;
  }
  return result;
}

/**
 * @param {unknown} lesson
 * @returns {number | null}
 */
function lessonPercent(lesson) {
  if (!lesson || typeof lesson !== 'object' || Array.isArray(lesson)) return null;
  const record = /** @type {Record<string, unknown>} */ (lesson);
  if (record.p != null && record.p !== '') {
    const percent = Number(record.p);
    if (!Number.isFinite(percent)) return null;
    if (percent < 0) return 0;
    if (percent > 100) return 100;
    return percent;
  }
  if (record.c === 1) return 100;
  return null;
}

/**
 * @param {unknown} suspendData
 * @returns {Record<string, unknown> | null}
 */
function readRiseLessons(suspendData) {
  if (typeof suspendData !== 'string' || suspendData.trim() === '') return null;
  let wrapper;
  try {
    wrapper = JSON.parse(suspendData);
  } catch {
    return null;
  }
  if (!wrapper || typeof wrapper !== 'object' || Array.isArray(wrapper)) return null;

  let payload = wrapper;
  if (Object.prototype.hasOwnProperty.call(wrapper, 'd')) {
    if (wrapper.v !== 2 || !Array.isArray(wrapper.d)) return null;
    const text = unpackLzw(wrapper.d);
    if (typeof text !== 'string') return null;
    try {
      payload = JSON.parse(text);
    } catch {
      return null;
    }
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const progress = /** @type {Record<string, unknown>} */ (payload).progress;
  if (!progress || typeof progress !== 'object' || Array.isArray(progress)) return null;
  const lessons = /** @type {Record<string, unknown>} */ (progress).lessons;
  if (!lessons || typeof lessons !== 'object' || Array.isArray(lessons)) return null;
  return /** @type {Record<string, unknown>} */ (lessons);
}

/**
 * Average of the trackable lessons, 0-100 with two decimals.
 * Returns null when the blob is not this Rise format or the package has no
 * lesson count: the caller keeps the last stored percentage.
 * @param {unknown} suspendData
 * @param {unknown} trackableLessonCount
 * @returns {number | null}
 */
function riseActivityProgress(suspendData, trackableLessonCount) {
  const count = Number(trackableLessonCount);
  if (!Number.isInteger(count) || count <= 0) return null;
  const lessons = readRiseLessons(suspendData);
  if (!lessons) return null;

  let sum = 0;
  for (const lesson of Object.values(lessons)) {
    const percent = lessonPercent(lesson);
    if (percent != null) sum += percent;
  }
  const average = Math.min(100, Math.max(0, sum / count));
  return Math.round(average * 100) / 100;
}

module.exports = { riseActivityProgress, unpackLzw };
