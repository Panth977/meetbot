#!/bin/sh
# Ship MeetBot to a server over SSH and (re)start it: ./deploy.sh [service…]
# DEPLOY_HOST (ssh host, default "devbox") and DEPLOY_DIR (path under the remote home, default srv/meetbot).
# Secrets live only on the server in $DEPLOY_DIR/.env (never synced).
set -e
cd "$(dirname "$0")"
HOST=${DEPLOY_HOST:-devbox}; DIR=${DEPLOY_DIR:-srv/meetbot}
sh prepare.sh
rsync -az --delete --exclude .env --exclude attendee --exclude data --exclude archive --exclude 'build.log' --exclude .git \
  ./ "$HOST:$DIR/"
ssh "$HOST" "cd ~/$DIR && sh patches/attendee.sh && docker compose build $* && docker compose up -d $* && docker compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'"
