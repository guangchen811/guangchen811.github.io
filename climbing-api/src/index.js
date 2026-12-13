// Climbing With Me API: a Cloudflare Worker with a D1 database.
//
// The static pages on GitHub Pages call this API for everything that saves data
// or sends email. Subscriber emails live only in D1, never in the repository.

import {
  HttpError,
  addDays,
  berlinNow,
  email as parseEmail,
  escapeHtml,
  httpUrl,
  localDateTime,
  nowIso,
  randomToken,
  signToken,
  text,
  verifyToken,
} from './util.js';
import {
  adminLoginEmail,
  cancelledEmail,
  changedEmail,
  confirmEmail,
  newSessionEmail,
  reminderEmail,
  sendMany,
  sendOne,
} from './emails.js';

const ADMIN_TOKEN_DAYS = 30;
const LOGIN_LINK_MINUTES = 15;
const CONFIRM_RESEND_MINUTES = 10;
const REMINDER_HOUR = 18; // Berlin time, the evening before

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    try {
      const res = await route(request, env);
      for (const [k, v] of Object.entries(cors)) res.headers.set(k, v);
      return res;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      const message = status === 500 ? 'Something went wrong on our side.' : err.message;
      return json({ error: message }, status, cors);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(sendDueReminders(env, new Date(event.scheduledTime || Date.now())));
  },
};

// ---- Routing ------------------------------------------------------------------

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (path === '/api/health' && method === 'GET') return health(env);
  if (path === '/api/unsubscribe') return oneClickUnsubscribe(request, env, url);

  if (method === 'POST' && path.startsWith('/api/') && !path.startsWith('/api/admin/')) {
    const body = await readJson(request);
    switch (path) {
      case '/api/subscribe':
        return json(await subscribe(env, body));
      case '/api/confirm':
        return json(await confirm(env, body));
      case '/api/me':
        return json(await me(env, body));
      case '/api/session':
        return json(await viewSession(env, body));
      case '/api/answer':
        return json(await answer(env, body));
      case '/api/manage':
        return json(await manage(env, body));
    }
  }

  if (path === '/api/admin/login' && method === 'POST') return json(await adminLogin(env, await readJson(request)));
  if (path === '/api/admin/exchange' && method === 'POST') return json(await adminExchange(env, await readJson(request)));

  if (path.startsWith('/api/admin/')) {
    await requireAdmin(request, env);
    const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(request);
    const parts = path.split('/').slice(3); // after /api/admin
    const [resource, id, action] = parts;
    if (resource === 'sessions') {
      if (!id && method === 'GET') return json(await adminListSessions(env));
      if (!id && method === 'POST') return json(await adminCreateSession(env, body));
      const sid = toId(id);
      if (!action && method === 'GET') return json(await adminGetSession(env, sid));
      if (!action && method === 'PUT') return json(await adminUpdateSession(env, sid, body));
      if (action === 'cancel' && method === 'POST') return json(await adminCancelSession(env, sid, body));
      if (action === 'notify' && method === 'POST') return json(await notifyNewSession(env, sid));
      if (action === 'remind' && method === 'POST') return json(await sendReminder(env, sid));
    }
    if (resource === 'subscribers') {
      if (!id && method === 'GET') return json(await adminListSubscribers(env));
      if (id && method === 'DELETE') return json(await deleteSubscriber(env, toId(id)));
    }
    if (resource === 'invite') {
      if (method === 'GET') return json(await getInvite(env, false));
      if (method === 'POST') return json(await getInvite(env, true));
    }
  }

  throw new HttpError(404, 'Not found');
}

// ---- Helpers ------------------------------------------------------------------

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = (env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!origin || !allowed.includes(origin)) return { Vary: 'Origin' };
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

