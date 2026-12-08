# SCORM runtime

Code Engine function that stores what a SCORM 1.2 course commits. The player (`public/`) is served from the same origin as the package, exposes `window.API`, and calls this runtime only when the session opens, on each `LMSCommit`, and when the course closes.

The secret is `campus.enrollment.access_code`. It is not the user session JWT: the same value is used by the enrollment link and by the player hash.

## Routes

`POST`, JSON body. The player sends `text/plain` so the synchronous `LMSCommit` stays a simple cross-origin request.

| Route | What it does |
|---|---|
| `/scorm-runtime/initialize` | Opens the session, creates the current attempt when there is none, and returns the stored CMI |
| `/scorm-runtime/commit` | Updates the attempt, the interactions, and the enrollment progress |
| `/scorm-runtime/finish` | Same as commit; the player then stops accepting calls from the course |
| `/scorm-runtime/health` | `GET` or `POST`, no database |

The code travels in the body (`accessCode`) or in the `X-Enrollment-Code` header.

On each commit, `cmi.core.session_time` is added to the total captured when the session opened. A later commit in the same session replaces that slice. The base is kept in `scorm_attempt.cmi_extra` as `_sessionTotalBase` (seconds) and is not returned to the course.

A Rise `cmi.suspend_data` blob (`{ "v": 2, "d": [...] }`) is turned into `enrollment_activity.progress_percentage`: the average of each lesson's `p` (absent lessons count as 0) divided by `scorm_package.trackable_lesson_count` of the package the attempt was opened with. An unrecognized blob leaves the stored percentage as it was and does not fail the commit. An approved activity (`COMPLETED` and `is_passed` not false) is stored as 100. The course percentage is the average, over the required activities, of 1 when the activity is approved and of that percentage otherwise.

## Local

```powershell
cd crmc-campus-scorm-function
copy .env.example .env
npm install
npm test
npm start
```

In `.env`, `DATABASE_URL` points at the same database as the API. `COURSE_ROOT` is the package folder (by default `Referencias/scorm-course`), served at `/course/`.

With an enrollment `access_code`:

```
http://localhost:8090/player.html#code=ACCESS_CODE&package=/course/
```

The reference course starts at `scormdriver/indexAPI.html`. When the function is on another origin, the hash also carries `runtime=https://the-function` (no trailing slash).

## Code Engine

The entry point is `main` in `main.js` (Node.js 22 or 24). The platform passes the route in `__ce_path`; one function handles all three operations. `DATABASE_URL` is the database secret. `CORS_ORIGIN` may stay empty (`*`) because the code is not sent in a cookie.
