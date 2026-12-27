#!/usr/bin/env bash
# Build the server for the VM and pack it with the files install.sh needs.
# An e2-micro has too little memory to compile it itself. Needs Docker.
# Output: server/deploy/out/hexfield-deploy.tar.gz
set -euo pipefail
cd "$(dirname "$0")"

rm -rf out
mkdir -p out/hexfield-deploy
docker build --platform linux/amd64 -t hexfield-server ..
container=$(docker create --platform linux/amd64 hexfield-server)
trap 'docker rm "$container" >/dev/null' EXIT
docker cp "$container:/usr/local/bin/hexfield-server" out/hexfield-deploy/

cp install.sh Caddyfile ./*.service ./*.timer ./*.env.example usage.py out/hexfield-deploy/
tar -C out -czf out/hexfield-deploy.tar.gz hexfield-deploy
echo "Built $(pwd)/out/hexfield-deploy.tar.gz"
