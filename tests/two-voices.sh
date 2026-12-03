#!/bin/sh
# Synthetic meeting: ONE participant ("Meeting Room") with TWO voices taking turns, to test per-line voice
# splitting. Voices come from the local speech service (Kokoro). Run on the server: sh tests/two-voices.sh
set -e
cd "$(dirname "$0")/.."
id=call_$(date +%s | sha1sum | cut -c1-12); dir=archive/$(date +%F)-$id; tmp=$(mktemp -d)
sudo_w() { docker run --rm -i -v "$PWD/archive:/a" alpine sh -c "$1"; }   # archive is root-owned (written by the gateway)
now=$(date +%s%3N)
lines='af_heart|Good morning everyone, let us start with the sales numbers for this week.
am_michael|Thanks. Sales are up twelve percent, mostly from the new air quality sensors.
af_heart|Great. What about the delays on the factory side, are they fixed now?
am_michael|Mostly. Two shipments are still waiting for customs clearance in Mumbai.
af_heart|Okay, please send me the report by Friday so I can share it with the team.
am_michael|Sure, I will send it on Friday morning.'
i=0; t=$now; : > $tmp/utterances.jsonl; mkdir -p $tmp/audio/room
echo "$lines" | while IFS='|' read -r voice text; do
  i=$((i+1))
  docker compose exec -T embedder python -c "
import urllib.request,json,sys
r=urllib.request.urlopen(urllib.request.Request('http://localhost:8090/tts',data=json.dumps({'text':sys.argv[1],'lang':'en','voice':sys.argv[2]}).encode(),headers={'content-type':'application/json'}),timeout=600).read()
sys.stdout.buffer.write(r)" "$text" "$voice" > $tmp/$i.24k.wav < /dev/null
  ffmpeg -nostdin -loglevel error -y -i $tmp/$i.24k.wav -ar 16000 -ac 1 -sample_fmt s16 $tmp/audio/room/$t.wav
  dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 $tmp/audio/room/$t.wav)
  end=$(python3 -c "print(int($t + $dur*1000))")
  echo "{\"participant_uuid\":\"room\",\"name\":\"Meeting Room\",\"start_ms\":$t,\"end_ms\":$end,\"file\":\"audio/room/$t.wav\",\"truth\":\"$voice\"}" >> $tmp/utterances.jsonl
  t=$((end + 800))
done
echo "{\"id\":\"$id\",\"url\":\"test://two-voices\",\"platform\":\"google_meet\",\"state\":\"ended\",\"created_at\":$now,\"joined_at\":$now,\"ended_at\":$now}" > $tmp/call.json
echo '{"room":{"name":"Meeting Room"}}' > $tmp/participants.json
rm -f $tmp/*.24k.wav
docker run --rm -v "$tmp:/src:ro" -v "$PWD/archive:/a" alpine sh -c "mkdir -p /a/$(basename $dir) && cp -r /src/. /a/$(basename $dir)/"
rm -rf $tmp
echo "$id"
