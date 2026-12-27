# Deploying the default server

This sets up `hexfield-server` on a small Google Cloud (GCP) VM, behind Caddy
for TLS, with Cloudflare's TURN service for relayed connections. An hourly check
sends an alert at 80% of the free allowances.

| File | Purpose |
|---|---|
| `build.sh` | Builds the server in Docker and packs it with the files below |
| `gcp-create.sh` | Creates the VM, its fixed IP address and the firewall rule |
| `install.sh` | Installs or updates everything on the VM |
| `Caddyfile` | TLS and the reverse proxy to the server |
| `server.env.example` | Server settings, including the Cloudflare TURN key |
| `usage.env.example`, `usage.py` | Usage check and alerts |

## Costs

Checked in December 2026. Check them again before you deploy:
[GCP free tier](https://docs.cloud.google.com/free/docs/free-cloud-features),
[GCP network prices](https://cloud.google.com/vpc/network-pricing),
[Cloudflare TURN](https://developers.cloudflare.com/realtime/turn/faq/).

| Item | Free per month | After that |
|---|---|---|
| VM | One `e2-micro` in us-west1, us-central1 or us-east1, with a 30 GB standard disk | — |
| VM's IPv4 address | Possibly not free, see below | $0.005 per hour, about $3.60 per month |
| VM's outbound traffic | 200 GiB on the Standard network tier, which `gcp-create.sh` uses (only 1 GiB on Premium) | $0.085 per GiB |
| Cloudflare TURN | 1,000 GB sent to clients | $0.05 per GB |

Google's network price list gives only one free hour per month for an IPv4
address in use, and the free tier page does not mention addresses. Expect to pay
for it until your first bill shows otherwise.

**The alerts do not stop anything.** Anyone can create a HexField identity and
get TURN credentials from the server, so a misuse of the relay can cost money. To
stop it, delete the TURN key in the Cloudflare dashboard. Nobody can then get new
credentials, but open relays may continue for a while, so check that the traffic
stops.

## You need

- A GCP project with billing enabled
- A Cloudflare account with Realtime enabled
- A domain name, or a subdomain of one, for example `rendezvous.example.com`
- A shell with `gcloud`, Docker and this repository. Google Cloud Shell has the
  first two.

## Steps

### 1. Set a budget alert

In the GCP console, open **Billing > Budgets & alerts** and create a budget, for
example $5 per month. GCP then sends you an email when the costs reach it.

### 2. Create the VM

```bash
cd server/deploy
PROJECT=your-project-id ./gcp-create.sh
```

If the zone has no free `e2-micro`, run it again with another one, for example
`ZONE=us-central1-b`, and use that zone in step 3 too.

The script prints the VM's IP address. Create a DNS **A record** for your domain
with that address. If the DNS is at Cloudflare, set the record to **DNS only**
(grey cloud). Wait until the name resolves:

```bash
dig +short rendezvous.example.com
```

### 3. Build and install

```bash
./build.sh
gcloud compute scp out/hexfield-deploy.tar.gz hexfield: --project your-project-id --zone us-central1-a
gcloud compute ssh hexfield --project your-project-id --zone us-central1-a
```

On the VM:

```bash
tar xzf hexfield-deploy.tar.gz
cd hexfield-deploy
sudo ./install.sh rendezvous.example.com
```

### 4. Add the Cloudflare TURN key

In the Cloudflare dashboard, open **Realtime > TURN Server** and create a key. On
the VM, enter its ID and API token, then restart the server:

```bash
sudo nano /etc/hexfield/server.env
sudo systemctl restart hexfield-server
```

### 5. Turn on the usage alerts

1. In Cloudflare, under **My Profile > API Tokens**, create a token with only the
   permission **Account > Account Analytics > Read**.
2. Choose where alerts go: an [ntfy](https://ntfy.sh) topic with a name that is
   hard to guess, or a Discord or Slack webhook.
3. Enter both, and your Cloudflare account ID, on the VM:

   ```bash
   sudo nano /etc/hexfield/usage.env
   ```

4. Set `ALERT_PERCENT=0` in the same file and run the check. Every item must
   arrive as an alert, and the log must show a number for the TURN traffic:

   ```bash
   sudo systemctl start hexfield-usage
   journalctl -u hexfield-usage -n 20
   ```

5. Set `ALERT_PERCENT` back to `80`.

The usage check cannot tell you that the VM itself is down. For that, create an
uptime check with an email alert in GCP (**Monitoring > Uptime checks**) for
`https://rendezvous.example.com/health`.

### 6. Check it

```bash
curl https://rendezvous.example.com/health
```

This must print `ok`. Then enter `https://rendezvous.example.com` in the app under
**Settings > Network** on two computers, and join through an invite.

## Update the server

Run `./build.sh`, copy the archive to the VM and run `install.sh` again, as in
step 3. The database and the settings are kept. Connected clients reconnect by
themselves.

## Operation

| Task | Command on the VM |
|---|---|
| Server log | `journalctl -u hexfield-server` |
| Certificate problems | `journalctl -u caddy` |
| Current usage | `sudo systemctl start hexfield-usage; journalctl -u hexfield-usage -n 20` |
| Back up the database | `sudo apt-get install sqlite3; sudo sqlite3 /var/lib/hexfield/server.db ".backup /root/server-backup.db"` |

- By default the log does not record who connects. `RUST_LOG=hexfield_server=info`
  in `server.env` turns that on; use it only to find a problem.
- The VM installs updates by itself and restarts at 09:00 UTC when one needs it.
- The server has only an IPv4 address: GCP's Standard tier has no IPv6. Phones on
  IPv6-only networks reach it through their provider's NAT64.
