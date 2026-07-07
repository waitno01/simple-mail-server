'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');
const axios = require('axios');

let detectOtp;
try {
  ({ detectOtp } = require(path.join(__dirname, '../playtime/lib/otp/otpDetect')));
} catch (_) {
  detectOtp = null;
}

const {
  MAIL_DOMAIN = 'mail.local',
  SMTP_PORT = '25',
  TLS_KEY_PATH = '',
  TLS_CERT_PATH = '',
  MAX_SIZE_BYTES = '26214400',
  DISCORD_WEBHOOK_ALL,
  DISCORD_WEBHOOK_OTP,
  OTP_BRIDGE_URL = 'http://127.0.0.1:12798/otp',
  OTP_BRIDGE_TOKEN = '',
} = process.env;

if (!DISCORD_WEBHOOK_ALL) {
  console.error('FATAL: DISCORD_WEBHOOK_ALL is not set in env.');
  process.exit(1);
}

const port = parseInt(SMTP_PORT, 10) || 25;
const maxSize = parseInt(MAX_SIZE_BYTES, 10) || 26 * 1024 * 1024;

// Build TLS options if certs were provided. Otherwise we serve plain SMTP,
// which is what most senders expect on port 25 anyway (STARTTLS is optional).
let tlsOptions = {};
if (TLS_KEY_PATH && TLS_CERT_PATH && fs.existsSync(TLS_KEY_PATH) && fs.existsSync(TLS_CERT_PATH)) {
  tlsOptions = {
    secure: false,
    key: fs.readFileSync(TLS_KEY_PATH),
    cert: fs.readFileSync(TLS_CERT_PATH),
  };
  console.log('[tls] STARTTLS enabled with provided certs.');
} else {
  console.log('[tls] No certs provided; running plain SMTP (STARTTLS disabled).');
}

