/* SCORM 1.2 API object. The course finds window.API by walking its parents,
   so this file must be served from the same origin as the package. */
(function () {
  var LESSON_STATUS = {
    passed: 1, completed: 1, failed: 1, incomplete: 1, browsed: 1, 'not attempted': 1
  };
  var EXIT_MODE = { 'time-out': 1, suspend: 1, logout: 1, normal: 1, '': 1 };
  var READ_ONLY = {
    'cmi.core.student_id': 1,
    'cmi.core.student_name': 1,
    'cmi.core.credit': 1,
    'cmi.core.entry': 1,
    'cmi.core.lesson_mode': 1,
    'cmi.core.total_time': 1,
    'cmi.launch_data': 1,
    'cmi.student_data.mastery_score': 1,
    'cmi.student_data.max_time_allowed': 1,
    'cmi.student_data.time_limit_action': 1
  };
  var WRITE_ONLY = { 'cmi.core.exit': 1, 'cmi.core.session_time': 1 };
  var CHILDREN = {
    'cmi.core._children': 'student_id,student_name,lesson_location,credit,lesson_status,entry,score,total_time,lesson_mode,exit,session_time',
    'cmi.core.score._children': 'raw,min,max',
    'cmi.student_data._children': 'mastery_score,max_time_allowed,time_limit_action',
    'cmi.interactions._children': 'id,objectives,time,type,correct_responses,weighting,student_response,result,latency',
    'cmi.objectives._children': 'id,score,status'
  };
  var ERRORS = {
    '0': 'No error',
    '101': 'General exception',
    '201': 'Invalid argument error',
    '301': 'Not initialized',
    '401': 'Not implemented error',
    '403': 'Element is read only',
    '404': 'Element is write only',
    '405': 'Incorrect data type'
  };

  var hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  var accessCode = hash.get('code') || '';
  var packageBase = hash.get('package') || '';
  var runtime = (hash.get('runtime') || (location.origin + '/scorm-runtime')).replace(/\/$/, '');
  var courseActivityId = null;
  var values = {};
  var initialized = false;
  var finished = false;
  var lastError = '0';
  var dirty = false;

  function fail(code) {
    lastError = code;
    return 'false';
  }

  function ok(value) {
    lastError = '0';
    return value;
  }

  function seed(state) {
    courseActivityId = state.courseActivityId;
    put('cmi.core.student_id', state.studentId || '');
    put('cmi.core.student_name', state.studentName || '');
    put('cmi.core.lesson_status', state.lessonStatus || 'not attempted');
    put('cmi.core.lesson_location', state.location || '');
    put('cmi.suspend_data', state.suspendData || '');
    put('cmi.core.entry', state.entry == null ? '' : String(state.entry));
    put('cmi.core.credit', state.credit || 'credit');
    put('cmi.core.lesson_mode', state.lessonMode || 'normal');
    put('cmi.core.total_time', state.totalTime || '0000:00:00.00');
    put('cmi.launch_data', state.launchData || '');
    put('cmi.student_data.mastery_score', state.masteryScore || '');
    put('cmi.student_data.max_time_allowed', state.maxTimeAllowed || '');
    put('cmi.student_data.time_limit_action', state.timeLimitAction || '');
    if (state.scoreRaw != null) put('cmi.core.score.raw', String(state.scoreRaw));
    if (state.scoreMin != null) put('cmi.core.score.min', String(state.scoreMin));
    if (state.scoreMax != null) put('cmi.core.score.max', String(state.scoreMax));
    var interactions = state.interactions || [];
    for (var i = 0; i < interactions.length; i++) seedInteraction(interactions[i]);
    var extra = state.extra || {};
    Object.keys(extra).forEach(function (key) {
      if (extra[key] != null) put(key, String(extra[key]));
    });
  }

  function seedInteraction(item) {
    var n = item.index;
    put('cmi.interactions.' + n + '.id', item.id || '');
    if (item.type) put('cmi.interactions.' + n + '.type', item.type);
    if (item.learnerResponse != null) put('cmi.interactions.' + n + '.student_response', item.learnerResponse);
    if (item.result != null) put('cmi.interactions.' + n + '.result', item.result);
    if (item.weighting != null) put('cmi.interactions.' + n + '.weighting', String(item.weighting));
    if (item.latency) put('cmi.interactions.' + n + '.latency', item.latency);
    if (item.time) put('cmi.interactions.' + n + '.time', item.time);
    if (item.description) put('cmi.interactions.' + n + '.description', item.description);
    (item.correctResponses || []).forEach(function (pattern, index) {
      put('cmi.interactions.' + n + '.correct_responses.' + index + '.pattern', pattern);
    });
    (item.objectiveIds || []).forEach(function (id, index) {
      put('cmi.interactions.' + n + '.objectives.' + index + '.id', id);
    });
  }

  function put(key, value) {
    values[key] = value == null ? '' : String(value);
  }

  function interactionCount() {
    var max = -1;
    Object.keys(values).forEach(function (key) {
      var match = /^cmi\.interactions\.(\d+)\./.exec(key);
      if (match) max = Math.max(max, Number(match[1]));
    });
    return max + 1;
  }

  function objectiveCount() {
    var max = -1;
    Object.keys(values).forEach(function (key) {
      var match = /^cmi\.objectives\.(\d+)\./.exec(key);
      if (match) max = Math.max(max, Number(match[1]));
    });
    return max + 1;
  }

  function collectInteractions() {
    var byIndex = {};
    Object.keys(values).forEach(function (key) {
      var match = /^cmi\.interactions\.(\d+)\.(.+)$/.exec(key);
      if (!match) return;
      var index = match[1];
      var field = match[2];
      var item = byIndex[index] || (byIndex[index] = { index: Number(index) });
      var pattern = /^correct_responses\.(\d+)\.pattern$/.exec(field);
      var objective = /^objectives\.(\d+)\.id$/.exec(field);
      if (pattern) {
        item.correctResponses = item.correctResponses || [];
        item.correctResponses[Number(pattern[1])] = values[key];
      } else if (objective) {
        item.objectiveIds = item.objectiveIds || [];
        item.objectiveIds[Number(objective[1])] = values[key];
      } else if (field === 'student_response') item.learnerResponse = values[key];
      else if (field === 'id') item.id = values[key];
      else if (field === 'type') item.type = values[key];
      else if (field === 'result') item.result = values[key];
      else if (field === 'weighting') item.weighting = values[key];
      else if (field === 'latency') item.latency = values[key];
      else if (field === 'time') item.time = values[key];
      else if (field === 'description') item.description = values[key];
    });
    return Object.keys(byIndex).sort(function (a, b) { return Number(a) - Number(b); }).map(function (key) {
      var item = byIndex[key];
      if (item.correctResponses) item.correctResponses = item.correctResponses.filter(function (v) { return v != null; });
      if (item.objectiveIds) item.objectiveIds = item.objectiveIds.filter(function (v) { return v != null; });
      return item;
    });
  }

  function numberOrNull(value) {
    if (value == null || value === '') return null;
    var number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  function payload() {
    var extra = {};
    Object.keys(values).forEach(function (key) {
      if (!key.startsWith('cmi.')) return;
      if (key.startsWith('cmi.interactions.') || key.startsWith('cmi.core.') || key.startsWith('cmi.student_data.')) return;
      if (key === 'cmi.suspend_data' || key === 'cmi.launch_data') return;
      if (key.endsWith('._children') || key.endsWith('._count')) return;
      extra[key] = values[key];
    });
    var body = {
      accessCode: accessCode,
      courseActivityId: courseActivityId,
      lessonStatus: values['cmi.core.lesson_status'] || 'not attempted',
      scoreRaw: numberOrNull(values['cmi.core.score.raw']),
      scoreMin: numberOrNull(values['cmi.core.score.min']),
      scoreMax: numberOrNull(values['cmi.core.score.max']),
      location: values['cmi.core.lesson_location'] || '',
      suspendData: values['cmi.suspend_data'] || '',
      exit: values['cmi.core.exit'] || '',
      interactions: collectInteractions(),
      extra: extra
    };
    if (values['cmi.core.session_time']) body.sessionTime = values['cmi.core.session_time'];
    return body;
  }

  function post(action, sync) {
    var url = runtime + '/' + action;
    var text = JSON.stringify(payload());
    if (!sync) {
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: text
      }).then(function (response) {
        return response.json().then(function (body) {
          if (!response.ok) {
            var error = new Error(body.message || 'The course could not be opened.');
            error.body = body;
            throw error;
          }
          return body;
        });
      });
    }
    var request = new XMLHttpRequest();
    request.open('POST', url, false);
    request.setRequestHeader('Content-Type', 'text/plain;charset=UTF-8');
    request.send(text);
    if (request.status >= 200 && request.status < 300) {
      dirty = false;
      return true;
    }
    return false;
  }

  var api = {
    LMSInitialize: function () {
      if (finished) return fail('101');
      if (!initialized) return fail('301');
      return ok('true');
    },
    LMSFinish: function () {
      if (!initialized) return fail('301');
      if (finished) return ok('true');
      var saved = post('finish', true);
      if (!saved) return fail('101');
      finished = true;
      return ok('true');
    },
    LMSCommit: function () {
      if (!initialized || finished) return fail(initialized ? '101' : '301');
      return post('commit', true) ? ok('true') : fail('101');
    },
    LMSGetValue: function (element) {
      if (!element) return fail('201');
      if (!initialized || finished) return fail(initialized ? '101' : '301');
      if (WRITE_ONLY[element]) return fail('404');
      if (Object.prototype.hasOwnProperty.call(CHILDREN, element)) return ok(CHILDREN[element]);
      if (element === 'cmi.interactions._count') return ok(String(interactionCount()));
      if (element === 'cmi.objectives._count') return ok(String(objectiveCount()));
      if (Object.prototype.hasOwnProperty.call(values, element)) return ok(values[element]);
      if (element.indexOf('cmi.') === 0) return ok('');
      return fail('401');
    },
    LMSSetValue: function (element, value) {
      if (!element) return fail('201');
      if (!initialized || finished) return fail(initialized ? '101' : '301');
      if (READ_ONLY[element] || element.endsWith('._children') || element.endsWith('._count')) return fail('403');
      if (WRITE_ONLY[element] && element === 'cmi.core.exit' && !Object.prototype.hasOwnProperty.call(EXIT_MODE, String(value).toLowerCase())) {
        return fail('405');
      }
      if (element === 'cmi.core.lesson_status' && !LESSON_STATUS[String(value).toLowerCase()]) return fail('405');
      if (element === 'cmi.core.session_time' && !/^\d+:\d{1,2}:\d{1,2}(\.\d{1,2})?$/.test(String(value))) return fail('405');
      if (/^cmi\.core\.score\.(raw|min|max)$/.test(element) && value !== '' && !Number.isFinite(Number(value))) return fail('405');
      put(element, element === 'cmi.core.lesson_status' || element === 'cmi.core.exit' ? String(value).toLowerCase() : value);
      dirty = true;
      return ok('true');
    },
    LMSGetLastError: function () { return lastError; },
    LMSGetErrorString: function (code) { return ERRORS[String(code)] || ''; },
    LMSGetDiagnostic: function (code) { return ERRORS[String(code == null || code === '' ? lastError : code)] || ''; }
  };

  window.API = api;

  function showError(message) {
    var status = document.getElementById('status');
    status.className = '';
    status.replaceChildren();
    var paragraph = document.createElement('p');
    paragraph.textContent = message;
    status.appendChild(paragraph);
  }

  var courseSeen = false;
  var contentSeen = false;
  var lastCourseUrl = '';
  var skippingBlank = false;
  var blankTries = 0;
  var historyWatch = false;

  function frameHref(frame) {
    try {
      if (!frame || !frame.contentWindow) return '';
      return frame.contentWindow.location.href;
    } catch (error) {
      return null;
    }
  }

  function isBlankDocument(href) {
    if (!href) return false;
    if (href.indexOf('about:blank') === 0) return true;
    return /(?:^|\/)blank\.html(?:$|[?#])/.test(href);
  }

  /** Back restores blank.html without a load event. Leave that document instead of staying on it. */
  function leaveBlank() {
    if (skippingBlank || blankTries > 4) return;
    blankTries += 1;
    skippingBlank = true;
    history.back();
    setTimeout(function () { skippingBlank = false; }, 250);
  }

  function watchCourseHistory() {
    if (historyWatch) return;
    historyWatch = true;
    setInterval(function () {
      var frame = document.getElementById('course');
      if (!frame) return;
      var courseHref = frameHref(frame);
      if (isBlankDocument(courseHref)) {
        if (courseSeen) leaveBlank();
        return;
      }
      if (courseHref) courseSeen = true;
      var doc = null;
      try { doc = frame.contentDocument; } catch (error) { return; }
      var inner = doc && doc.getElementById('content-frame');
      if (!inner) return;
      var href = frameHref(inner);
      if (!isBlankDocument(href)) {
        if (href) {
          contentSeen = true;
          lastCourseUrl = href;
          blankTries = 0;
        }
        return;
      }
      if (!contentSeen) return;
      if (blankTries > 4 && lastCourseUrl) {
        try { inner.contentWindow.location.replace(lastCourseUrl); } catch (error) { /* keep the shell */ }
        return;
      }
      leaveBlank();
    }, 200);
  }

  function openCourse(frame, url) {
    watchCourseHistory();
    frame.className = 'ready';
    document.getElementById('status').className = 'hidden';
    try {
      frame.contentWindow.location.replace(url);
    } catch (error) {
      frame.src = url;
    }
  }

  function start() {
    if (!accessCode || !packageBase) {
      showError('The enrollment code or the course path is missing.');
      return;
    }
    post('initialize', false).then(function (state) {
      seed(state);
      initialized = true;
      var base = new URL(packageBase, location.href);
      if (!base.pathname.endsWith('/')) base.pathname += '/';
      var target = new URL(state.launchPath, base);
      if (target.origin !== location.origin) {
        showError('The course must be served from the same site as the player.');
        return;
      }
      openCourse(document.getElementById('course'), target.href);
    }).catch(function (error) {
      showError(error.message || 'The course could not be opened.');
    });
  }

  window.addEventListener('pagehide', function () {
    if (!initialized || finished || !dirty) return;
    try {
      fetch(runtime + '/commit', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
        body: JSON.stringify(payload()),
        keepalive: true
      });
    } catch (error) { /* the browser is leaving */ }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
