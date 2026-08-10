'use strict';
/**
 * MasterInbox -> Slack speed-to-lead receiver.
 *
 * Stage 1 (this service): a reply lands, we post it to Slack within seconds,
 * already filtered and already hydrated with thread context.
 * Stage 2 (agent, later): drafted reply arrives threaded under the card.
 *
 * Zero dependencies. Node 20+ (global fetch).
 *
 * Env:
 *   HOOK_SECRET           path segment guarding the webhook   (required)
 *   MASTERINBOX_API_KEY   to hydrate prospect + thread        (required)
 *   SLACK_WEBHOOK_URL     Slack incoming webhook              (optional; log-only without it)
 *   LEARN_MODE            "1" = post raw payloads, no filtering (default 1 until shape is known)
 *   PORT
 */
const http = require('http');

const HOOK_SECRET = process.env.HOOK_SECRET || '';
const MI_KEY = process.env.MASTERINBOX_API_KEY || '';
const SLACK_URL = process.env.SLACK_WEBHOOK_URL || '';
const LEARN_MODE = (process.env.LEARN_MODE ?? '1') === '1';
const PORT = process.env.PORT || 8080;

const MI_BASE = 'https://api.masterinbox.com/api/api-webhook/v1/api';
// Cloudflare 403s the default runtime UA. Mandatory.
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
           '(KHTML, like Gecko) Chrome/127.0 Safari/537.36';

const RING = [];               // last 50 payloads, for shape discovery
const SEEN = new Map();        // dedupe: key -> ts
const DEDUPE_MS = 5 * 60 * 1000;

const NOISE = new RegExp([
  'automatic reply', 'auto-?reply', 'out of (the )?office', '\\booo\\b',
  'no longer (with|at)', 'has left the (company|organi)',
  'i am currently out', "i'?m currently out", 'will be out of the office',
  'verify your email', 'trusted (sender|email community)',
  'undeliverable', 'delivery (has failed|status notification)',
  'mailer-daemon', 'postmaster', 'on (annual leave|vacation)'
].join('|'), 'i');

// Instantly warmup traffic: 8 lowercase chars + 8 alphanumerics, plus trivia filler.
const WARMUP_TOKEN = /\b[a-z]{8}\s+[a-z0-9]{8}\b/;

const log = (...a) => console.log(new Date().toISOString(), ...a);

async function mi(path, body) {
  const res = await fetch(`${MI_BASE}/${path}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${MI_KEY}`,
      'User-Agent': UA,
      'Accept': 'application/json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body || {})
  });
  if (!res.ok) return null;
  const j = await res.json().catch(() => null);
  return j && j.data ? j.data : null;
}

function strip(s, n = 600) {
  return String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

/** Pull the prospect identifier out of a payload whose shape we don't fully know yet. */
function extractIdentity(p) {
  const flat = {};
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 4) return;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') walk(v, depth + 1);
      else if (flat[k] === undefined) flat[k] = v;
    }
  })(p, 0);
  return {
    prospect_id: flat.prospect_id || flat.prospectId || flat._id || null,
    email: flat.email || flat.from_address || flat.reply_from || null,
    name: flat.name || flat.from_name || null,
    text: flat.text || flat.body || flat.message || flat.html || null,
    subject: flat.subject || null,
    direction: flat.type || flat.direction || flat.last_msg_from || null,
    flat
  };
}

async function hydrate(id) {
  let prospect = null;
  if (id.prospect_id) {
    const rows = await mi('get-prospects-by-email', { email: id.email || '' });
    if (rows && rows.length) prospect = rows.find(r => r._id === id.prospect_id) || rows[0];
  }
  if (!prospect && id.email) {
    const rows = await mi('get-prospects-by-email', { email: id.email });
    if (rows && rows.length) prospect = rows[0];
  }
  let messages = [];
  const pid = (prospect && prospect._id) || id.prospect_id;
  if (pid) messages = (await mi('get-messages', { prospect_id: pid })) || [];
  return { prospect, messages };
}

const PERSONAS = { '107457007': 'Juliana', '726365077': 'Esther', '10971717': 'Colin' };

