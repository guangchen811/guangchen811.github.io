// The five friend emails (confirm, new, changed, cancelled, reminder) plus the
// admin sign-in link, and sending through Resend's batch endpoint.
//
// Every email goes to exactly one recipient: never a shared To, Cc or Bcc.

import { escapeHtml as h, formatLocal } from './util.js';

const RESEND_BATCH_URL = 'https://api.resend.com/emails/batch';
const RESEND_SINGLE_URL = 'https://api.resend.com/emails';
const BATCH_SIZE = 100; // Resend's limit per batch call

function organizer(env) {
  return env.ORGANIZER_NAME || 'Hao';
}

export function links(env, sub, sessionId) {
  const site = env.SITE_URL.replace(/\/$/, '');
  const t = encodeURIComponent(sub.token);
  return {
    confirm: `${site}/subscribe/#confirm=${t}`,
    session: `${site}/session/#t=${t}&s=${sessionId}`,
    in: `${site}/session/#t=${t}&s=${sessionId}&a=in`,
    out: `${site}/session/#t=${t}&s=${sessionId}&a=out`,
    upcoming: `${site}/upcoming/#t=${t}`,
    manage: `${site}/manage/#t=${t}`,
    unsubscribe: `${site}/manage/#t=${t}&unsubscribe=1`,
    oneClick: `${env.API_URL.replace(/\/$/, '')}/api/unsubscribe?t=${t}`,
  };
}

export function mapLink(session) {
  if (session.map_url) return session.map_url;
  const q = [session.place_name, session.address].filter(Boolean).join(', ');
  return `https://www.openstreetmap.org/search?query=${encodeURIComponent(q)}`;
}

function button(href, label, primary = true) {
  const bg = primary ? '#1f6f4a' : '#ffffff';
  const fg = primary ? '#ffffff' : '#1f6f4a';
  return `<a href="${h(href)}" style="display:inline-block;padding:12px 20px;margin:4px 8px 4px 0;border-radius:8px;border:2px solid #1f6f4a;background:${bg};color:${fg};font-weight:600;text-decoration:none">${h(label)}</a>`;
}

function layout(env, { heading, bodyHtml, sub }) {
  const footer = sub
    ? `<p style="margin-top:32px;font-size:13px;color:#6b6b6b">You get this because you subscribed to ${h(organizer(env))}'s climbing days.<br>
<a href="${h(links(env, sub).manage)}" style="color:#6b6b6b">Manage</a> · <a href="${h(links(env, sub).unsubscribe)}" style="color:#6b6b6b">Unsubscribe</a></p>`
    : '';
  return `<!doctype html><html><body style="margin:0;padding:24px;background:#f6f5f1;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#1d1d1b">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">
<h1 style="font-size:20px;margin:0 0 16px">${h(heading)}</h1>
${bodyHtml}
${footer}
</div></body></html>`;
}

function textFooter(env, sub) {
  const l = links(env, sub);
  return `\n\n--\nYou get this because you subscribed to ${organizer(env)}'s climbing days.\nManage: ${l.manage}\nUnsubscribe: ${l.unsubscribe}\n`;
}

function sessionFacts(session) {
  const { day, time } = formatLocal(session.starts_at);
  const end = session.ends_at ? `–${formatLocal(session.ends_at).time}` : '';
  const rows = [
    ['When', `${day}, ${time}${end}`],
    ['Where', session.place_name + (session.address ? `, ${session.address}` : '')],
  ];
  if (session.meeting_point) rows.push(['Meet', session.meeting_point]);
  if (session.discipline) rows.push(['Climbing', session.discipline]);
  if (session.spots_left !== undefined && session.spots_left !== null) {
    rows.push(['Spots left', String(session.spots_left)]);
  }
  if (session.notes) rows.push(['Notes', session.notes]);
  return rows;
}

function factsHtml(session) {
  const rows = sessionFacts(session)
    .map(
      ([k, v]) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#6b6b6b;vertical-align:top">${h(k)}</td><td style="padding:4px 0">${h(v).replace(/\n/g, '<br>')}</td></tr>`,
    )
    .join('');
  return `<table style="border-collapse:collapse;margin:0 0 12px">${rows}</table>
<p style="margin:0 0 16px"><a href="${h(mapLink(session))}" style="color:#1f6f4a">Open map</a></p>`;
}

