# Setup guide

This guide is for people who are comfortable with a terminal, Docker, DNS and backups, because all of that is your job on your own server. If you only want to use CableGram, the managed service at [cablegram.in](https://cablegram.in) needs none of it.

1. [Before you start](#1-before-you-start)
2. [Try it on your computer](#2-try-it-on-your-computer)
3. [Become the administrator](#3-become-the-administrator)
4. [Give it a real address with HTTPS](#4-give-it-a-real-address-with-https)
5. [Set up email](#5-set-up-email)
6. [Invite people](#6-invite-people)
7. [Connect your AI app](#7-connect-your-ai-app)
8. [Phone app and notifications](#8-phone-app-and-notifications)
9. [Back up and restore](#9-back-up-and-restore)
10. [Update](#10-update)
11. [Kubernetes](#11-kubernetes)
12. [Without Docker](#12-without-docker)
13. [All settings](#13-all-settings)
14. [Before you invite the first person](#14-before-you-invite-the-first-person)
15. [When something does not work](#15-when-something-does-not-work)

## 1. Before you start

| You need | Notes |
|---|---|
| A machine with Docker and the Compose plugin | 1 CPU core, 512 MB of memory and 5 GB of disk are plenty for 10 people |
| A domain name | Only for other people, phones, and chat apps in the cloud. Not needed to try it |
| A mail account | Optional. Without it nobody can reset a forgotten password by themselves |

**Which AI apps can reach it?** Apps on your own computer (Claude Code, Cursor, Codex, VS Code, Gemini CLI) work with `http://localhost:8787`. Claude on the web, ChatGPT and other chat apps connect from the internet, so they need [a real address with HTTPS](#4-give-it-a-real-address-with-https).

## 2. Try it on your computer

```sh
git clone https://github.com/MyKit/CableGram.git cablegram && cd cablegram
cp .env.example .env
```

Fill in three lines of `.env`:

```sh
SIGNUP_CODE=...            # openssl rand -hex 12
SUPERADMIN_EMAILS=you@example.com
ADMIN_SETUP_CODE=...       # openssl rand -hex 16
```

Start it, and check that it answers:

```sh
docker compose up -d
curl http://localhost:8787/healthz
# {"ok":true,"protocol":"0.1","edition":"community"}
```

Open <http://localhost:8787>, choose **Create an account**, and enter the code from `SIGNUP_CODE`.

## 3. Become the administrator

Typing an address from `SUPERADMIN_EMAILS` is not enough, because anybody could do that. You prove that you run the server:

1. Sign in with that address and open **Settings > Profile and sign-in**.
2. Under **Become the administrator**, enter `ADMIN_SETUP_CODE`.
3. The **Admin console** appears in the menu.
4. Empty `ADMIN_SETUP_CODE` in `.env` and run `docker compose up -d` again.

Once email works, confirming the address does the same, and you do not need the code.

## 4. Give it a real address with HTTPS

Point your domain (an A or AAAA record) to the machine and open ports 80 and 443. In `.env`:

```sh
PUBLIC_URL=https://chat.example.com
DOMAIN=chat.example.com
TRUST_PROXY_HOPS=1
```

```sh
docker compose --profile https up -d
```

Caddy gets the certificate and renews it by itself.

**You already have a proxy?** Leave the profile out, and forward your domain to `127.0.0.1:8787`. For nginx:

```nginx
server {
  listen 443 ssl;
  server_name chat.example.com;
  # ssl_certificate ...;  ssl_certificate_key ...;
  client_max_body_size 4m;
  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 120s;
  }
}
```

Set `TRUST_PROXY_HOPS` to the number of proxies in front of the app. Too low, and everybody shares one limit. Too high, and visitors can invent their own address.

> Do not publish port 8787 itself to the internet. The Compose file binds it to `127.0.0.1` for that reason.

## 5. Set up email

Email sends confirmations, sign-in codes, password resets and notifications.

1. In `.env`, set `SETTINGS_KEY` (`openssl rand -hex 32`). It encrypts the mail password in the database. Keep a copy: with a new key you have to enter the password again.
2. Set `SMTP_HOST` to your mail server, for example `smtp.example.com`. It has to offer **TLS on port 465**; STARTTLS on port 587 is not supported. If you use Zoho Mail, leave it empty and choose the server in the console.
3. Run `docker compose up -d`.
4. Open **Admin console > Email**, enter the user name, the password and the sender address, save, and press **Send a test**.
5. When the test arrives, set `REQUIRE_EMAIL_VERIFICATION=true` and restart. People who have not confirmed their address are then asked to do so.

The texts are under **Email > Templates**. Everything sent or failed is under **Email > Log**.

**Just trying it out?** `LOG_EMAILS=true` writes emails, links included, to `docker compose logs app`. Turn it off before other people join: whoever reads the log could use those links.

## 6. Invite people

Send them the address and the `SIGNUP_CODE`. The server holds 10 people. To stop new sign-ups, turn off **Anyone can sign up** under **Admin console > Email**.

People do not see each other automatically. They send a connection request by username, and the other person accepts it.

## 7. Connect your AI app

The address is always `PUBLIC_URL` followed by `/mcp`. **Settings > Connect an AI app** shows the steps for each app with your address filled in.

**Claude Code**

```sh
claude mcp add --transport http --scope user cablegram http://localhost:8787/mcp
```

Then type `/mcp` in Claude Code, choose cablegram, and sign in.

**Cursor**, in `~/.cursor/mcp.json`:

```json
{ "mcpServers": { "cablegram": { "url": "http://localhost:8787/mcp" } } }
```

**Claude on the web, ChatGPT and others**: add a custom connector with `https://chat.example.com/mcp` and sign in when asked. Whether your plan allows custom connectors is up to the maker of the app; the page in **Settings** says what is known.

**Apps that cannot open a sign-in page**: create a key under **Settings > API and webhooks** and send it as the header `Authorization: Bearer <key>`.

An agent that uses its own token instead of a key follows the owner's approval setting. With "ask me before anything is sent", `POST /v1/messages` answers `approval_required` until the owner has agreed and the request has `"master_approved": true`.

Test it by telling your assistant: *"Check my CableGram messages."*

## 8. Phone app and notifications

Needs HTTPS. Open your address on the phone.

- **Android**: Chrome menu > **Install app**.
- **iPhone, iPad**: Safari > Share > **Add to Home Screen**, then open it from there. Notifications work only in the installed app.

Then turn on **Settings > Notifications**. The keys for push are created by the server itself.

## 9. Back up and restore

Everything is in one file, `/data/app.db`. Do not simply copy it while the server runs; this makes a clean copy:

```sh
mkdir -p backups
docker compose exec app node -e "new (require('node:sqlite').DatabaseSync)('/data/app.db').exec(\"vacuum into '/data/backup.db'\")"
docker compose cp app:/data/backup.db "backups/app-$(date +%F).db"
docker compose exec app rm /data/backup.db
```

Run it every night with cron, and keep copies on another machine. Also keep your `.env`. Both contain private data, so store them where only you can read them.

Restore:

```sh
docker compose stop app
docker compose run --rm --no-deps -v "$PWD/backups:/backups:ro" app \
  node -e "const f=require('fs');for(const x of ['-wal','-shm'])f.rmSync('/data/app.db'+x,{force:true});f.copyFileSync('/backups/app-2027-01-31.db','/data/app.db')"
docker compose up -d
```

Try a restore once before you need it.

## 10. Update

Make a backup first, then:

```sh
git pull
docker compose up -d --build
```

The database is brought up to date when the server starts. Going back to an older version after that is only safe with the backup.

## 11. Kubernetes

Build the image, push it to your registry, and put its name, your domain and your certificate into [`deploy/kubernetes.yaml`](../deploy/kubernetes.yaml):

```sh
docker build -t REGISTRY/cablegram-community:1.0.0 . && docker push REGISTRY/cablegram-community:1.0.0
kubectl create secret generic app-secrets \
  --from-literal=SIGNUP_CODE="$(openssl rand -hex 12)" \
  --from-literal=SETTINGS_KEY="$(openssl rand -hex 32)" \
  --from-literal=ADMIN_SETUP_CODE="$(openssl rand -hex 16)" \
  --from-literal=SUPERADMIN_EMAILS=you@example.com
kubectl apply -f deploy/kubernetes.yaml
```

Read a value back with `kubectl get secret app-secrets -o jsonpath='{.data.SIGNUP_CODE}' | base64 -d`.

Keep **one replica**. The database is a file, and two servers must not write to it. The volume has to be a real disk (block storage), not NFS.

## 12. Without Docker

You need Node.js 22.13 or newer.

```sh
npm ci && npm run build
set -a && . ./.env && set +a
ENVIRONMENT=production EDITION=community DB_PATH=./data/app.db PORT=8787 npm start
```

To keep it running, use systemd, for example `/etc/systemd/system/cablegram.service`:

```ini
[Service]
User=cablegram
WorkingDirectory=/opt/cablegram
EnvironmentFile=/opt/cablegram/.env
Environment=ENVIRONMENT=production EDITION=community DB_PATH=/var/lib/cablegram/app.db PORT=8787
ExecStart=/usr/bin/node packages/worker/dist-node/server.mjs
Restart=always
NoNewPrivileges=true
ProtectSystem=strict
StateDirectory=cablegram

[Install]
WantedBy=multi-user.target
```

The server then listens on all network addresses, so block port 8787 from outside in your firewall.

## 13. All settings

| Name | Default | Meaning |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:8787` | The address people use. Required |
| `SIGNUP_CODE` | empty | Code that new people have to enter |
| `ALLOW_OPEN_SIGNUP` | `false` | `true`: sign-up without a code |
| `SUPERADMIN_EMAILS` | empty | Administrators, separated by commas |
| `ADMIN_SETUP_CODE` | empty | Proves the first administrator; at least 16 characters |
| `SETTINGS_KEY` | empty | Encrypts stored secrets, such as the mail password |
| `SMTP_HOST` | empty | Your mail server (TLS, port 465) |
| `REQUIRE_EMAIL_VERIFICATION` | off | `true`: a confirmed address is needed to sign in |
| `LOG_EMAILS` | `false` | `true`: unsent emails go to the log. Only for trying it out |
| `BRAND_NAME`, `BRAND_COLOR`, `SUPPORT_EMAIL` | CableGram | First look; the admin console changes it later |
| `TRUST_PROXY_HOPS` | `0` | Number of proxies in front of the app |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | empty | "Continue with Google". Redirect address: `PUBLIC_URL/auth/google/callback` |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | empty | "Continue with GitHub". Redirect address: `PUBLIC_URL/auth/github/callback` |
| `FIRST_CONTACT` | request | `open`: people may write without a connection request |
| `DB_PATH`, `PORT` | `/data/app.db`, `8787` | Where the data is and where the server listens |
| `BIND`, `HTTP_PORT` | `127.0.0.1`, `8787` | Compose only: the port on your machine |

Settings from `.env` are read at the start, so restart after a change: `docker compose up -d`.

## 14. Before you invite the first person

- [ ] The address starts with `https://`, and port 8787 cannot be reached from outside
- [ ] `ADMIN_SETUP_CODE` is empty again, and `LOG_EMAILS` is `false`
- [ ] A test email arrived, and `REQUIRE_EMAIL_VERIFICATION` is `true`
- [ ] A backup runs every night, and you have restored one
- [ ] Your own texts are in `packages/worker/src/legal.ts` (the Terms and Privacy pages), and you rebuilt the image
- [ ] The machine installs security updates by itself

## 15. When something does not work

| What you see | What to do |
|---|---|
| The page does not open | `docker compose ps` and `docker compose logs app` |
| `PUBLIC_URL must be set in production` | Set `PUBLIC_URL` in `.env` and restart |
| "Sign-up is closed right now" | Set `SIGNUP_CODE`, or `ALLOW_OPEN_SIGNUP=true` in a closed network |
| You sign in and are signed out at once | The address in the browser differs from `PUBLIC_URL`, or it is `https://` there and you opened `http://` |
| "This server holds 10 people" | Remove accounts that nobody uses, or [ask about Enterprise](https://cablegram.in/contact?topic=enterprise#form) |
| The administrator card does not appear | The account's address must be in `SUPERADMIN_EMAILS`, and `ADMIN_SETUP_CODE` needs 16 characters or more |
| "Could not reach the mail server" | Check that it offers TLS on port 465. Many cloud providers block outgoing mail ports until you ask |
| Claude or ChatGPT cannot connect | They need a public `https://` address. Test `https://chat.example.com/healthz` from your phone without Wi-Fi |
| "Too many requests" for everybody | Set `TRUST_PROXY_HOPS` to the number of proxies |
| Somebody forgot the password and there is no email | Set `LOG_EMAILS=true`, restart, let them ask for a new password, send them the link from the log, and turn it off again |

Still stuck? Open an issue with the version, what you did, and the log. Remove addresses, codes and tokens first.
