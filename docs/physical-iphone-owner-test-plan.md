# Physical iPhone test plan (owner only)

Short plan for testing invitation signing from Mail, QR signing with touch, and PDF download on a real iPhone. Do not use production or real customer data.

## Goal

Confirm three flows on a real iPhone (Safari / Mail):

1. Open a signature invitation from Mail and finish signing
2. Join or sign through a studio QR code using touch drawing
3. Download the final PDF and open it

## Safe setup (homelab / Windows PC)

Use a disposable test environment on your LAN, not the live site.

1. On the Windows PC or a Proxmox VM, run a local copy of the app pointed at an empty test database and a local SMTP sink (or a catch-all test mailbox you control).
2. Put HTTPS in front of that instance. Safari and modern Mail clients expect a trusted certificate for cookies and secure pages. Options that stay on your LAN:
   - A reverse proxy on Proxmox (Caddy/nginx) with a certificate for a lab hostname
   - Or a tunnel that terminates HTTPS and forwards to the lab host
3. Point a phone-friendly hostname at the lab host (LAN DNS, hosts file on a jump box, or your tunnel hostname). Avoid raw `http://192.168.x.x` if cookies or secure flags reject it.
4. Create only fake users and fake songs. Never import production exports or real contributor emails.

## Cookies, CSRF, and origin

- Keep CSRF protection on, matching production.
- Sign and recover only through normal Safari / Mail navigation and native form submits. Do not inject Origin or Referer headers.
- The signing pages must be served over the same HTTPS origin the phone opens. Mixed content or an HTTP redirect chain that drops to another host will break cookies or CSRF.

## Getting test email onto the phone

Pick one:

- Configure the lab app’s SMTP to a sink you can read on the PC, then forward the invitation HTML link to yourself (AirDrop, Messages, or a private note) and open it in Safari on the iPhone
- Or use a dedicated test mailbox on the phone (iCloud/Gmail) and send lab mail only to that address

Open links from Mail with Safari when prompted so the session stays in a real browser context.

## Test script

1. **Invitation from Mail:** Create a two-person sheet on the lab site. Receive the invite. On the iPhone, open the link, draw a signature with a finger, submit, confirm success text and that the sheet progresses.
2. **QR with touch:** On a laptop/tablet in the room, show the studio QR page. On the iPhone, scan, identify with the test email, draw with touch, submit. Confirm the signature is stored.
3. **PDF download:** After completion, open the emailed download link (or vault download) on the iPhone, confirm the PDF opens and shows the song title and signatures you expect.

## Stop conditions

- Stop if you are about to touch production credentials, production databases, or real customer addresses
- Stop if HTTPS or cookie errors appear and you would need to weaken security to continue — fix the lab TLS/origin setup instead

## Afterward

Wipe the lab database or discard the VM snapshot. No production deploy is part of this plan.
