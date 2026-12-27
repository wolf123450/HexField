#!/usr/bin/env bash
# Create the VM, its fixed IP address and the firewall rule.
# Usage: PROJECT=<project-id> ./gcp-create.sh
# Safe to run again after a failure: it skips what exists.
# Creates billable resources: see "Costs" in README.md.
set -euo pipefail

PROJECT=${PROJECT:?set PROJECT to the GCP project ID}
ZONE=${ZONE:-us-central1-a} # free tier: us-west1, us-central1 or us-east1
REGION=${ZONE%-*}
# Not NAME: WSL sets that to the computer's name.
VM_NAME=${VM_NAME:-hexfield}

gc() { gcloud --project "$PROJECT" --quiet "$@"; }

# create <kind> <name> <location flags...> -- <create flags...>
create() {
  local kind=$1 name=$2 where=()
  shift 2
  while [[ $1 != -- ]]; do where+=("$1"); shift; done
  shift
  if [[ -n $(gc compute "$kind" list --filter "name=$name" --format "value(name)") ]]; then
    echo "$kind $name exists, skipped"
  else
    gc compute "$kind" create "$name" "${where[@]}" "$@"
  fi
}

gc services enable compute.googleapis.com

# Standard network tier: 200 GiB of free outbound traffic per month, instead
# of 1 GiB on the default Premium tier.
create addresses "$VM_NAME-ip" --region "$REGION" -- --network-tier STANDARD
ip=$(gc compute addresses describe "$VM_NAME-ip" --region "$REGION" --format 'value(address)')

create firewall-rules "$VM_NAME-web" -- --allow tcp:80,tcp:443 --target-tags "$VM_NAME-web"

# No service account: a break-in on the VM gives no access to the project.
create instances "$VM_NAME" --zone "$ZONE" -- \
  --machine-type e2-micro \
  --image-family debian-12 --image-project debian-cloud \
  --boot-disk-type pd-standard --boot-disk-size 30GB \
  --address "$ip" --network-tier STANDARD \
  --tags "$VM_NAME-web" \
  --shielded-secure-boot \
  --no-service-account --no-scopes

echo "VM ready in zone $ZONE. Point the domain's A record at $ip"
