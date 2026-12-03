#!/bin/sh
# Run on the server: register the Google Workspace bot user as Attendee's Google Meet bot login.
# Usage: sh google-login.sh bot@example.com
# Uses data/sso/{cert,key}.pem (made once by this script; upload cert.pem to the Workspace SSO profile).
set -e
cd "$(dirname "$0")"
email="$1"; [ -n "$email" ] || { echo "usage: sh google-login.sh <bot email>"; exit 1; }
mkdir -p data/sso
if [ ! -f data/sso/key.pem ]; then
  openssl req -x509 -newkey rsa:2048 -keyout data/sso/key.pem -out data/sso/cert.pem -sha256 -days 3650 -nodes -subj "/CN=MeetBot SSO" 2>/dev/null
  chmod 600 data/sso/key.pem
fi
docker compose exec -T -e BOT_EMAIL="$email" -e SSO_CERT="$(cat data/sso/cert.pem)" -e SSO_KEY="$(cat data/sso/key.pem)" app python manage.py shell -c '
import os
from accounts.models import User
from bots.models import BotLogin, BotLoginGroup, BotLoginPlatform, Project
user = User.objects.get(email="meetbot@localhost")
project = Project.objects.filter(organization=user.organization).order_by("id").first()
group, _ = BotLoginGroup.objects.get_or_create(project=project, platform=BotLoginPlatform.GOOGLE_MEET, name="default")
email = os.environ["BOT_EMAIL"]
login = BotLogin.objects.filter(group=group, email=email).first() or BotLogin(group=group, email=email)
login.workspace_domain = email.split("@")[1]
login.save()
login.set_credentials({"cert": os.environ["SSO_CERT"], "private_key": os.environ["SSO_KEY"]})
BotLogin.objects.filter(group=group).exclude(pk=login.pk).update(is_active=False)
print("google meet bot login:", login.object_id, email)
'
sed -i '/^GOOGLE_LOGIN=/d' .env && echo "GOOGLE_LOGIN=true" >> .env
docker compose up -d --force-recreate gateway >/dev/null && echo "gateway: GOOGLE_LOGIN=true"
host=$(sed -n 's/^PUBLIC_HOST=//p' .env | cut -d' ' -f1)
echo "Workspace admin console › Security › SSO with third-party IdP › Legacy SSO profile:"
echo "  sign-in page URL:  https://${host:-<PUBLIC_HOST>}/bot_sso/google_meet_sign_in"
echo "  sign-out page URL: https://${host:-<PUBLIC_HOST>}/bot_sso/google_meet_sign_out"
echo "  certificate:       $PWD/data/sso/cert.pem"