function factsText(session) {
  return sessionFacts(session)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n') + `\nMap: ${mapLink(session)}`;
}

function subjectWhen(session) {
  const { day, time } = formatLocal(session.starts_at);
  return { day, time };
}

// ---- The emails -----------------------------------------------------------

export function confirmEmail(env, sub) {
  const l = links(env, sub);
  const who = organizer(env);
  return {
    subject: `Confirm: climbing updates from ${who}`,
    html: layout(env, {
      heading: `Hi ${sub.first_name}, one click to confirm`,
      bodyHtml: `<p>Confirm and you'll get an email whenever ${h(who)} posts a climbing day, with In and Out buttons. Nothing else is sent until you do.</p>
<p>${button(l.confirm, 'Confirm')}</p>
<p style="font-size:13px;color:#6b6b6b">Didn't ask for this? Just ignore this email.</p>`,
    }),
    text: `Hi ${sub.first_name},\n\nConfirm and you'll get an email whenever ${who} posts a climbing day, with In and Out buttons. Nothing else is sent until you do.\n\nConfirm: ${l.confirm}\n\nDidn't ask for this? Just ignore this email.\n`,
  };
}

export function newSessionEmail(env, sub, session) {
  const l = links(env, sub, session.id);
  const { day, time } = subjectWhen(session);
  return {
    subject: `Climbing ${day}, ${time} at ${session.place_name}`,
    html: layout(env, {
      heading: `${organizer(env)} is going climbing`,
      sub,
      bodyHtml: `<p>Hi ${h(sub.first_name)},</p>${factsHtml(session)}
<p>${button(l.in, "I'm in")}${button(l.out, "Can't make it", false)}</p>`,
    }),
    text: `Hi ${sub.first_name},\n\n${organizer(env)} is going climbing.\n\n${factsText(session)}\n\nI'm in: ${l.in}\nCan't make it: ${l.out}${textFooter(env, sub)}`,
  };
}

const CHANGE_LABELS = {
  starts_at: 'Start',
  ends_at: 'End',
  place_name: 'Place',
  address: 'Address',
  meeting_point: 'Meeting point',
  discipline: 'Climbing',
  notes: 'Notes',
  capacity: 'Spots',
};

function changeValue(field, value) {
  if (value === null || value === undefined || value === '') return '–';
  if (field === 'starts_at' || field === 'ends_at') {
    const { day, time } = formatLocal(value);
    return `${day}, ${time}`;
  }
  return String(value);
}

export function changedEmail(env, sub, session, changes) {
  const l = links(env, sub, session.id);
  const { day, time } = subjectWhen(session);
  const timeChange = changes.find((c) => c.field === 'starts_at');
  const subject = timeChange
    ? `Changed: ${formatLocal(timeChange.before).day} now ${day}, ${time}`
    : `Changed: ${day} at ${session.place_name}`;
  const rowsHtml = changes
    .map(
      (c) =>
        `<tr><td style="padding:4px 12px 4px 0;color:#6b6b6b">${h(CHANGE_LABELS[c.field] || c.field)}</td><td style="padding:4px 12px 4px 0;text-decoration:line-through;color:#6b6b6b">${h(changeValue(c.field, c.before))}</td><td style="padding:4px 0;font-weight:600">${h(changeValue(c.field, c.after))}</td></tr>`,
    )
    .join('');
  const rowsText = changes
    .map((c) => `${CHANGE_LABELS[c.field] || c.field}: ${changeValue(c.field, c.before)} -> ${changeValue(c.field, c.after)}`)
    .join('\n');
  return {
    subject,
    html: layout(env, {
      heading: 'A climbing day changed',
      sub,
      bodyHtml: `<p>Hi ${h(sub.first_name)}, ${h(organizer(env))} changed this session:</p>
<table style="border-collapse:collapse;margin:0 0 16px">${rowsHtml}</table>
${factsHtml(session)}
<p>${button(l.in, "I'm in")}${button(l.out, "Can't make it", false)}</p>`,
    }),
    text: `Hi ${sub.first_name}, ${organizer(env)} changed this session:\n\n${rowsText}\n\n${factsText(session)}\n\nI'm in: ${l.in}\nCan't make it: ${l.out}${textFooter(env, sub)}`,
  };
}