// ---------- OTP detection ----------
function detectOtpFallback(parsed) {
  const subject = (parsed.subject || '').toString();
  const text = (parsed.text || '').toString();
  const html = (parsed.html || '').toString();

  const haystack = `${subject}\n${text}\n${html}`.toLowerCase();

  const keywordRegex =
    /(otp|one[\s-]?time[\s-]?password|one[\s-]?time[\s-]?code|single[\s-]?use[\s-]?code|temporary[\s-]?code|verification\s+code|verify\s+(your\s+)?(code|email|account|identity)|security\s+code|login\s+code|log[\s-]?in\s+code|sign[\s-]?in\s+code|sign[\s-]?up\s+code|access\s+code|auth(entication)?\s+code|2fa|two[\s-]?factor|confirmation\s+code|confirm\s+your\s+(email|account|identity)|passcode|pin\s+code|your\s+code\s+is|use\s+the\s+code|enter\s+the\s+code|use\s+this\s+code|magic\s+(link|code)|recovery\s+code)/i;

  const hasKeyword = keywordRegex.test(haystack);

  // Look for a likely numeric/alphanumeric code (4–10 chars). Try a few patterns.
  let code = null;

  const codePatterns = [
    /\b(?:code|otp|pin|passcode)\b\s*(?:is\s+|:\s*|=\s*|->\s*)?[`"']?(\d{4,10})[`"']?/i,
    /\b(?:code|otp|pin|passcode)\b\s*(?:is\s+|:\s*|=\s*|->\s*)?[`"']?((?=[A-Z0-9]*\d)[A-Z0-9]{4,10})[`"']?/,
    /\b(\d{6})\b/,
    /\b(\d{4,8})\b/,
    /\b((?=[A-Z0-9]*\d)[A-Z0-9]{6,8})\b/,
  ];

  const searchSpace = `${subject}\n${parsed.text || ''}`;

  for (const re of codePatterns) {
    const m = searchSpace.match(re);
    if (m && m[1]) {
      code = m[1];
      break;
    }
  }

  // If we have a keyword + a plausible code, it's an OTP.
  // If subject alone screams OTP we still mark it.
  const isOtp =
    hasKeyword ||
    /\b(otp|verification|verify|2fa|passcode|one[\s-]?time|single[\s-]?use|sign[\s-]?in\s+code|login\s+code|log[\s-]?in\s+code|security\s+code|confirm)\b/i.test(
      subject,
    );

  return {
    isOtp,
    code: isOtp ? code : null,
    reason: isOtp ? (hasKeyword ? 'keyword' : 'subject') : null,
  };
}

function analyzeOtp(parsed) {
  if (detectOtp) return detectOtp(parsed);
  return detectOtpFallback(parsed);
}

function recipientAddresses(parsed, session) {
  const out = [];
  const add = (addr) => {
    const a = String(addr || '').trim().toLowerCase();
    if (a.includes('@')) out.push(a);
  };

  if (parsed.to?.value) {
    for (const entry of parsed.to.value) add(entry.address);
  }
  if (session?.envelope?.rcptTo) {
    for (const entry of session.envelope.rcptTo) add(entry.address);
  }

  return [...new Set(out)];
}

async function pushOtpToPlaytime(parsed, session, otp) {
  if (!OTP_BRIDGE_URL || !otp?.isOtp) return;

  const recipients = recipientAddresses(parsed, session);
  if (!recipients.length) return;

  const payload = {
    to: recipients,
    from: fmtAddress(parsed.from),
    subject: parsed.subject || '',
    text: parsed.text || '',
    html: typeof parsed.html === 'string' ? parsed.html : '',
    code: otp.code || null,
  };

  try {
    await axios.post(OTP_BRIDGE_URL, payload, {
      timeout: 5000,
      headers: OTP_BRIDGE_TOKEN
        ? { 'X-OTP-Bridge-Token': OTP_BRIDGE_TOKEN }
        : {},
    });
    console.log(`[otp-bridge] pushed to playtime for ${recipients.join(', ')}${otp.code ? ' code=' + otp.code : ''}`);
  } catch (err) {
    const status = err.response?.status;
    console.error(`[otp-bridge] playtime push failed (${status || 'no-status'}):`, err.response?.data || err.message);
  }
}

function truncate(str, max) {
  if (!str) return '';
  if (str.length <= max) return str;
  return str.slice(0, max - 3) + '...';
}

function fmtAddress(addr) {
  if (!addr) return '(none)';
  if (Array.isArray(addr)) return addr.map(fmtAddress).join(', ');
  if (addr.value && Array.isArray(addr.value)) {
    return addr.value
      .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
      .join(', ');
  }
  if (addr.text) return addr.text;
  return String(addr);
}

async function postToWebhook(webhookUrl, parsed, session, opts = {}) {
  const subject = parsed.subject || '(no subject)';
  const fromText = fmtAddress(parsed.from);
  const toText = fmtAddress(parsed.to);
  const ccText = parsed.cc ? fmtAddress(parsed.cc) : null;

  const bodyText = (parsed.text || parsed.html || '').toString();

  const fields = [
    { name: 'From', value: truncate(fromText, 1024) || 'unknown', inline: false },
    { name: 'To', value: truncate(toText, 1024) || 'unknown', inline: false },
  ];
  if (ccText) fields.push({ name: 'Cc', value: truncate(ccText, 1024), inline: false });
  if (opts.otp && opts.otp.code) {
    fields.unshift({ name: 'Detected OTP', value: '`' + opts.otp.code + '`', inline: true });
  }

  const embed = {
    title: truncate(subject, 256),
    description: truncate(bodyText.replace(/\r/g, ''), 4000) || '(empty body)',
    color: opts.otp ? 0xf1c40f : 0x3498db,
    fields,
    timestamp: (parsed.date || new Date()).toISOString(),
    footer: {
      text: opts.otp
        ? `OTP webhook • ${MAIL_DOMAIN}`
        : `Inbox webhook • ${MAIL_DOMAIN}`,
    },
  };

  const payload = {
    username: opts.otp ? 'OTP Inbox' : 'Mail Inbox',
    embeds: [embed],
  };

  await axios.post(webhookUrl, payload, {
    timeout: 15_000,
  });
}

async function safePost(name, webhookUrl, parsed, session, opts) {
  if (!webhookUrl) return;
  try {
    await postToWebhook(webhookUrl, parsed, session, opts);
    console.log(`[discord] posted to ${name} webhook (${parsed.subject || '(no subject)'})`);
  } catch (err) {
    const status = err.response && err.response.status;
    const data = err.response && err.response.data;
    console.error(`[discord] ${name} webhook failed (${status || 'no-status'}):`, data || err.message);
  }
}

// ---------- SMTP server ----------
const server = new SMTPServer({
  name: MAIL_DOMAIN,
  banner: `${MAIL_DOMAIN} ESMTP ready`,
  size: maxSize,
  authOptional: true,    // we don't require AUTH for inbound mail
  disabledCommands: ['AUTH'], // refuse AUTH so nobody tries to relay through us
  allowInsecureAuth: false,
  logger: false,
  ...tlsOptions,

  onConnect(session, cb) {
    console.log(`[conn] ${session.remoteAddress} -> ${MAIL_DOMAIN}`);
    cb();
  },

  onMailFrom(address, session, cb) {
    console.log(`[mail-from] ${address.address} from ${session.remoteAddress}`);
    cb();
  },

  onRcptTo(address, session, cb) {
    // Accept anything addressed to our domain. Reject obvious relays.
    const to = (address.address || '').toLowerCase();
    if (!to.includes('@')) return cb(new Error('550 Invalid recipient'));
    const domain = to.split('@')[1];
    if (MAIL_DOMAIN && domain && !domain.endsWith(MAIL_DOMAIN.toLowerCase())) {
      // still accept; comment out the next line if you want to be strict
      // return cb(new Error('550 Relay not allowed'));
    }
    console.log(`[rcpt-to] ${to}`);
    cb();
  },

  onData(stream, session, cb) {
    const chunks = [];
    let total = 0;

    stream.on('data', (chunk) => {
      total += chunk.length;
      if (total <= maxSize) chunks.push(chunk);
    });

    stream.on('end', async () => {
      if (stream.sizeExceeded) {
        return cb(new Error('552 Message too large'));
      }
      const raw = Buffer.concat(chunks);

      // Always ack the sender first; do the Discord work in the background
      // so a slow webhook doesn't time out the SMTP transaction.
      cb(null, 'Message queued for delivery');

      try {
        const parsed = await simpleParser(raw);
        const otp = analyzeOtp(parsed);

        console.log(
          `[mail] subject="${parsed.subject || ''}" from="${fmtAddress(parsed.from)}" otp=${otp.isOtp}${otp.code ? ' code=' + otp.code : ''}`,
        );

        await safePost('all', DISCORD_WEBHOOK_ALL, parsed, session, {});

        if (otp.isOtp && DISCORD_WEBHOOK_OTP) {
          await safePost('otp', DISCORD_WEBHOOK_OTP, parsed, session, { otp });
        }

        if (otp.isOtp) {
          await pushOtpToPlaytime(parsed, session, otp);
        }
      } catch (err) {
        console.error('[mail] failed to parse / forward:', err);
      }
    });

    stream.on('error', (err) => {
      console.error('[stream] error:', err);
      cb(err);
    });
  },
});

server.on('error', (err) => {
  console.error('[smtp] server error:', err);
});

// Listen on '::' which on Linux dual-stack accepts both IPv4 and IPv6.
server.listen(port, '::', () => {
  console.log(`[smtp] listening on [::]:${port} (v4+v6) as ${MAIL_DOMAIN}`);
});

process.on('SIGINT', () => {
  console.log('[smtp] shutting down...');
  server.close(() => process.exit(0));
});
process.on('SIGTERM', () => {
  console.log('[smtp] shutting down...');
  server.close(() => process.exit(0));
});
