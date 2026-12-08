/** SCORM 1.2 time and status helpers. No I/O: the runtime and the tests share them. */

const LESSON_STATUSES = new Set([
  'passed',
  'completed',
  'failed',
  'incomplete',
  'browsed',
  'not attempted',
]);

const EXIT_MODES = new Set(['time-out', 'suspend', 'logout', 'normal', '']);

const INTERACTION_TYPES = new Set([
  'true-false',
  'choice',
  'fill-in',
  'long-fill-in',
  'matching',
  'performance',
  'sequencing',
  'likert',
  'numeric',
  'other',
]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function readAccessCode(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return UUID_PATTERN.test(text) ? text.toLowerCase() : null;
}

/**
 * SCORM 1.2 clock: HHHH:MM:SS.SS (hours may exceed 4 digits).
 * @param {unknown} value
 * @returns {number | null} seconds
 */
function parseScormTime(value) {
  if (value == null) return null;
  const match = String(value).trim().match(/^(\d+):(\d{1,2}):(\d{1,2})(?:\.(\d{1,2}))?$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (minutes > 59 || seconds > 59) return null;
  const fraction = match[4] ? Number(match[4].padEnd(2, '0')) / 100 : 0;
  return hours * 3600 + minutes * 60 + seconds + fraction;
}

/**
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatScormTime(totalSeconds) {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) totalSeconds = 0;
  const hundredthsTotal = Math.round(totalSeconds * 100);
  const hundredths = hundredthsTotal % 100;
  let whole = Math.floor(hundredthsTotal / 100);
  const seconds = whole % 60;
  whole = Math.floor(whole / 60);
  const minutes = whole % 60;
  const hours = Math.floor(whole / 60);
  const pad = (n, width) => String(n).padStart(width, '0');
  return `${pad(hours, 4)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(hundredths, 2)}`;
}

/**
 * SCORM 1.2 interaction time: HH:MM:SS on the session day.
 * @param {unknown} value
 * @returns {{ h: number, m: number, s: number } | null}
 */
function parseClock(value) {
  if (value == null || String(value).trim() === '') return null;
  const match = String(value).trim().match(/^(\d{1,2}):(\d{2}):(\d{2})(?:\.\d+)?$/);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  if (h > 23 || m > 59 || s > 59) return null;
  return { h, m, s };
}

/**
 * @param {unknown} value
 * @param {Date} [now]
 * @returns {Date | null}
 */
function occurredAt(value, now = new Date()) {
  const clock = parseClock(value);
  if (!clock) return null;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), clock.h, clock.m, clock.s));
}

/**
 * Maps cmi.core.lesson_status onto the columns shared by both SCORM editions.
 * @param {unknown} raw
 * @returns {{ lessonStatus: string, completionStatus: string, successStatus: string } | null}
 */
function deriveLessonStatus(raw) {
  if (raw == null || String(raw).trim() === '') return null;
  const lessonStatus = String(raw).trim().toLowerCase();
  if (!LESSON_STATUSES.has(lessonStatus)) {
    const error = new Error('lesson_status is not a SCORM 1.2 vocabulary value.');
    error.code = 'invalid_lesson_status';
    throw error;
  }
  let completionStatus = 'unknown';
  if (lessonStatus === 'passed' || lessonStatus === 'completed' || lessonStatus === 'failed') completionStatus = 'completed';
  else if (lessonStatus === 'incomplete' || lessonStatus === 'browsed') completionStatus = 'incomplete';
  else completionStatus = 'not attempted';

  let successStatus = 'unknown';
  if (lessonStatus === 'passed') successStatus = 'passed';
  else if (lessonStatus === 'failed') successStatus = 'failed';

  return { lessonStatus, completionStatus, successStatus };
}

/**
 * @param {unknown} value
 * @returns {string | null} null when the element was omitted
 */
function readExitMode(value) {
  if (value == null) return null;
  const exitMode = String(value).trim().toLowerCase();
  if (!EXIT_MODES.has(exitMode)) {
    const error = new Error('cmi.core.exit is not a recognized value.');
    error.code = 'invalid_exit';
    throw error;
  }
  return exitMode;
}

/**
 * @param {boolean} isNew
 * @param {string | null | undefined} exitMode
 * @param {string | null | undefined} suspendData
 * @returns {'ab-initio' | 'resume' | ''}
 */
function entryForSession(isNew, exitMode, suspendData) {
  if (isNew) return 'ab-initio';
  if (exitMode === 'suspend' || (suspendData != null && String(suspendData).length > 0)) return 'resume';
  return '';
}

/**
 * @param {string | null | undefined} lastName
 * @param {string | null | undefined} firstName
 * @returns {string}
 */
function scormStudentName(lastName, firstName) {
  const last = (lastName || '').trim();
  const first = (firstName || '').trim();
  const name = last && first ? `${last}, ${first}` : last || first || 'Learner';
  return name.slice(0, 255);
}

/**
 * @param {unknown} raw
 * @param {unknown} min
 * @param {unknown} max
 * @returns {number | null}
 */
function scoreOutOf100(raw, min, max) {
  if (raw == null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  const lo = min == null || min === '' ? null : Number(min);
  const hi = max == null || max === '' ? null : Number(max);
  let score;
  if (lo != null && hi != null && Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) {
    score = ((value - lo) / (hi - lo)) * 100;
  } else if (value >= 0 && value <= 100) {
    score = value;
  } else {
    return null;
  }
  if (score < 0) score = 0;
  if (score > 100) score = 100;
  return Math.round(score * 100) / 100;
}

/**
 * @param {string | null | undefined} lessonStatus
 * @param {number | null} score
 * @param {unknown} passingScore
 * @returns {boolean | null}
 */
function isPassed(lessonStatus, score, passingScore) {
  if (lessonStatus === 'passed') return true;
  if (lessonStatus === 'failed') return false;
  if (lessonStatus === 'completed' && passingScore != null && passingScore !== '') {
    const required = Number(passingScore);
    if (!Number.isFinite(required) || score == null) return null;
    return score >= required;
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function readDecimal(value) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number)) {
    const error = new Error('A score or weighting is not a number.');
    error.code = 'invalid_number';
    throw error;
  }
  return number;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function readInteractionType(value) {
  if (value == null || String(value).trim() === '') return null;
  const type = String(value).trim().toLowerCase();
  return INTERACTION_TYPES.has(type) ? type : null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function numericString(value) {
  if (value == null || value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : String(value);
}

module.exports = {
  LESSON_STATUSES,
  EXIT_MODES,
  INTERACTION_TYPES,
  readAccessCode,
  parseScormTime,
  formatScormTime,
  parseClock,
  occurredAt,
  deriveLessonStatus,
  readExitMode,
  entryForSession,
  scormStudentName,
  scoreOutOf100,
  isPassed,
  readDecimal,
  readInteractionType,
  numericString,
};
