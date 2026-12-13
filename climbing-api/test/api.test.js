import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import worker, { sendDueReminders } from '../src/index.js';
import { addDays, berlinNow } from '../src/util.js';
import { FakeD1 } from './fake-d1.js';

const here = dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'https://hchen.io';
const ADMIN = 'organizer@example.com';

let env;
let outbox; // every email "sent" through the mocked Resend API
const realFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const list = Array.isArray(body) ? body : [body];
    for (const m of list) outbox.push({ ...m, endpoint: String(url) });
    const ids = list.map(() => ({ id: `msg_${outbox.length}_${Math.random().toString(36).slice(2, 8)}` }));
    return new Response(JSON.stringify(Array.isArray(body) ? { data: ids } : ids[0]), { status: 200 });
  };
});
after(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  outbox = [];
  env = {
    DB: new FakeD1(join(here, '..', 'migrations')),
    SITE_URL: 'https://hchen.io/climbing',
    API_URL: 'https://climbing-api.test.workers.dev',
    ALLOWED_ORIGINS: ORIGIN,
    MAIL_FROM: 'Climbing <climbing@example.com>',
    ORGANIZER_NAME: 'Hao',
    RESEND_API_KEY: 're_test',
    SESSION_SECRET: 'test-secret-that-is-long-enough',
    ADMIN_EMAIL: ADMIN,
  };
});

