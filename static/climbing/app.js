// Climbing With Me: the browser side of every page under /climbing/.
//
// Personal tokens travel in the URL fragment (#t=...), which browsers never send
// to any server, so they stay out of logs. Pages call the API for everything
// that reads or saves data.
(function () {
  'use strict';

  const API = (document.querySelector('meta[name="climbing-api"]')?.content || '').replace(/\/$/, '');
  const BASE = (document.querySelector('meta[name="climbing-base"]')?.content || '/climbing/').replace(/\/?$/, '/');
  const VIEW = document.body.dataset.view || 'home';
  const app = document.getElementById('app');
  const ADMIN_KEY = 'climbing-admin-token';

  // ---- Tiny DOM helpers (textContent only, never innerHTML with data) ----------

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function show(...nodes) {
    app.replaceChildren(...nodes.flat().filter(Boolean));
  }

  function notice(message, kind) {
    return h('p', { class: `notice ${kind || ''}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  }

  function hashParams() {
    return new URLSearchParams(location.hash.slice(1));
  }

  function setHash(params) {
    history.replaceState(null, '', `${location.pathname}#${params.toString()}`);
  }

  function page(path, params) {
    return `${BASE}${path}${params ? `#${new URLSearchParams(params).toString()}` : ''}`;
  }

  // ---- API ----------------------------------------------------------------------

  async function api(path, { method = 'POST', body, admin = false } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (admin) headers.Authorization = `Bearer ${localStorage.getItem(ADMIN_KEY) || ''}`;
    let res;
    try {
      res = await fetch(`${API}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      throw Object.assign(new Error("Couldn't reach the server. Check your connection and try again."), { status: 0 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: res.status });
    return data;
  }

  // ---- Formatting ---------------------------------------------------------------------

  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function when(local, short) {
    const [ymd, hm] = local.split('T');
    const [y, m, d] = ymd.split('-').map(Number);
    const wd = DAYS[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    return `${short ? wd.slice(0, 3) : wd} ${d} ${MONTHS[m - 1]}, ${hm}`;
  }

  function mapHref(s) {
    if (s.map_url) return s.map_url;
    const q = [s.place_name, s.address].filter(Boolean).join(', ');
    return `https://www.openstreetmap.org/search?query=${encodeURIComponent(q)}`;
  }

  function facts(s) {
    const rows = [
      ['Where', h('span', {}, s.place_name, s.address ? `, ${s.address}` : '', ' · ', h('a', { href: mapHref(s), rel: 'noopener', target: '_blank' }, 'map'))],
      s.ends_at && ['Until', s.ends_at.split('T')[1]],
      s.meeting_point && ['Meet', s.meeting_point],
      s.discipline && ['Climbing', s.discipline],
      s.spots_left !== null && s.spots_left !== undefined && ['Spots left', String(s.spots_left)],
      s.notes && ['Notes', s.notes],
    ].filter(Boolean);
    return h('dl', { class: 'facts' }, rows.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  }

  // ---- Friend pages -----------------------------------------------------------------------

  function viewHome() {
    show(
      h('h1', {}, 'Climbing With Me'),
      h('p', {}, "This is where Hao posts climbing days for friends. Use the link in one of your emails, or the invite link Hao shared with you."),
    );
  }

  async function viewSubscribe() {
    const p = hashParams();
    const confirmToken = p.get('confirm');
    if (confirmToken) {
      show(notice('Confirming…'));
      try {
        const r = await api('/api/confirm', { body: { token: confirmToken } });
        show(
          h('h1', {}, `You're subscribed, ${r.first_name}`),
          h('p', {}, "You'll get an email whenever Hao posts a climbing day."),
          h('p', {}, h('a', { href: page('upcoming/', { t: confirmToken }) }, 'See upcoming sessions')),
        );
      } catch (err) {
        show(h('h1', {}, 'Confirm'), notice(err.message, 'error'));
      }
      return;
    }

    const invite = p.get('invite');
    if (!invite) {
      show(
        h('h1', {}, 'Subscribe'),
        h('p', {}, "You need Hao's invite link to subscribe. Ask Hao for it."),
      );
      return;
    }

    const status = h('div');
    const form = h(
      'form',
      { class: 'stack' },
      h('label', {}, 'First name', h('input', { name: 'first_name', required: true, maxlength: 40, autocomplete: 'given-name' })),
      h('label', {}, 'Email', h('input', { name: 'email', type: 'email', required: true, maxlength: 254, autocomplete: 'email' })),
      h(
        'label',
        { class: 'check' },
        h('input', { name: 'consent', type: 'checkbox', required: true }),
        " I'd like emails about Hao's climbing days. I can unsubscribe at any time.",
      ),
      h('button', { type: 'submit' }, 'Subscribe'),
      status,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const r = await api('/api/subscribe', {
          body: { invite, first_name: fd.get('first_name'), email: fd.get('email'), consent: fd.get('consent') === 'on' },
        });
        show(h('h1', {}, 'Almost done'), h('p', {}, r.message), h('p', { class: 'muted' }, 'Nothing else is sent until you click Confirm in that email.'));
      } catch (err) {
        status.replaceChildren(notice(err.message, 'error'));
        button.disabled = false;
      }
    });

    show(
      h('h1', {}, "Climb with Hao"),
      h('p', {}, "Get one email when Hao posts a climbing day, and answer In or Out with a single click. No account, no password."),
      form,
      privacyNote(),
    );
  }

  function privacyNote() {
    return h(
      'details',
      { class: 'privacy' },
      h('summary', {}, 'Privacy'),
      h('p', {}, 'Hao runs this page for friends. It stores your first name, your email address, when you agreed to the emails, and your answers to each session.'),
      h('p', {}, 'Only Hao sees your email address. People who said In to a session see the first names of others who said In. Every email has an Unsubscribe link, and the Manage page lets you delete your data.'),
    );
  }

  async function viewSession() {
    const p = hashParams();
    const token = p.get('t');
    const sid = p.get('s');
    const auto = p.get('a');
    if (!token || !sid) {
      show(h('h1', {}, 'Session'), notice('Open this page from the link in your email.', 'error'));
      return;
    }
    show(notice(auto ? 'Saving your answer…' : 'Loading…'));
    let data;
    try {
      if (auto === 'in' || auto === 'out') {
        data = await api('/api/answer', { body: { token, session_id: sid, answer: auto } });
        p.delete('a');
        setHash(p);
        renderSession(token, data, auto === 'in' ? "Great, you're in." : "Got it, you can't make it.");
        return;
      }
    } catch (err) {
      p.delete('a');
      setHash(p);
      try {
        data = await api('/api/session', { body: { token, session_id: sid } });
        renderSession(token, data, err.message, 'error');
      } catch (err2) {
        show(h('h1', {}, 'Session'), notice(err2.message, 'error'));
      }
      return;
    }
    try {
      data = await api('/api/session', { body: { token, session_id: sid } });
      renderSession(token, data);
    } catch (err) {
      show(h('h1', {}, 'Session'), notice(err.message, 'error'));
    }
  }

  function renderSession(token, data, message, kind) {
    const s = data.session;
    const cancelled = s.status === 'cancelled';
    const closed = cancelled || data.is_past;
    const status = h('div', {}, message ? notice(message, kind || 'ok') : null);

    async function save(answer, note) {
      try {
        const r = await api('/api/answer', { body: { token, session_id: s.id, answer, note } });
        renderSession(token, r, answer === 'in' ? "Great, you're in." : "Got it, you can't make it.");
      } catch (err) {
        status.replaceChildren(notice(err.message, 'error'));
      }
    }

    const full = s.spots_left === 0 && data.my_answer !== 'in';
    const answerBlock = closed
      ? null
      : h(
          'div',
          { class: 'answer' },
          h('p', { class: 'muted' }, `Hi ${data.first_name}. ${data.my_answer === 'in' ? "You're in." : data.my_answer === 'out' ? "You said you can't make it." : 'Can you come?'}`),
          h(
            'div',
            { class: 'buttons' },
            h('button', { class: data.my_answer === 'in' ? 'chosen' : '', disabled: full, onclick: () => save('in', noteInput.value) }, full ? 'Full' : "I'm in"),
            h('button', { class: `secondary ${data.my_answer === 'out' ? 'chosen' : ''}`, onclick: () => save('out', noteInput.value) }, "Can't make it"),
          ),
        );

    const noteInput = h('input', { maxlength: 200, value: data.my_note || '', placeholder: 'e.g. bringing my rope', 'aria-label': 'Note for Hao' });
    const noteBlock =
      closed || !data.my_answer
        ? null
        : h(
            'form',
            { class: 'inline', onsubmit: (e) => { e.preventDefault(); save(data.my_answer, noteInput.value); } },
            h('label', {}, 'A short note (optional)', noteInput),
            h('button', { type: 'submit', class: 'secondary' }, 'Save note'),
          );

    const going =
      data.going
        ? h('p', {}, h('strong', {}, 'Coming: '), data.going.join(', '))
        : !closed && s.going_count
          ? h('p', { class: 'muted' }, `${s.going_count} ${s.going_count === 1 ? 'person has' : 'people have'} said In. Say In to see who.`)
          : null;

    show(
      h('h1', {}, when(s.starts_at)),
      cancelled ? notice(`This session was cancelled.${s.cancel_reason ? ` ${s.cancel_reason}` : ''}`, 'error') : null,
      !cancelled && data.is_past ? notice('This session has already started.') : null,
      facts(s),
      answerBlock,
      noteBlock,
      going,
      status,
      h('p', { class: 'links' }, h('a', { href: page('upcoming/', { t: token }) }, 'All upcoming sessions'), ' · ', h('a', { href: page('manage/', { t: token }) }, 'Manage emails')),
    );
  }

  async function viewUpcoming() {
    const token = hashParams().get('t');
    if (!token) {
      show(h('h1', {}, 'Upcoming'), notice('Open this page from the link in your email.', 'error'));
      return;
    }
    show(notice('Loading…'));
    try {
      const data = await api('/api/me', { body: { token } });
      const label = { in: "You're in", out: "Can't make it" };
      const list = data.sessions.length
        ? h(
            'ul',
            { class: 'cards' },
            data.sessions.map((s) =>
              h(
                'li',
                { class: s.status === 'cancelled' ? 'cancelled' : '' },
                h('a', { href: page('session/', { t: token, s: s.id }) }, h('strong', {}, when(s.starts_at, true)), h('span', {}, s.place_name)),
                h('span', { class: `badge ${s.my_answer || ''}` }, s.status === 'cancelled' ? 'Cancelled' : label[s.my_answer] || 'No answer yet'),
              ),
            ),
          )
        : h('p', {}, 'No climbing days are planned right now. You will get an email when Hao posts one.');
      show(
        h('h1', {}, `Upcoming, ${data.first_name}`),
        data.status !== 'active' ? notice(data.status === 'paused' ? 'Your emails are paused.' : "You're unsubscribed, so you won't get emails.") : null,
        list,
        h('p', { class: 'links' }, h('a', { href: page('manage/', { t: token }) }, 'Manage emails')),
      );
    } catch (err) {
      show(h('h1', {}, 'Upcoming'), notice(err.message, 'error'));
    }
  }

  async function viewManage() {
    const p = hashParams();
    const token = p.get('t');
    if (!token) {
      show(h('h1', {}, 'Manage'), notice('Open this page from the link in your email.', 'error'));
      return;
    }
    const act = (action, extra) => api('/api/manage', { body: { token, action, ...extra } });
    let message = null;
    let data;
    try {
      if (p.get('unsubscribe') === '1') {
        data = await act('unsubscribe');
        p.delete('unsubscribe');
        setHash(p);
        message = "You're unsubscribed. No more emails will be sent.";
      } else {
        data = await act('get');
      }
    } catch (err) {
      show(h('h1', {}, 'Manage'), notice(err.message, 'error'));
      return;
    }
    render(data, message);

    function render(d, msg, kind) {
      if (d.deleted) {
        show(h('h1', {}, 'Deleted'), h('p', {}, 'Your name, email address and answers are gone.'));
        return;
      }
      const nameInput = h('input', { value: d.first_name, maxlength: 40, required: true });
      const run = async (action, extra, okMsg) => {
        try {
          render(await act(action, extra), okMsg);
        } catch (err) {
          render(d, err.message, 'error');
        }
      };
      const statusText = {
        active: "You're getting emails about new climbing days.",
        paused: 'Your emails are paused.',
        unsubscribed: "You're unsubscribed.",
      }[d.status];
      show(
        h('h1', {}, 'Manage your emails'),
        msg ? notice(msg, kind || 'ok') : null,
        h('p', {}, statusText),
        h(
          'div',
          { class: 'buttons' },
          d.status === 'active' ? h('button', { class: 'secondary', onclick: () => run('pause', {}, 'Emails paused.') }, 'Pause emails') : null,
          d.status !== 'active' ? h('button', { onclick: () => run('resume', {}, "You'll get emails again.") }, d.status === 'paused' ? 'Resume emails' : 'Subscribe again') : null,
          d.status !== 'unsubscribed' ? h('button', { class: 'secondary', onclick: () => run('unsubscribe', {}, "You're unsubscribed.") }, 'Unsubscribe') : null,
        ),
        h(
          'form',
          { class: 'inline', onsubmit: (e) => { e.preventDefault(); run('rename', { first_name: nameInput.value }, 'Name saved.'); } },
          h('label', {}, 'Your first name', nameInput),
          h('button', { type: 'submit', class: 'secondary' }, 'Save'),
        ),
        h(
          'p',
          {},
          h(
            'button',
            {
              class: 'danger',
              onclick: () => {
                if (confirm('Delete your name, email address and all your answers? This cannot be undone.')) run('delete');
              },
            },
            'Delete my data',
          ),
        ),
        h('p', { class: 'links' }, h('a', { href: page('upcoming/', { t: token }) }, 'Upcoming sessions')),
      );
    }
  }

  // ---- Admin pages ---------------------------------------------------------------------------

  function adminNav(active) {
    const link = (href, label, key) => h('a', { href: page(href), class: active === key ? 'active' : '' }, label);
    return h(
      'nav',
      { class: 'admin-nav' },
      link('admin/', 'Sessions', 'home'),
      link('admin/session/', 'New session', 'new'),
      link('admin/subscribers/', 'Subscribers', 'subs'),
      h('a', { href: '#', onclick: (e) => { e.preventDefault(); localStorage.removeItem(ADMIN_KEY); location.href = page('admin/'); } }, 'Sign out'),
    );
  }

  async function adminGate(render) {
    const p = hashParams();
    const nonce = p.get('login');
    if (nonce) {
      show(notice('Signing in…'));
      try {
        const r = await api('/api/admin/exchange', { body: { nonce } });
        localStorage.setItem(ADMIN_KEY, r.token);
      } catch (err) {
        p.delete('login');
        setHash(p);
        signInForm(err.message);
        return;
      }
      p.delete('login');
      setHash(p);
    }
    if (!localStorage.getItem(ADMIN_KEY)) {
      signInForm();
      return;
    }
    try {
      await render();
    } catch (err) {
      if (err.status === 401) {
        localStorage.removeItem(ADMIN_KEY);
        signInForm(err.message);
      } else {
        show(h('h1', {}, 'Admin'), notice(err.message, 'error'));
      }
    }
  }

  function signInForm(error) {
    const status = h('div', {}, error ? notice(error, 'error') : null);
    const form = h(
      'form',
      { class: 'stack' },
      h('label', {}, 'Your email', h('input', { name: 'email', type: 'email', required: true, autocomplete: 'email' })),
      h('button', { type: 'submit' }, 'Send me a sign-in link'),
      status,
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api('/api/admin/login', { body: { email: new FormData(form).get('email') } });
        status.replaceChildren(notice(r.message, 'ok'));
      } catch (err) {
        status.replaceChildren(notice(err.message, 'error'));
      }
    });
    show(h('h1', {}, 'Sign in'), h('p', { class: 'muted' }, 'For the organizer only.'), form);
  }

  function viewAdmin() {
    adminGate(async () => {
      show(adminNav('home'), notice('Loading…'));
      const data = await api('/api/admin/sessions', { method: 'GET', admin: true });
      const table = (rows) =>
        rows.length
          ? h(
              'ul',
              { class: 'cards' },
              rows.map((s) =>
                h(
                  'li',
                  { class: s.status === 'cancelled' ? 'cancelled' : '' },
                  h('a', { href: page('admin/session/', { id: s.id }) }, h('strong', {}, when(s.starts_at, true)), h('span', {}, s.place_name)),
                  h(
                    'span',
                    { class: 'counts' },
                    s.status === 'cancelled'
                      ? 'Cancelled'
                      : !s.notified_at
                        ? 'Not sent yet'
                        : `In ${s.in_count} · Out ${s.out_count} · No answer ${s.no_answer_count}`,
                  ),
                ),
              ),
            )
          : h('p', { class: 'muted' }, 'None.');
      show(
        adminNav('home'),
        h('h1', {}, 'Upcoming sessions'),
        table(data.upcoming),
        h('p', {}, h('a', { class: 'button', href: page('admin/session/') }, 'Post a new session')),
        h('h2', {}, 'Past sessions'),
        table(data.past),
      );
    });
  }

  function viewAdminSession() {
    adminGate(async () => {
      const id = hashParams().get('id');
      show(adminNav(id ? 'home' : 'new'), notice('Loading…'));
      const detail = id ? await api(`/api/admin/sessions/${encodeURIComponent(id)}`, { method: 'GET', admin: true }) : null;
      renderEditor(detail);
    });
  }

  function renderEditor(detail, message, kind) {
    const s = detail?.session || { kind: 'gym' };
    const [date, start] = s.starts_at ? s.starts_at.split('T') : ['', ''];
    const end = s.ends_at ? s.ends_at.split('T')[1] : '';
    const cancelled = s.status === 'cancelled';
    const status = h('div', {}, message ? notice(message, kind || 'ok') : null);

    const field = (label, input, hint) => h('label', {}, label, input, hint ? h('small', {}, hint) : null);
    const kindSelect = h('select', { name: 'kind' }, h('option', { value: 'gym' }, 'Gym'), h('option', { value: 'outdoor' }, 'Outdoor'));
    kindSelect.value = s.kind;
    const discipline = h('input', { name: 'discipline', list: 'disciplines', value: s.discipline || '', maxlength: 60 });
    const form = h(
      'form',
      { class: 'stack editor' },
      h('div', { class: 'row' },
        field('Date', h('input', { name: 'date', type: 'date', required: true, value: date })),
        field('Start', h('input', { name: 'start', type: 'time', required: true, value: start })),
        field('End (optional)', h('input', { name: 'end', type: 'time', value: end })),
      ),
      h('div', { class: 'row' },
        field('Kind', kindSelect),
        field('Discipline', discipline),
        field('Spot limit (optional)', h('input', { name: 'capacity', type: 'number', min: 1, max: 500, value: s.capacity ?? '' })),
      ),
      h('datalist', { id: 'disciplines' }, ['Bouldering', 'Top rope', 'Lead'].map((d) => h('option', { value: d }))),
      field('Gym or crag', h('input', { name: 'place_name', required: true, maxlength: 120, value: s.place_name || '' })),
      field('Address (optional)', h('input', { name: 'address', maxlength: 200, value: s.address || '' })),
      field('Map link (optional)', h('input', { name: 'map_url', type: 'url', maxlength: 500, value: s.map_url || '' }), 'Without one, emails link to a map search for the place and address.'),
      field('Meeting point (optional)', h('input', { name: 'meeting_point', maxlength: 200, value: s.meeting_point || '' }), 'Useful for outdoor days and carpools.'),
      field('Notes (optional)', h('textarea', { name: 'notes', rows: 3, maxlength: 1000 }, s.notes || ''), 'Gear, carpool, anything friends should know.'),
    );
    if (cancelled) form.querySelectorAll('input,select,textarea').forEach((el) => (el.disabled = true));

    const values = () => {
      const fd = new FormData(form);
      const d = fd.get('date');
      return {
        starts_at: `${d}T${fd.get('start')}`,
        ends_at: fd.get('end') ? `${d}T${fd.get('end')}` : null,
        kind: fd.get('kind'),
        discipline: fd.get('discipline'),
        capacity: fd.get('capacity') || null,
        place_name: fd.get('place_name'),
        address: fd.get('address'),
        map_url: fd.get('map_url'),
        meeting_point: fd.get('meeting_point'),
        notes: fd.get('notes'),
      };
    };

    const busy = async (fn) => {
      if (!form.reportValidity()) return;
      app.querySelectorAll('button').forEach((b) => (b.disabled = true));
      try {
        await fn();
      } catch (err) {
        if (err.status === 401) {
          localStorage.removeItem(ADMIN_KEY);
          signInForm(err.message);
          return;
        }
        status.replaceChildren(notice(err.message, 'error'));
        app.querySelectorAll('button').forEach((b) => (b.disabled = false));
      }
    };

    const reload = async (id, msg) => {
      const d = await api(`/api/admin/sessions/${id}`, { method: 'GET', admin: true });
      const p = new URLSearchParams({ id });
      setHash(p);
      renderEditor(d, msg);
    };

    const sentMsg = (n, what) => `${what} ${n === 1 ? '1 email' : `${n} emails`} sent.`;
    const actions = [];
    if (!detail) {
      actions.push(
        h('button', { onclick: () => busy(async () => {
          const r = await api('/api/admin/sessions', { admin: true, body: { session: values(), notify: true } });
          await reload(r.id, sentMsg(r.notified.sent, 'Posted.'));
        }) }, 'Post and notify'),
        h('button', { class: 'secondary', onclick: () => busy(async () => {
          const r = await api('/api/admin/sessions', { admin: true, body: { session: values(), notify: false } });
          await reload(r.id, 'Saved as a draft. No emails sent.');
        }) }, 'Save without sending'),
      );
    } else if (!cancelled) {
      const notified = Boolean(s.notified_at);
      actions.push(
        h('button', { onclick: () => busy(async () => {
          const r = await api(`/api/admin/sessions/${s.id}`, { method: 'PUT', admin: true, body: { session: values(), notify: notified } });
          let msg = r.changes.length ? 'Saved.' : 'No changes.';
          if (notified && r.changes.length) msg = sentMsg(r.sent, 'Saved.');
          if (!notified) {
            const n = await api(`/api/admin/sessions/${s.id}/notify`, { admin: true, body: {} });
            msg = sentMsg(n.sent, 'Posted.');
          }
          await reload(s.id, msg);
        }) }, notified ? 'Save and notify' : 'Post and notify'),
        h('button', { class: 'secondary', onclick: () => busy(async () => {
          const r = await api(`/api/admin/sessions/${s.id}`, { method: 'PUT', admin: true, body: { session: values(), notify: false } });
          await reload(s.id, r.changes.length ? 'Saved without sending emails.' : 'No changes.');
        }) }, 'Save without sending'),
      );
      if (notified) {
        actions.push(
          h('button', { class: 'secondary', onclick: () => busy(async () => {
            const n = await api(`/api/admin/sessions/${s.id}/notify`, { admin: true, body: {} });
            await reload(s.id, n.sent ? sentMsg(n.sent, 'Sent to new subscribers:') : 'Everyone has this session already.');
          }) }, 'Send to new subscribers'),
          h('button', { class: 'secondary', onclick: () => busy(async () => {
            const n = await api(`/api/admin/sessions/${s.id}/remind`, { admin: true, body: {} });
            await reload(s.id, n.sent ? sentMsg(n.sent, 'Reminder:') : 'Everyone who said In already has a reminder.');
          }) }, 'Send reminder now'),
        );
      }
      actions.push(
        h('button', { class: 'danger', onclick: () => {
          const reason = prompt('Cancel this session? Everyone who said In or hasn\'t answered gets an email.\n\nOptional reason:');
          if (reason === null) return;
          busy(async () => {
            const r = await api(`/api/admin/sessions/${s.id}/cancel`, { admin: true, body: { reason } });
            await reload(s.id, sentMsg(r.sent, 'Cancelled.'));
          });
        } }, 'Cancel session'),
      );
    }

    const people = detail
      ? (() => {
          const inList = detail.responses.filter((r) => r.answer === 'in');
          const outList = detail.responses.filter((r) => r.answer === 'out');
          const names = (rows) =>
            rows.length
              ? h('ul', { class: 'people' }, rows.map((r) => h('li', {}, r.first_name, r.note ? h('span', { class: 'muted' }, ` “${r.note}”`) : null)))
              : h('p', { class: 'muted' }, 'Nobody.');
          const sent = detail.emails.map((e) => `${e.type} ${e.count}`).join(' · ');
          return h(
            'section',
            {},
            h('h2', {}, `In (${inList.length}${s.capacity ? ` of ${s.capacity}` : ''})`),
            names(inList),
            h('h2', {}, `Out (${outList.length})`),
            names(outList),
            h('h2', {}, `No answer (${detail.no_answer.length})`),
            names(detail.no_answer),
            sent ? h('p', { class: 'muted' }, `Emails sent: ${sent}`) : null,
          );
        })()
      : null;

    show(
      adminNav(detail ? 'home' : 'new'),
      h('h1', {}, detail ? when(s.starts_at) : 'New session'),
      cancelled ? notice(`Cancelled.${s.cancel_reason ? ` ${s.cancel_reason}` : ''}`, 'error') : null,
      detail && !s.notified_at && !cancelled ? notice('Not sent to anyone yet.') : null,
      status,
      form,
      h('div', { class: 'buttons' }, actions),
      people,
    );
  }

  function viewAdminSubscribers() {
    adminGate(async () => {
      show(adminNav('subs'), notice('Loading…'));
      const [invite, data] = await Promise.all([
        api('/api/admin/invite', { method: 'GET', admin: true }),
        api('/api/admin/subscribers', { method: 'GET', admin: true }),
      ]);
      render(invite, data.subscribers);

      function render(inv, subs, msg, kind) {
        const linkInput = h('input', { value: inv.url, readonly: true, 'aria-label': 'Invite link', onfocus: (e) => e.target.select() });
        const counts = subs.reduce((acc, s) => ((acc[s.status] = (acc[s.status] || 0) + 1), acc), {});
        show(
          adminNav('subs'),
          h('h1', {}, 'Subscribers'),
          msg ? notice(msg, kind || 'ok') : null,
          h('h2', {}, 'Invite link'),
          h('p', { class: 'muted' }, 'Share this with friends. Only people with this link can subscribe.'),
          h(
            'div',
            { class: 'inline' },
            linkInput,
            h('button', { class: 'secondary', onclick: async () => {
              try { await navigator.clipboard.writeText(inv.url); render(inv, subs, 'Invite link copied.'); }
              catch { linkInput.select(); }
            } }, 'Copy'),
            h('button', { class: 'secondary', onclick: async () => {
              if (!confirm('Make a new invite link? The current one will stop working.')) return;
              try { render(await api('/api/admin/invite', { admin: true, body: {} }), subs, 'New invite link made. The old one no longer works.'); }
              catch (err) { render(inv, subs, err.message, 'error'); }
            } }, 'New link'),
          ),
          h('h2', {}, `People (${counts.active || 0} active, ${counts.pending || 0} pending, ${counts.paused || 0} paused, ${counts.unsubscribed || 0} unsubscribed)`),
          subs.length
            ? h(
                'table',
                { class: 'subs' },
                h('thead', {}, h('tr', {}, h('th', {}, 'Name'), h('th', {}, 'Email'), h('th', {}, 'Status'), h('th', {}, ''))),
                h(
                  'tbody',
                  {},
                  subs.map((s) =>
                    h(
                      'tr',
                      {},
                      h('td', {}, s.first_name),
                      h('td', {}, s.email),
                      h('td', {}, s.status),
                      h('td', {}, h('button', { class: 'danger small', onclick: async () => {
                        if (!confirm(`Remove ${s.first_name} and their answers? They get no email about it.`)) return;
                        try {
                          await api(`/api/admin/subscribers/${s.id}`, { method: 'DELETE', admin: true });
                          render(inv, subs.filter((x) => x.id !== s.id), `${s.first_name} removed.`);
                        } catch (err) { render(inv, subs, err.message, 'error'); }
                      } }, 'Remove')),
                    ),
                  ),
                ),
              )
            : h('p', { class: 'muted' }, 'Nobody yet. Share the invite link.'),
        );
      }
    });
  }

  // ---- Start ------------------------------------------------------------------------------------

  const views = {
    home: viewHome,
    subscribe: viewSubscribe,
    session: viewSession,
    upcoming: viewUpcoming,
    manage: viewManage,
    admin: viewAdmin,
    'admin-session': viewAdminSession,
    'admin-subscribers': viewAdminSubscribers,
  };

  if (!API && VIEW !== 'home') {
    show(h('h1', {}, 'Climbing With Me'), notice('This page is not set up yet: the API address is missing from the site settings.', 'error'));
  } else {
    (views[VIEW] || viewHome)();
    window.addEventListener('hashchange', () => (views[VIEW] || viewHome)());
  }
})();
