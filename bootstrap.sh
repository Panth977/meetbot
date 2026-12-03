#!/bin/sh
# Run on the server once (and after a database reset): migrate Attendee, create its local user,
# project, API key and Sarvam credential, and write ATTENDEE_API_KEY into .env.
set -e
cd "$(dirname "$0")"
docker compose exec -T app python manage.py migrate --noinput >/dev/null
out=$(docker compose exec -T app python manage.py shell -c "$(cat bootstrap.py)")
echo "$out" | grep -v '^ATTENDEE_API_KEY=' || true
key=$(echo "$out" | sed -n 's/^ATTENDEE_API_KEY=//p')
if [ -n "$key" ]; then
  sed -i '/^ATTENDEE_API_KEY=/d' .env && echo "ATTENDEE_API_KEY=$key" >> .env
  echo "API key written; restarting gateway"
  docker compose up -d --force-recreate gateway >/dev/null
fi
docker compose exec -T app python -c 'import boto3,os
s3=boto3.client("s3",endpoint_url=os.environ["AWS_ENDPOINT_URL"])
names=[b["Name"] for b in s3.list_buckets().get("Buckets",[])]
"recordings" in names or s3.create_bucket(Bucket="recordings")
print("bucket ok")'