async function readJson(request) {
  const type = request.headers.get('Content-Type') || '';
  if (!type.includes('application/json')) throw new HttpError(415, 'Send JSON');
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return body;
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

function toId(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
}

function health(env) {
  return json({
    ok: true,
    configured: {
      database: Boolean(env.DB),
      resend: Boolean(env.RESEND_API_KEY),
      sessionSecret: Boolean(env.SESSION_SECRET),
      adminEmail: Boolean(env.ADMIN_EMAIL),
      mailFrom: Boolean(env.MAIL_FROM),
    },
  });
}

async function subscriberByToken(env, token, { allow = ['active', 'paused'] } = {}) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 100) {
    throw new HttpError(404, "This link isn't valid anymore.");
  }
  const sub = await env.DB.prepare('SELECT * FROM subscribers WHERE token = ?').bind(token).first();
  if (!sub) throw new HttpError(404, "This link isn't valid anymore.");
  if (!allow.includes(sub.status)) {
    throw new HttpError(403, sub.status === 'pending' ? 'Please confirm your email first.' : "You're unsubscribed.");
  }
  return sub;
}

async function getSession(env, id) {
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!s) throw new HttpError(404, 'Session not found');
  return s;
}

async function countIn(env, sessionId) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM responses WHERE session_id = ? AND answer = 'in'")
    .bind(sessionId)
    .first();
  return row.n;
}

async function goingNames(env, sessionId) {
  const { results } = await env.DB.prepare(
    `SELECT s.first_name FROM responses r JOIN subscribers s ON s.id = r.subscriber_id
     WHERE r.session_id = ? AND r.answer = 'in' ORDER BY r.updated_at`,
  )
    .bind(sessionId)
    .all();
  return results.map((r) => r.first_name);
}

function withSpots(session, inCount) {
  return {
    ...session,
    going_count: inCount,
    spots_left: session.capacity ? Math.max(0, session.capacity - inCount) : null,
  };
}

/** What a friend may see of a session: no emails, no internal timestamps. */
function publicSession(s) {
  return {
    id: s.id,
    starts_at: s.starts_at,
    ends_at: s.ends_at,
    kind: s.kind,
    place_name: s.place_name,
    address: s.address,
    map_url: s.map_url,
    meeting_point: s.meeting_point,
    discipline: s.discipline,
    capacity: s.capacity,
    notes: s.notes,
    status: s.status,
    cancel_reason: s.cancel_reason,
    going_count: s.going_count,
    spots_left: s.spots_left,
  };
}

async function logSent(env, sent, sessionId, type) {
  if (!sent.length) return;
  const at = nowIso();
  const stmt = env.DB.prepare(
    'INSERT INTO email_log (subscriber_id, session_id, type, sent_at, provider_message_id) VALUES (?, ?, ?, ?, ?)',
  );
  await env.DB.batch(sent.map(({ sub, id }) => stmt.bind(sub.id, sessionId, type, at, id)));
}

// ---- Friends: subscribe, confirm, answer, manage ----------------------------------

async function subscribe(env, body) {
  const invite = await env.DB.prepare("SELECT value FROM settings WHERE key = 'invite_code'").first();
  if (!invite || typeof body.invite !== 'string' || body.invite !== invite.value) {
    throw new HttpError(403, "This invite link isn't valid. Ask Hao for a new one.");
  }
  const firstName = text(body.first_name, 'First name', 40, { required: true });
  const address = parseEmail(body.email);
  if (body.consent !== true) throw new HttpError(400, 'Please tick the box to agree to the emails.');

  const now = nowIso();
  let sub = await env.DB.prepare('SELECT * FROM subscribers WHERE email = ?').bind(address).first();

  // Same answer whatever the state, so the form never reveals who is subscribed.
  const done = { ok: true, message: 'Check your inbox for a confirmation email.' };

  if (sub && (sub.status === 'active' || sub.status === 'paused')) return done;

  if (!sub) {
    const token = randomToken();
    await env.DB.prepare(
      `INSERT INTO subscribers (first_name, email, status, token, consented_at, created_at)
       VALUES (?, ?, 'pending', ?, ?, ?)`,
    )
      .bind(firstName, address, token, now, now)
      .run();
    sub = await env.DB.prepare('SELECT * FROM subscribers WHERE token = ?').bind(token).first();
  } else {
    const last = await env.DB.prepare(
      "SELECT MAX(sent_at) AS at FROM email_log WHERE subscriber_id = ? AND type = 'confirm'",
    )
      .bind(sub.id)
      .first();
    if (last?.at && Date.now() - Date.parse(last.at) < CONFIRM_RESEND_MINUTES * 60_000) return done;
    await env.DB.prepare(
      "UPDATE subscribers SET first_name = ?, status = 'pending', consented_at = ? WHERE id = ?",
    )
      .bind(firstName, now, sub.id)
      .run();
    sub = { ...sub, first_name: firstName, status: 'pending' };
  }

  try {
    const id = await sendOne(env, sub.email, confirmEmail(env, sub));
    await logSent(env, [{ sub, id }], null, 'confirm');
  } catch (err) {
    console.error(err);
    throw new HttpError(502, "We couldn't send the confirmation email. Please try again later.");
  }
  return done;
}