export function cancelledEmail(env, sub, session) {
  const { day } = subjectWhen(session);
  const reason = session.cancel_reason ? ` ${session.cancel_reason}` : '';
  return {
    subject: `Cancelled: ${day} at ${session.place_name}`,
    html: layout(env, {
      heading: 'Climbing is cancelled',
      sub,
      bodyHtml: `<p>Hi ${h(sub.first_name)}, ${h(organizer(env))} cancelled ${h(day)} at ${h(session.place_name)}.${h(reason)}</p>`,
    }),
    text: `Hi ${sub.first_name}, ${organizer(env)} cancelled ${day} at ${session.place_name}.${reason}${textFooter(env, sub)}`,
  };
}

export function reminderEmail(env, sub, session, goingNames) {
  const l = links(env, sub, session.id);
  const { time } = subjectWhen(session);
  const others = goingNames.filter((n) => n !== sub.first_name);
  const othersLine = others.length ? `Also coming: ${others.join(', ')}.` : 'So far nobody else has said In.';
  return {
    subject: `Tomorrow ${time} at ${session.place_name}`,
    html: layout(env, {
      heading: 'Climbing tomorrow',
      sub,
      bodyHtml: `<p>Hi ${h(sub.first_name)}, see you tomorrow.</p>${factsHtml(session)}
<p>${h(othersLine)}</p>
<p>${button(l.out, "Can't make it anymore", false)}</p>`,
    }),
    text: `Hi ${sub.first_name}, see you tomorrow.\n\n${factsText(session)}\n\n${othersLine}\n\nCan't make it anymore: ${l.out}${textFooter(env, sub)}`,
  };
}

export function adminLoginEmail(env, nonce) {
  const url = `${env.SITE_URL.replace(/\/$/, '')}/admin/#login=${encodeURIComponent(nonce)}`;
  return {
    subject: 'Sign in to Climbing With Me',
    html: layout(env, {
      heading: 'Sign in',
      bodyHtml: `<p>This link signs you in to the admin page. It works once, for 15 minutes.</p><p>${button(url, 'Sign in')}</p>`,
    }),
    text: `This link signs you in to the admin page. It works once, for 15 minutes.\n\n${url}\n`,
  };
}

// ---- Sending ----------------------------------------------------------------

function payload(env, to, mail, sub) {
  const p = { from: env.MAIL_FROM, to: [to], subject: mail.subject, html: mail.html, text: mail.text };
  if (env.REPLY_TO) p.reply_to = env.REPLY_TO;
  if (sub) {
    const l = links(env, sub);
    p.headers = {
      'List-Unsubscribe': `<${l.oneClick}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    };
  }
  return p;
}

async function resend(env, url, body) {
  if (!env.RESEND_API_KEY) throw new Error('RESEND_API_KEY is not set');
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Resend error ${res.status}: ${data.message || data.name || 'unknown'}`);
  return data;
}

/** Send one email. Returns the provider message id. */
export async function sendOne(env, to, mail, sub = null) {
  const data = await resend(env, RESEND_SINGLE_URL, payload(env, to, mail, sub));
  return data.id || null;
}

/**
 * Send one personal email per subscriber, in batches of 100.
 * items: [{ sub, mail }]. Returns [{ sub, id }] for the ones that went out.
 */
export async function sendMany(env, items) {
  const sent = [];
  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const chunk = items.slice(i, i + BATCH_SIZE);
    const data = await resend(
      env,
      RESEND_BATCH_URL,
      chunk.map(({ sub, mail }) => payload(env, sub.email, mail, sub)),
    );
    const ids = Array.isArray(data.data) ? data.data : [];
    chunk.forEach(({ sub }, j) => sent.push({ sub, id: ids[j]?.id || null }));
  }
  return sent;
}