function verdict(prospect, id) {
  const text = strip(id.text || (prospect && prospect.body), 800);
  const subject = id.subject || (prospect && prospect.subject) || '';
  if (WARMUP_TOKEN.test(text)) return { drop: true, why: 'warmup traffic' };
  if (prospect && !prospect.campaign_name && prospect.source !== 'aimfox')
    return { drop: true, why: 'no campaign attribution (warmup/non-campaign)' };
  if (NOISE.test(text) || NOISE.test(subject)) return { drop: true, why: 'auto-reply / OOO' };
  return { drop: false, text };
}

function card(prospect, id, text, messages) {
  const p = prospect || {};
  const isLi = p.source === 'aimfox';
  const persona = isLi
    ? (PERSONAS[String(p.channel_id || '').replace('aimfox_', '')] || 'unknown')
    : 'Colin';
  const who = p.name || id.name || 'Unknown';
  const title = [p.job_title, p.company].filter(Boolean).join(' · ');
  const exchanges = messages ? messages.length : 0;

  const lines = [
    `:bell: *New reply — ${who}*`,
    title ? `_${strip(title, 120)}_` : null,
    `${isLi ? ':linkedin: LinkedIn' : ':email: Email'}  ·  as *${persona}*  ·  ${p.campaign_name || 'no campaign'}  ·  exchange ${exchanges}`,
    '',
    '> ' + strip(text, 700).replace(/\n/g, '\n> '),
    ''
  ];
  if (p.labels && p.labels.length) lines.push(`labels: ${p.labels.join(', ')}`);
  if (p.thread_url) lines.push(`<${p.thread_url}|Open in MasterInbox>`);
  lines.push('_drafting a reply…_');
  return lines.filter(x => x !== null).join('\n');
}

async function toSlack(text) {
  if (!SLACK_URL) { log('SLACK(dry) ->', text.slice(0, 400)); return; }
  const r = await fetch(SLACK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text })
  });
  if (!r.ok) log('slack post failed', r.status, await r.text().catch(() => ''));
}

async function handle(payload) {
  RING.unshift({ at: new Date().toISOString(), payload });
  RING.length = Math.min(RING.length, 50);

  const id = extractIdentity(payload);
  log('event', JSON.stringify({ keys: Object.keys(id.flat).slice(0, 25), email: id.email, dir: id.direction }));

  if (LEARN_MODE) {
    await toSlack(':mag: *learn mode — raw MasterInbox payload*\n```' +
      JSON.stringify(payload, null, 2).slice(0, 2500) + '```');
    return;
  }

  const key = `${id.prospect_id || id.email}|${strip(id.text, 80)}`;
  const now = Date.now();
  for (const [k, t] of SEEN) if (now - t > DEDUPE_MS) SEEN.delete(k);
  if (SEEN.has(key)) { log('dedupe skip'); return; }
  SEEN.set(key, now);

  const { prospect, messages } = await hydrate(id);

  // Only inbound. If MasterInbox says we spoke last, this is our own send echoing back.
  if (prospect && prospect.last_msg_from === 'me') { log('skip: outbound echo'); return; }

  const v = verdict(prospect, id);
  if (v.drop) { log('filtered:', v.why); return; }

  await toSlack(card(prospect, id, v.text, messages));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(obj));
  };

  if (url.pathname === '/health') {
    return send(200, {
      ok: true,
      learn_mode: LEARN_MODE,
      slack_configured: Boolean(SLACK_URL),
      mi_configured: Boolean(MI_KEY),
      events_seen: RING.length
    });
  }

  if (url.pathname === `/log/${HOOK_SECRET}` && HOOK_SECRET) return send(200, RING);

  if (req.method === 'POST' && url.pathname === `/hook/${HOOK_SECRET}` && HOOK_SECRET) {
    let raw = '';
    req.on('data', c => { raw += c; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => {
      let payload;
      try { payload = JSON.parse(raw || '{}'); }
      catch { payload = { _unparsed: raw.slice(0, 2000) }; }
      // Ack immediately; never make MasterInbox wait on our work.
      send(200, { ok: true });
      handle(payload).catch(e => log('handler error', e && e.stack || e));
    });
    return;
  }

  send(404, { ok: false });
});

server.listen(PORT, () => log(`mi-receiver listening on ${PORT} learn_mode=${LEARN_MODE}`));