async function confirm(env, body) {
  const sub = await subscriberByToken(env, body.token, { allow: ['pending', 'active', 'paused', 'unsubscribed'] });
  if (sub.status === 'pending' || sub.status === 'unsubscribed') {
    await env.DB.prepare("UPDATE subscribers SET status = 'active', confirmed_at = ? WHERE id = ?")
      .bind(nowIso(), sub.id)
      .run();
  }
  return { ok: true, first_name: sub.first_name };
}

async function me(env, body) {
  const sub = await subscriberByToken(env, body.token, { allow: ['active', 'paused', 'unsubscribed'] });
  const today = berlinNow().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT s.*, r.answer AS my_answer,
       (SELECT COUNT(*) FROM responses x WHERE x.session_id = s.id AND x.answer = 'in') AS going_count
     FROM sessions s
     LEFT JOIN responses r ON r.session_id = s.id AND r.subscriber_id = ?
     WHERE s.starts_at >= ? ORDER BY s.starts_at LIMIT 20`,
  )
    .bind(sub.id, today)
    .all();
  return {
    first_name: sub.first_name,
    status: sub.status,
    sessions: results.map((s) => ({ ...publicSession(withSpots(s, s.going_count)), my_answer: s.my_answer || null })),
  };
}

async function viewSession(env, body) {
  const sub = await subscriberByToken(env, body.token);
  const s = await getSession(env, toId(body.session_id));
  return sessionForFriend(env, sub, s);
}

async function sessionForFriend(env, sub, s) {
  const mine = await env.DB.prepare('SELECT answer, note FROM responses WHERE session_id = ? AND subscriber_id = ?')
    .bind(s.id, sub.id)
    .first();
  const names = await goingNames(env, s.id);
  const answer = mine?.answer || null;
  return {
    first_name: sub.first_name,
    session: publicSession(withSpots(s, names.length)),
    my_answer: answer,
    my_note: mine?.note || null,
    // Decision: first names of who's coming are shown only to people who said In.
    going: answer === 'in' ? names : null,
    is_past: s.starts_at < berlinNow(),
  };
}

async function answer(env, body) {
  const sub = await subscriberByToken(env, body.token);
  const s = await getSession(env, toId(body.session_id));
  if (body.answer !== 'in' && body.answer !== 'out') throw new HttpError(400, 'Answer must be in or out');
  if (s.status !== 'scheduled') throw new HttpError(409, 'This session was cancelled.');
  if (s.starts_at < berlinNow()) throw new HttpError(409, 'This session has already started.');

  const current = await env.DB.prepare('SELECT answer, note FROM responses WHERE session_id = ? AND subscriber_id = ?')
    .bind(s.id, sub.id)
    .first();
  const note = body.note === undefined ? current?.note || null : text(body.note, 'Note', 200);

  if (body.answer === 'in' && current?.answer !== 'in' && s.capacity) {
    if ((await countIn(env, s.id)) >= s.capacity) throw new HttpError(409, 'Sorry, this session is full.');
  }

  await env.DB.prepare(
    `INSERT INTO responses (session_id, subscriber_id, answer, note, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (session_id, subscriber_id) DO UPDATE SET answer = excluded.answer, note = excluded.note, updated_at = excluded.updated_at`,
  )
    .bind(s.id, sub.id, body.answer, note, nowIso())
    .run();

  return sessionForFriend(env, sub, s);
}

async function manage(env, body) {
  const sub = await subscriberByToken(env, body.token, { allow: ['active', 'paused', 'unsubscribed'] });
  switch (body.action) {
    case 'get':
      break;
    case 'rename': {
      const name = text(body.first_name, 'First name', 40, { required: true });
      await env.DB.prepare('UPDATE subscribers SET first_name = ? WHERE id = ?').bind(name, sub.id).run();
      sub.first_name = name;
      break;
    }
    case 'pause':
    case 'resume':
    case 'unsubscribe': {
      const status = { pause: 'paused', resume: 'active', unsubscribe: 'unsubscribed' }[body.action];
      await env.DB.prepare('UPDATE subscribers SET status = ? WHERE id = ?').bind(status, sub.id).run();
      sub.status = status;
      break;
    }
    case 'delete':
      await deleteSubscriber(env, sub.id);
      return { ok: true, deleted: true };
    default:
      throw new HttpError(400, 'Unknown action');
  }
  return { ok: true, first_name: sub.first_name, status: sub.status };
}

async function deleteSubscriber(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM responses WHERE subscriber_id = ?').bind(id),
    env.DB.prepare('DELETE FROM email_log WHERE subscriber_id = ?').bind(id),
    env.DB.prepare('DELETE FROM subscribers WHERE id = ?').bind(id),
  ]);
  return { ok: true };
}

/** RFC 8058 one-click unsubscribe, used by mail apps' own Unsubscribe button. */
async function oneClickUnsubscribe(request, env, url) {
  const token = url.searchParams.get('t') || '';
  if (request.method === 'POST') {
    if (token) {
      await env.DB.prepare("UPDATE subscribers SET status = 'unsubscribed' WHERE token = ?").bind(token).run();
    }
    return new Response('You are unsubscribed.', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  if (request.method === 'GET') {
    // A GET must not unsubscribe (link scanners open links), so show a button.
    const action = `/api/unsubscribe?t=${encodeURIComponent(token)}`;
    return new Response(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Unsubscribe</title><body style="font-family:system-ui,sans-serif;max-width:420px;margin:48px auto;padding:0 16px">
<h1>Unsubscribe</h1><p>Stop all climbing emails?</p>
<form method="post" action="${escapeHtml(action)}"><button style="padding:10px 18px;font-size:16px">Unsubscribe</button></form></body>`,
      { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
    );
  }
  throw new HttpError(405, 'Method not allowed');
}