async function call(method, path, body, headers = {}) {
  const init = { method, headers: { Origin: ORIGIN, ...headers } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['Content-Type'] = 'application/json';
  }
  const res = await worker.fetch(new Request(`https://api.test${path}`, init), env, { waitUntil() {} });
  const type = res.headers.get('Content-Type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

function fromHash(link, key) {
  const hash = new URL(link).hash.slice(1);
  return new URLSearchParams(hash).get(key);
}

function linkIn(mail, prefix) {
  const m = mail.text.match(new RegExp(`${prefix}: (\\S+)`));
  assert.ok(m, `no "${prefix}" link in: ${mail.text}`);
  return m[1];
}

async function signIn() {
  await call('POST', '/api/admin/login', { email: ADMIN });
  const mail = outbox.findLast((m) => m.subject.startsWith('Sign in'));
  const nonce = fromHash(mail.text.match(/https:\S+/)[0], 'login');
  const { data } = await call('POST', '/api/admin/exchange', { nonce });
  return { Authorization: `Bearer ${data.token}` };
}

async function subscribeAndConfirm(auth, firstName, address) {
  const { data: invite } = await call('GET', '/api/admin/invite', undefined, auth);
  const res = await call('POST', '/api/subscribe', {
    invite: fromHash(invite.url, 'invite'),
    first_name: firstName,
    email: address,
    consent: true,
  });
  assert.equal(res.status, 200);
  const mail = outbox.findLast((m) => m.to[0] === address && m.subject.startsWith('Confirm'));
  const token = fromHash(linkIn(mail, 'Confirm'), 'confirm');
  const confirmed = await call('POST', '/api/confirm', { token });
  assert.equal(confirmed.status, 200);
  return token;
}

function futureDay(n) {
  return addDays(berlinNow().slice(0, 10), n);
}

/** A Date whose Berlin wall-clock time is `hh:05` on day `ymd`. */
function berlinAt(ymd, hh) {
  const [y, m, d] = ymd.split('-').map(Number);
  for (let utcHour = hh - 3; utcHour <= hh; utcHour++) {
    const t = new Date(Date.UTC(y, m - 1, d, utcHour, 5));
    if (berlinNow(t) === `${ymd}T${String(hh).padStart(2, '0')}:05`) return t;
  }
  throw new Error('could not build Berlin time');
}

describe('admin sign-in', () => {
  test('only the admin address gets a link, and it works once', async () => {
    await call('POST', '/api/admin/login', { email: 'someone@else.com' });
    assert.equal(outbox.length, 0);
    const res = await call('POST', '/api/admin/login', { email: ADMIN.toUpperCase() });
    assert.equal(res.status, 200);
    assert.equal(outbox.length, 1);
    assert.deepEqual(outbox[0].to, [ADMIN]);
    const nonce = fromHash(outbox[0].text.match(/https:\S+/)[0], 'login');
    const first = await call('POST', '/api/admin/exchange', { nonce });
    assert.equal(first.status, 200);
    const second = await call('POST', '/api/admin/exchange', { nonce });
    assert.equal(second.status, 401);
  });

  test('admin routes need a valid token', async () => {
    assert.equal((await call('GET', '/api/admin/sessions')).status, 401);
    assert.equal(
      (await call('GET', '/api/admin/sessions', undefined, { Authorization: 'Bearer forged.token' })).status,
      401,
    );
  });
});

describe('subscribing', () => {
  test('needs the current invite code, and rotating it stops the old one', async () => {
    const auth = await signIn();
    const bad = await call('POST', '/api/subscribe', { invite: 'nope', first_name: 'Ana', email: 'a@x.de', consent: true });
    assert.equal(bad.status, 403);

    const { data: old } = await call('GET', '/api/admin/invite', undefined, auth);
    await call('POST', '/api/admin/invite', {}, auth);
    const res = await call('POST', '/api/subscribe', {
      invite: old.code,
      first_name: 'Ana',
      email: 'a@x.de',
      consent: true,
    });
    assert.equal(res.status, 403);
  });

  test('double opt-in: pending until Confirm; consent box required', async () => {
    const auth = await signIn();
    const { data: invite } = await call('GET', '/api/admin/invite', undefined, auth);
    const noConsent = await call('POST', '/api/subscribe', {
      invite: invite.code,
      first_name: 'Ana',
      email: 'ana@example.com',
    });
    assert.equal(noConsent.status, 400);

    await call('POST', '/api/subscribe', { invite: invite.code, first_name: 'Ana', email: 'ana@example.com', consent: true });
    let { data } = await call('GET', '/api/admin/subscribers', undefined, auth);
    assert.equal(data.subscribers[0].status, 'pending');

    const mail = outbox.findLast((m) => m.subject.startsWith('Confirm'));
    assert.deepEqual(mail.to, ['ana@example.com']);
    assert.ok(!mail.text.includes('ana@example.com'), 'email address must not appear in links');
    await call('POST', '/api/confirm', { token: fromHash(linkIn(mail, 'Confirm'), 'confirm') });
    ({ data } = await call('GET', '/api/admin/subscribers', undefined, auth));
    assert.equal(data.subscribers[0].status, 'active');
  });

  test('the form gives the same answer for an address that is already subscribed', async () => {
    const auth = await signIn();
    await subscribeAndConfirm(auth, 'Ana', 'ana@example.com');
    const { data: invite } = await call('GET', '/api/admin/invite', undefined, auth);
    const before = outbox.length;
    const again = await call('POST', '/api/subscribe', {
      invite: invite.code,
      first_name: 'Someone',
      email: 'ANA@example.com',
      consent: true,
    });
    assert.equal(again.status, 200);
    assert.equal(outbox.length, before);
  });
});

describe('a session from post to reminder', () => {
  test('full lifecycle', async () => {
    const auth = await signIn();
    const ana = await subscribeAndConfirm(auth, 'Ana', 'ana@example.com');
    const ben = await subscribeAndConfirm(auth, 'Ben <b>', 'ben@example.com');
    const cam = await subscribeAndConfirm(auth, 'Cam', 'cam@example.com');
    // A pending subscriber must not get session emails.
    const { data: invite } = await call('GET', '/api/admin/invite', undefined, auth);
    await call('POST', '/api/subscribe', { invite: invite.code, first_name: 'Pia', email: 'pia@example.com', consent: true });

    const day = futureDay(3);
    outbox = [];
    const created = await call(
      'POST',
      '/api/admin/sessions',
      {
        session: { starts_at: `${day}T10:00`, place_name: 'Boulderhaus', discipline: 'bouldering', capacity: 2 },
        notify: true,
      },
      auth,
    );
    assert.equal(created.status, 200);
    assert.equal(created.data.notified.sent, 3);
    assert.deepEqual(outbox.map((m) => m.to.length), [1, 1, 1], 'one recipient per email');
    assert.deepEqual(outbox.map((m) => m.to[0]).sort(), ['ana@example.com', 'ben@example.com', 'cam@example.com']);
    assert.ok(outbox[0].endpoint.endsWith('/emails/batch'));
    assert.equal(outbox[0].headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
    const benMail = outbox.find((m) => m.to[0] === 'ben@example.com');
    assert.ok(benMail.html.includes('Ben &lt;b&gt;'), 'names are escaped in HTML');
    assert.ok(!benMail.html.includes('Ben <b>'));
    const sid = Number(fromHash(linkIn(benMail, "I'm in"), 's'));
    assert.equal(fromHash(linkIn(benMail, "I'm in"), 'a'), 'in');

    // Notifying again sends nothing new.
    assert.equal((await call('POST', `/api/admin/sessions/${sid}/notify`, {}, auth)).data.sent, 0);

    // Ana says In: she sees who's coming. Ben says Out: he doesn't.
    let r = await call('POST', '/api/answer', { token: ana, session_id: sid, answer: 'in', note: 'bringing chalk' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.going, ['Ana']);
    r = await call('POST', '/api/answer', { token: ben, session_id: sid, answer: 'out' });
    assert.equal(r.data.going, null);
    assert.equal(r.data.session.going_count, 1);
    assert.ok(!JSON.stringify(r.data).includes('@'), 'no email addresses reach friends');

    // Cam says In, filling the 2 spots. Ben changing to In is refused.
    r = await call('POST', '/api/answer', { token: cam, session_id: sid, answer: 'in' });
    assert.deepEqual(r.data.going, ['Ana', 'Cam']);
    r = await call('POST', '/api/answer', { token: ben, session_id: sid, answer: 'in' });
    assert.equal(r.status, 409);

    // Admin overview counts.
    const list = await call('GET', '/api/admin/sessions', undefined, auth);
    const row = list.data.upcoming.find((s) => s.id === sid);
    assert.deepEqual([row.in_count, row.out_count, row.no_answer_count], [2, 1, 0]);

    // Time change: Ben said Out, so only Ana and Cam hear about it.
    outbox = [];
    const upd = await call(
      'PUT',
      `/api/admin/sessions/${sid}`,
      {
        session: { starts_at: `${day}T11:00`, place_name: 'Boulderhaus', discipline: 'bouldering', capacity: 2 },
        notify: true,
      },
      auth,
    );
    assert.equal(upd.data.sent, 2);
    assert.deepEqual(outbox.map((m) => m.to[0]).sort(), ['ana@example.com', 'cam@example.com']);
    assert.match(outbox[0].subject, /^Changed: .* now .*11:00$/);

    // Reminder: nothing before 18:00 the day before; at 18:05 only In people; once.
    const eve = addDays(day, -1);
    outbox = [];
    assert.equal((await sendDueReminders(env, berlinAt(eve, 17))).sent, 0);
    assert.equal((await sendDueReminders(env, berlinAt(eve, 18))).sent, 2);
    assert.deepEqual(outbox.map((m) => m.to[0]).sort(), ['ana@example.com', 'cam@example.com']);
    const anaReminder = outbox.find((m) => m.to[0] === 'ana@example.com');
    assert.match(anaReminder.text, /Also coming: Cam\./);
    assert.equal((await sendDueReminders(env, berlinAt(eve, 19))).sent, 0);

    // Cancel: Ben said Out, so he isn't bothered.
    outbox = [];
    const c = await call('POST', `/api/admin/sessions/${sid}/cancel`, { reason: 'Gym closed.' }, auth);
    assert.equal(c.data.sent, 2);
    assert.ok(outbox.every((m) => m.subject.startsWith('Cancelled:')));
    r = await call('POST', '/api/answer', { token: ana, session_id: sid, answer: 'out' });
    assert.equal(r.status, 409);
  });
});

describe('leaving', () => {
  test('unsubscribe stops emails; mail-app one-click works; GET does not unsubscribe', async () => {
    const auth = await signIn();
    const ana = await subscribeAndConfirm(auth, 'Ana', 'ana@example.com');
    const ben = await subscribeAndConfirm(auth, 'Ben', 'ben@example.com');
    const cam = await subscribeAndConfirm(auth, 'Cam', 'cam@example.com');

    assert.equal((await call('POST', '/api/manage', { token: ana, action: 'unsubscribe' })).data.status, 'unsubscribed');
    assert.equal((await call('POST', '/api/manage', { token: cam, action: 'pause' })).data.status, 'paused');

    const get = await call('GET', `/api/unsubscribe?t=${ben}`);
    assert.equal(get.status, 200);
    assert.match(get.data, /<form method="post"/);
    let { data } = await call('GET', '/api/admin/subscribers', undefined, auth);
    assert.equal(data.subscribers.find((s) => s.first_name === 'Ben').status, 'active');

    const post = await call('POST', `/api/unsubscribe?t=${ben}`);
    assert.equal(post.status, 200);
    ({ data } = await call('GET', '/api/admin/subscribers', undefined, auth));
    assert.equal(data.subscribers.find((s) => s.first_name === 'Ben').status, 'unsubscribed');

    outbox = [];
    const created = await call(
      'POST',
      '/api/admin/sessions',
      { session: { starts_at: `${futureDay(2)}T18:30`, place_name: 'Gym' }, notify: true },
      auth,
    );
    assert.equal(created.data.notified.sent, 0);
    assert.equal(outbox.length, 0);
  });

  test('delete my data removes the person and their answers', async () => {
    const auth = await signIn();
    const ana = await subscribeAndConfirm(auth, 'Ana', 'ana@example.com');
    const { data: s } = await call(
      'POST',
      '/api/admin/sessions',
      { session: { starts_at: `${futureDay(2)}T18:30`, place_name: 'Gym' }, notify: true },
      auth,
    );
    await call('POST', '/api/answer', { token: ana, session_id: s.id, answer: 'in' });
    const del = await call('POST', '/api/manage', { token: ana, action: 'delete' });
    assert.equal(del.data.deleted, true);
    const { data } = await call('GET', '/api/admin/subscribers', undefined, auth);
    assert.equal(data.subscribers.length, 0);
    const detail = await call('GET', `/api/admin/sessions/${s.id}`, undefined, auth);
    assert.equal(detail.data.responses.length, 0);
    assert.equal((await call('POST', '/api/me', { token: ana })).status, 404);
  });
});

describe('browser access', () => {
  test('CORS allows only the configured pages', async () => {
    const ok = await call('GET', '/api/health');
    assert.equal(ok.headers.get('Access-Control-Allow-Origin'), ORIGIN);
    const res = await worker.fetch(
      new Request('https://api.test/api/health', { headers: { Origin: 'https://evil.example' } }),
      env,
      {},
    );
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
  });

  test('invalid input is refused with a readable message', async () => {
    const auth = await signIn();
    const r = await call('POST', '/api/admin/sessions', { session: { starts_at: 'tomorrow', place_name: 'Gym' } }, auth);
    assert.equal(r.status, 400);
    assert.match(r.data.error, /Start must look like/);
    const bad = await call('POST', '/api/session', { token: 'x'.repeat(43), session_id: 1 });
    assert.equal(bad.status, 404);
  });
});
