#!/usr/bin/env bash
# Create the VM, its fixed IP address and the firewall rule.
# Usage: PROJECT=<project-id> ./gcp-create.sh
# Creates billable resources: see "Costs" in README.md.
set -euo pipefail

PROJECT=${PROJECT:?set PROJECT to the GCP project ID}
REGION=${REGION:-us-central1} # free tier: us-west1, us-central1 or us-east1
ZONE=${ZONE:-$REGION-a}
NAME=${NAME:-hexfield}

gc() { gcloud --project "$PROJECT" --quiet "$@"; }

gc services enable compute.googleapis.com

# Standard network tier: 200 GiB of free outbound traffic per month, instead
# of 1 GiB on the default Premium tier.
gc compute addresses create "$NAME-ip" --region "$REGION" --network-tier STANDARD
ip=$(gc compute addresses describe "$NAME-ip" --region "$REGION" --format 'value(address)')

gc compute firewall-rules create "$NAME-web" --allow tcp:80,tcp:443 --target-tags "$NAME-web"

# No service account: a break-in on the VM gives no access to the project.
gc compute instances create "$NAME" --zone "$ZONE" \
  --machine-type e2-micro \
  --image-family debian-12 --image-project debian-cloud \
  --boot-disk-type pd-standard --boot-disk-size 30GB \
  --address "$ip" --network-tier STANDARD \
  --tags "$NAME-web" \
  --shielded-secure-boot \
  --no-service-account --no-scopes

echo "VM ready. Point the domain's A record at $ip"