// ---- Admin sign-in ------------------------------------------------------------------

async function adminLogin(env, body) {
  const done = { ok: true, message: 'If that is the admin address, a sign-in link is on its way.' };
  let address;
  try {
    address = parseEmail(body.email);
  } catch {
    return done;
  }
  if (!env.ADMIN_EMAIL || address !== env.ADMIN_EMAIL.trim().toLowerCase()) return done;

  const last = await env.DB.prepare('SELECT MAX(created_at) AS at FROM admin_logins').first();
  if (last?.at && Date.now() - Date.parse(last.at) < 60_000) return done;

  const nonce = randomToken();
  const now = new Date();
  await env.DB.prepare('INSERT INTO admin_logins (nonce, created_at, expires_at) VALUES (?, ?, ?)')
    .bind(nonce, now.toISOString(), new Date(now.getTime() + LOGIN_LINK_MINUTES * 60_000).toISOString())
    .run();
  await sendOne(env, address, adminLoginEmail(env, nonce));
  return done;
}

async function adminExchange(env, body) {
  if (!env.SESSION_SECRET) throw new HttpError(500, 'SESSION_SECRET is not set');
  const nonce = typeof body.nonce === 'string' ? body.nonce : '';
  const row = await env.DB.prepare('SELECT * FROM admin_logins WHERE nonce = ?').bind(nonce).first();
  if (!row || row.used_at || Date.parse(row.expires_at) < Date.now()) {
    throw new HttpError(401, 'This sign-in link has expired or was already used. Ask for a new one.');
  }
  await env.DB.prepare('UPDATE admin_logins SET used_at = ? WHERE nonce = ?').bind(nowIso(), nonce).run();
  const token = await signToken(env.SESSION_SECRET, {
    sub: 'admin',
    exp: Date.now() + ADMIN_TOKEN_DAYS * 86_400_000,
  });
  return { ok: true, token };
}

