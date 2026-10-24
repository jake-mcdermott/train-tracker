#!/usr/bin/env bash
# Send the app to the server and (re)start it. Run from your PC, in the
# train-tracker folder:
#   SERVER=1.2.3.4 ./deploy/push.sh
# The first run also installs the container service.
set -euo pipefail
: "${SERVER:?Set SERVER to the server IP, e.g. SERVER=1.2.3.4 ./deploy/push.sh}"
cd "$(dirname "$0")/.."

echo "== Copying files to $SERVER"
rsync -az --delete \
  --exclude node_modules --exclude '**/node_modules' --exclude web/dist --exclude .git --exclude data \
  ./ "trains@$SERVER:app/"

echo "== Building and restarting on the server"
ssh "trains@$SERVER" '
  set -e
  cd ~/app
  podman build -t trains .
  cp deploy/trains.container ~/.config/containers/systemd/trains.container
  systemctl --user daemon-reload
  systemctl --user restart trains
  sleep 3
  curl -fsS http://127.0.0.1:3100/trains/api/health && echo
'
echo "== Done"
