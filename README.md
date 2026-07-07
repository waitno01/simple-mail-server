# smtp-discord

A tiny SMTP server (Node.js) that accepts incoming email on port 25 and forwards
each message to Discord via webhooks.

- **Inbox webhook** — every email that arrives.
- **OTP webhook** — only emails detected as OTP / verification-code mails.

The server attaches the raw `.eml` so you never lose anything, and small
attachments are forwarded too (within Discord's 8 MB per-file limit).

---

## 1. Install

You need **Node.js 18+** and a server (VPS, droplet, etc.) with a **public IPv4**
that can listen on port **25**. Most home / consumer ISPs block port 25 and many
clouds block it too (AWS, GCP, Azure) — use a provider that allows it (Hetzner,
OVH, DigitalOcean with a request, Vultr, Linode, etc.).

```bash
cd /root/smtp-discord
npm install
cp .env.example .env
# edit .env if you want to change the domain or webhooks
```

Open port 25 in your firewall:

```bash
ufw allow 25/tcp     # if you use ufw
# or
iptables -I INPUT -p tcp --dport 25 -j ACCEPT
```

If something else is already listening on port 25 (Postfix, sendmail, exim),
stop & disable it first:

```bash
systemctl stop postfix && systemctl disable postfix
systemctl stop exim4   && systemctl disable exim4
systemctl stop sendmail && systemctl disable sendmail
```

---

## 2. Run

Foreground (test):

```bash
node server.js
```

You should see:

```
[smtp] listening on 0.0.0.0:25 as mail.example.com
```

### Run as a service with systemd

Create `/etc/systemd/system/smtp-discord.service`:

```ini
[Unit]
Description=smtp-discord
After=network.target

[Service]
Type=simple
WorkingDirectory=/root/smtp-discord
ExecStart=/usr/bin/node /root/smtp-discord/server.js
Restart=always
RestartSec=5
# Allow node to bind privileged port 25 without running as root:
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true
User=root

[Install]
WantedBy=multi-user.target
```

Then:

```bash
systemctl daemon-reload
systemctl enable --now smtp-discord
journalctl -u smtp-discord -f
```

### Or with PM2

```bash
npm i -g pm2
pm2 start server.js --name smtp-discord
pm2 save
pm2 startup
```

---

## 3. DNS setup (the important part)

Let's say:

- Your domain is `example.com`
- The server's **public IPv4** is `203.0.113.10`
- You want mail to arrive at addresses like `anything@example.com`
- Your mail host will be called `mail.example.com`

You need **3 records** at minimum.

### A — `A` record for the mail host

| Type | Name              | Value          | TTL  |
| ---- | ----------------- | -------------- | ---- |
| A    | `mail`            | `203.0.113.10` | 3600 |

(If your DNS UI wants the full name, that's `mail.example.com`.)

If you have IPv6, also add:

| Type | Name   | Value             | TTL  |
| ---- | ------ | ----------------- | ---- |
| AAAA | `mail` | `2001:db8::10`    | 3600 |

### B — `MX` record for the domain

| Type | Name | Priority | Value               | TTL  |
| ---- | ---- | -------- | ------------------- | ---- |
| MX   | `@`  | `10`     | `mail.example.com.` | 3600 |

The trailing dot matters in some DNS UIs (Cloudflare adds it automatically).

If you also want a subdomain to receive mail, e.g. `inbox.example.com`,
add another MX:

| Type | Name    | Priority | Value               |
| ---- | ------- | -------- | ------------------- |
| MX   | `inbox` | `10`     | `mail.example.com.` |

### C — `PTR` (reverse DNS) — *do this at your VPS provider*

In your VPS / cloud provider's panel, set the **reverse DNS (PTR)** of
`203.0.113.10` to `mail.example.com`. This is set on the IP, not in your
domain's DNS zone. Without a matching PTR a lot of senders will refuse to
deliver to you.

Verify with:

```bash
dig -x 203.0.113.10 +short
# should print: mail.example.com.
```

### D — SPF (recommended, even for receive-only)

Tells the world your domain doesn't send mail (so spoofers get blocked):

| Type | Name | Value          |
| ---- | ---- | -------------- |
| TXT  | `@`  | `v=spf1 -all`  |

If you also send mail from this server, use:
`v=spf1 mx -all`

### E — DMARC (optional but smart)

| Type | Name      | Value                                                 |
| ---- | --------- | ----------------------------------------------------- |
| TXT  | `_dmarc`  | `v=DMARC1; p=reject; rua=mailto:postmaster@example.com` |

### Verify everything

From any machine:

```bash
dig MX example.com +short
# 10 mail.example.com.

dig A mail.example.com +short
# 203.0.113.10

dig -x 203.0.113.10 +short
# mail.example.com.
```

Then from another box, send yourself a test:

```bash
swaks --to test@example.com --server mail.example.com
```

Or just register on any random site with `whatever@example.com` and watch
Discord light up.

---

## 4. How OTP detection works

A message is treated as an OTP if either:

- the subject contains words like **otp / verification / verify / 2fa / passcode / one-time**, or
- the body contains an OTP-style keyword (e.g. _"your code is", "verification code", "security code", "login code"_)

When that's true, the server tries to extract the code (looks for `123456`,
`code: ABC123`, etc.) and ships the message to the **OTP webhook** in addition
to the inbox webhook. The detected code is highlighted at the top of the embed.

You can tune the regexes in `detectOtp()` inside `server.js`.

---

## 5. Notes & gotchas

- **Port 25 must be reachable from the public internet.** Test with
  `nc -vz your.server.ip 25` from another network.
- **No TLS is required** for receiving mail; senders that want STARTTLS will
  get plaintext fallback. To enable STARTTLS, set `TLS_KEY_PATH` /
  `TLS_CERT_PATH` in `.env` (e.g. Let's Encrypt certs for `mail.example.com`).
- **Authenticated submission (port 587) is intentionally disabled** — this
  server only *receives*, it doesn't relay. That's by design so it can never
  be abused as an open relay.
- Discord caps webhook embed descriptions at 4096 chars; longer bodies are
  truncated, but the full raw `.eml` is attached so nothing is lost.
- Discord webhooks have a per-channel rate limit (≈30 messages / minute).
  If you expect high volume, run two channels or batch.