async function requireAdmin(request, env) {
  if (!env.SESSION_SECRET) throw new HttpError(500, 'SESSION_SECRET is not set');
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = await verifyToken(env.SESSION_SECRET, token);
  if (!payload || payload.sub !== 'admin') throw new HttpError(401, 'Please sign in again.');
}

// ---- Admin: sessions --------------------------------------------------------------------

const SESSION_FIELDS = [
  'starts_at',
  'ends_at',
  'kind',
  'place_name',
  'address',
  'map_url',
  'meeting_point',
  'discipline',
  'capacity',
  'notes',
];
const NOTIFY_ON_CHANGE = ['starts_at', 'ends_at', 'place_name', 'address', 'meeting_point', 'discipline', 'notes', 'capacity'];

function readSessionFields(input) {
  const s = input && typeof input === 'object' ? input : {};
  const kind = s.kind === 'outdoor' ? 'outdoor' : 'gym';
  let capacity = null;
  if (s.capacity !== undefined && s.capacity !== null && s.capacity !== '') {
    capacity = Number(s.capacity);
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 500) {
      throw new HttpError(400, 'Spot limit must be a whole number, or empty for no limit');
    }
  }
  const fields = {
    starts_at: localDateTime(s.starts_at, 'Start', { required: true }),
    ends_at: localDateTime(s.ends_at, 'End'),
    kind,
    place_name: text(s.place_name, 'Gym or crag', 120, { required: true }),
    address: text(s.address, 'Address', 200),
    map_url: httpUrl(s.map_url, 'Map link'),
    meeting_point: text(s.meeting_point, 'Meeting point', 200),
    discipline: text(s.discipline, 'Discipline', 60),
    capacity,
    notes: text(s.notes, 'Notes', 1000),
  };
  if (fields.ends_at && fields.ends_at <= fields.starts_at) throw new HttpError(400, 'End must be after start');
  return fields;
}

async function adminListSessions(env) {
  const today = berlinNow().slice(0, 10);
  const query = (where, order, limit) =>
    env.DB.prepare(
      `SELECT s.*,
         (SELECT COUNT(*) FROM responses r WHERE r.session_id = s.id AND r.answer = 'in') AS in_count,
         (SELECT COUNT(*) FROM responses r WHERE r.session_id = s.id AND r.answer = 'out') AS out_count,
         (SELECT COUNT(DISTINCT l.subscriber_id) FROM email_log l WHERE l.session_id = s.id AND l.type = 'new') AS notified_count,
         (SELECT COUNT(*) FROM responses r WHERE r.session_id = s.id AND r.subscriber_id IN
            (SELECT l.subscriber_id FROM email_log l WHERE l.session_id = s.id AND l.type = 'new')) AS answered_notified
       FROM sessions s WHERE ${where} ORDER BY s.starts_at ${order} LIMIT ${limit}`,
    )
      .bind(today)
      .all();
  const shape = (rows) =>
    rows.results.map((s) => ({
      ...s,
      no_answer_count: Math.max(0, s.notified_count - s.answered_notified),
    }));
  const [upcoming, past] = await Promise.all([
    query('s.starts_at >= ?', 'ASC', 50),
    query('s.starts_at < ?', 'DESC', 20),
  ]);
  return { upcoming: shape(upcoming), past: shape(past) };
}

