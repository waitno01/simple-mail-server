# simple-mail-server

A tiny SMTP server (Node.js) that accepts incoming email on port **25**, forwards each message to Discord via webhooks, and optionally pushes detected OTP codes to the [playtime](https://github.com/waitno01/minecraft-afker-donutsmp) auth bridge.

Repo: [github.com/waitno01/simple-mail-server](https://github.com/waitno01/simple-mail-server)

---

## Directory name on your VPS (important)

The GitHub repo is **`simple-mail-server`**, but this codebase expects to live in a folder named **`smtp-discord`** next to **`playtime`**.

`server.js` loads shared OTP detection from a fixed relative path:

```js
../playtime/lib/otp/otpDetect
```

If you clone with the default repo name, rename it (or clone into the right folder) so the layout matches:

```bash
cd /root
git clone https://github.com/waitno01/simple-mail-server.git smtp-discord
git clone https://github.com/waitno01/minecraft-afker-donutsmp.git playtime
```

Expected layout:

```
/root/
  smtp-discord/    ← this repo (GitHub: simple-mail-server)
  playtime/        ← playtime bot pool (GitHub: minecraft-afker-donutsmp)
```

If you keep different folder names, either rename them as above or edit the `require(...)` path in `server.js` — otherwise OTP detection falls back to built-in regexes only (the playtime bridge via `OTP_BRIDGE_URL` still works).

---

## What it does

- **Inbox webhook** — every email that arrives gets a Discord embed.
- **OTP webhook** — verification-code emails also go to a separate channel (optional).
- **Playtime bridge** — when an OTP is detected, the code is POSTed to playtime's local HTTP bridge (`OTP_BRIDGE_URL`) so Microsoft login can proceed without manual paste.

OTP detection uses [playtime's `otpDetect.js`](../playtime/lib/otp/otpDetect.js) when available (multi-language patterns including `: 123456`). Falls back to built-in regexes if playtime isn't on the same machine.

This server is a **dependency for automated Microsoft OTP auth** in the playtime bot pool — it owns port 25 so playtime itself doesn't have to.

---

## Quick start

```bash
git clone https://github.com/waitno01/simple-mail-server.git smtp-discord
cd smtp-discord
npm install
cp .env.example .env
# Edit .env — set MAIL_DOMAIN, Discord webhooks, OTP_BRIDGE_URL
node server.js
```

You should see:

```
[smtp] listening on [::]:25 (v4+v6) as mail.example.com
```

### With PM2

```bash
pm2 start server.js --name mail
pm2 save
```

Port 25 requires root or `CAP_NET_BIND_SERVICE`. Stop any existing MTA first (Postfix, exim, sendmail).

---

## Playtime integration

On the same VPS, run [playtime](https://github.com/waitno01/minecraft-afker-donutsmp) with the OTP bridge enabled:

```env
# playtime .env
OTP_BRIDGE_ENABLED=true
OTP_BRIDGE_PORT=12798
OTP_SMTP_ENABLED=false          # this server owns port 25
```

```env
# simple-mail-server .env
OTP_BRIDGE_URL=http://127.0.0.1:12798/otp
```

Flow:

1. Microsoft sends OTP to `security@example.com`
2. MX delivers to this SMTP server on port 25
3. Server detects the 6-digit code → Discord embed + POST to playtime bridge
4. playtime auth picks up the code from its mailbox and completes login

Optionally set `OTP_BRIDGE_TOKEN` on both sides for a shared auth header.

---

## Environment variables

| Variable | Required | Default | Description |
|----------|----------|---------|-------------|
| `MAIL_DOMAIN` | yes | `mail.local` | Domain in HELO/EHLO banner |
| `SMTP_PORT` | no | `25` | Listen port |
| `DISCORD_WEBHOOK_ALL` | yes | — | Webhook for all incoming mail |
| `DISCORD_WEBHOOK_OTP` | no | — | Webhook for OTP-only channel |
| `OTP_BRIDGE_URL` | no | `http://127.0.0.1:12798/otp` | playtime OTP bridge endpoint |
| `OTP_BRIDGE_TOKEN` | no | — | Shared secret for bridge auth |
| `TLS_KEY_PATH` / `TLS_CERT_PATH` | no | — | Enable STARTTLS |
| `MAX_SIZE_BYTES` | no | `26214400` | Max message size (25 MB) |

Copy `.env.example` → `.env` and fill in your values. **Never commit `.env`.**

---

## DNS setup

For domain `example.com` on server `203.0.113.10`:

| Type | Name | Value |
|------|------|-------|
| A | `mail` | `203.0.113.10` |
| MX | `@` | `10 mail.example.com.` |
| TXT | `@` | `v=spf1 -all` |

Set **reverse DNS (PTR)** for the IP to `mail.example.com` at your VPS provider — many senders reject mail without matching PTR.

Verify:

```bash
dig MX example.com +short
dig A mail.example.com +short
dig -x 203.0.113.10 +short
nc -vz 203.0.113.10 25
```

Open port 25 in your firewall (`ufw allow 25/tcp`).

---

## OTP detection

A message is treated as OTP when subject/body matches keywords like **otp**, **verification code**, **security code**, **2fa**, **one-time**, etc. The server extracts a 4–10 character code and highlights it in the Discord embed.

Tune detection in playtime's `lib/otp/otpDetect.js` (preferred) or the fallback regexes in `server.js`.

---

## Notes

- **Receive-only** — AUTH is disabled; this server cannot be used as an open relay.
- **Port 25** must be reachable from the public internet.
- Discord webhook rate limit is ~30 messages/minute per channel.
- Discord embed descriptions cap at 4096 chars; longer bodies are truncated in the embed.
- If playtime is not installed, OTP bridge POSTs are skipped silently; Discord forwarding still works.

## Project layout

```
server.js         SMTP server + Discord forwarding + OTP bridge
package.json
package-lock.json
.env.example      Template — copy to .env (gitignored)
.env              Your secrets (local only, never commit)
```