async function adminGetSession(env, id) {
  const s = await getSession(env, id);
  const { results: responses } = await env.DB.prepare(
    `SELECT sub.id AS subscriber_id, sub.first_name, r.answer, r.note, r.updated_at
     FROM responses r JOIN subscribers sub ON sub.id = r.subscriber_id
     WHERE r.session_id = ? ORDER BY r.answer, r.updated_at`,
  )
    .bind(id)
    .all();
  const { results: noAnswer } = await env.DB.prepare(
    `SELECT DISTINCT sub.id AS subscriber_id, sub.first_name FROM email_log l
     JOIN subscribers sub ON sub.id = l.subscriber_id
     WHERE l.session_id = ? AND l.type = 'new'
       AND sub.id NOT IN (SELECT subscriber_id FROM responses WHERE session_id = ?)
     ORDER BY sub.first_name`,
  )
    .bind(id, id)
    .all();
  const { results: emails } = await env.DB.prepare(
    `SELECT type, COUNT(*) AS count, MAX(sent_at) AS last_sent_at FROM email_log
     WHERE session_id = ? GROUP BY type`,
  )
    .bind(id)
    .all();
  const inCount = responses.filter((r) => r.answer === 'in').length;
  return { session: withSpots(s, inCount), responses, no_answer: noAnswer, emails };
}

async function adminCreateSession(env, body) {
  const f = readSessionFields(body.session);
  const now = nowIso();
  const res = await env.DB.prepare(
    `INSERT INTO sessions (${SESSION_FIELDS.join(', ')}, status, created_at, updated_at)
     VALUES (${SESSION_FIELDS.map(() => '?').join(', ')}, 'scheduled', ?, ?)`,
  )
    .bind(...SESSION_FIELDS.map((k) => f[k]), now, now)
    .run();
  const id = res.meta.last_row_id;
  let notified = null;
  if (body.notify) notified = await notifyNewSession(env, id);
  return { ok: true, id, notified };
}

async function adminUpdateSession(env, id, body) {
  const before = await getSession(env, id);
  if (before.status === 'cancelled') throw new HttpError(409, 'This session is cancelled.');
  const f = readSessionFields(body.session);
  const changes = NOTIFY_ON_CHANGE.filter((k) => (before[k] ?? null) !== (f[k] ?? null)).map((k) => ({
    field: k,
    before: before[k] ?? null,
    after: f[k] ?? null,
  }));
  await env.DB.prepare(
    `UPDATE sessions SET ${SESSION_FIELDS.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`,
  )
    .bind(...SESSION_FIELDS.map((k) => f[k]), nowIso(), id)
    .run();
  // A changed date means tomorrow's reminder should go out again.
  if (before.starts_at.slice(0, 10) !== f.starts_at.slice(0, 10)) {
    await env.DB.prepare('UPDATE sessions SET reminded_at = NULL WHERE id = ?').bind(id).run();
  }

  let sent = 0;
  if (body.notify && changes.length && before.notified_at) {
    const after = await getSession(env, id);
    const recipients = await notifiedNotOut(env, id);
    const session = withSpots(after, await countIn(env, id));
    const done = await sendMany(
      env,
      recipients.map((sub) => ({ sub, mail: changedEmail(env, sub, session, changes) })),
    );
    await logSent(env, done, id, 'changed');
    sent = done.length;
  }
  return { ok: true, changes, sent };
}

async function adminCancelSession(env, id, body) {
  const s = await getSession(env, id);
  if (s.status === 'cancelled') return { ok: true, sent: 0 };
  const reason = text(body.reason, 'Reason', 300);
  await env.DB.prepare("UPDATE sessions SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE id = ?")
    .bind(reason, nowIso(), id)
    .run();
  let sent = 0;
  if (body.notify !== false && s.notified_at) {
    const recipients = await notifiedNotOut(env, id);
    const session = { ...s, cancel_reason: reason };
    const done = await sendMany(env, recipients.map((sub) => ({ sub, mail: cancelledEmail(env, sub, session) })));
    await logSent(env, done, id, 'cancelled');
    sent = done.length;
  }
  return { ok: true, sent };
}

/** Active friends who got the session email and haven't said Out. */
async function notifiedNotOut(env, sessionId) {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT sub.* FROM email_log l JOIN subscribers sub ON sub.id = l.subscriber_id
     WHERE l.session_id = ? AND l.type = 'new' AND sub.status = 'active'
       AND sub.id NOT IN (SELECT subscriber_id FROM responses WHERE session_id = ? AND answer = 'out')`,
  )
    .bind(sessionId, sessionId)
    .all();
  return results;
}

/** Send the new-session email to every active friend who hasn't had it yet. */
async function notifyNewSession(env, id) {
  const s = await getSession(env, id);
  if (s.status !== 'scheduled') throw new HttpError(409, 'This session is cancelled.');
  const { results: recipients } = await env.DB.prepare(
    `SELECT * FROM subscribers WHERE status = 'active'
       AND id NOT IN (SELECT subscriber_id FROM email_log WHERE session_id = ? AND type = 'new')`,
  )
    .bind(id)
    .all();
  const session = withSpots(s, await countIn(env, id));
  const done = await sendMany(env, recipients.map((sub) => ({ sub, mail: newSessionEmail(env, sub, session) })));
  await logSent(env, done, id, 'new');
  await env.DB.prepare('UPDATE sessions SET notified_at = COALESCE(notified_at, ?) WHERE id = ?')
    .bind(nowIso(), id)
    .run();
  return { ok: true, sent: done.length };
}

/** Reminder to everyone who said In and hasn't had one for this session yet. */
async function sendReminder(env, id) {
  const s = await getSession(env, id);
  if (s.status !== 'scheduled') throw new HttpError(409, 'This session is cancelled.');
  const { results: recipients } = await env.DB.prepare(
    `SELECT sub.* FROM responses r JOIN subscribers sub ON sub.id = r.subscriber_id
     WHERE r.session_id = ? AND r.answer = 'in' AND sub.status IN ('active', 'paused')
       AND sub.id NOT IN (SELECT subscriber_id FROM email_log
                          WHERE session_id = ? AND type = 'reminder' AND sent_at >= ?)`,
  )
    .bind(id, id, s.updated_at)
    .all();
  const names = await goingNames(env, id);
  const session = withSpots(s, names.length);
  const done = await sendMany(env, recipients.map((sub) => ({ sub, mail: reminderEmail(env, sub, session, names) })));
  await logSent(env, done, id, 'reminder');
  await env.DB.prepare('UPDATE sessions SET reminded_at = ? WHERE id = ?').bind(nowIso(), id).run();
  return { ok: true, sent: done.length };
}

/** Cron: from 18:00 Berlin, remind people who said In for sessions tomorrow. */
export async function sendDueReminders(env, now = new Date()) {
  const local = berlinNow(now);
  if (Number(local.slice(11, 13)) < REMINDER_HOUR) return { sent: 0, sessions: 0 };
  const tomorrow = addDays(local.slice(0, 10), 1);
  const { results } = await env.DB.prepare(
    `SELECT id FROM sessions WHERE status = 'scheduled' AND reminded_at IS NULL
       AND starts_at >= ? AND starts_at < ?`,
  )
    .bind(`${tomorrow}T00:00`, `${addDays(tomorrow, 1)}T00:00`)
    .all();
  let sent = 0;
  for (const { id } of results) {
    try {
      sent += (await sendReminder(env, id)).sent;
    } catch (err) {
      console.error(`Reminder for session ${id} failed`, err);
    }
  }
  return { sent, sessions: results.length };
}

// ---- Admin: subscribers and invite ------------------------------------------------------

async function adminListSubscribers(env) {
  const { results } = await env.DB.prepare(
    'SELECT id, first_name, email, status, created_at, confirmed_at FROM subscribers ORDER BY status, first_name',
  ).all();
  return { subscribers: results };
}

async function getInvite(env, rotate) {
  let row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'invite_code'").first();
  if (!row || rotate) {
    const code = randomToken(12);
    await env.DB.prepare(
      "INSERT INTO settings (key, value) VALUES ('invite_code', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    )
      .bind(code)
      .run();
    row = { value: code };
  }
  return {
    code: row.value,
    url: `${env.SITE_URL.replace(/\/$/, '')}/subscribe/#invite=${encodeURIComponent(row.value)}`,
  };
}
