#!/bin/sh
# Gemma 4 E2B as a speech model on an NVIDIA GPU, for the embedder's hybrid speech-to-text (embedder/server.py).
# Runs llama.cpp's llama-server on the host (no root, no NVIDIA container runtime needed) as a systemd user
# service, listening only on the meetbot Docker network's gateway address so just the containers reach it.
#
#   sh speech-gpu/setup.sh            # download (~5 GB), install the service, start it, print GEMMA_URL
#   systemctl --user status meetbot-gemma ; journalctl --user -u meetbot-gemma
#
# Needs: an NVIDIA driver (nvidia-smi works), `loginctl enable-linger $USER` so the service survives logout and
# reboot, and the stack up once (so the meetbot network exists). Then set GEMMA_URL in .env and recreate the
# embedder. Without a GPU, skip this: the embedder falls back to IndicConformer + Whisper on the CPU.
set -e
cd "$(dirname "$0")/.."
ROOT=$PWD
DIR=$ROOT/data/llama
REL=${LLAMA_RELEASE:-b12948}
CUDA=${LLAMA_CUDA:-12.8}
MODEL=${GEMMA_GGUF:-gemma-4-E2B-it-Q5_K_M.gguf}       # Q5_K_M ≈ full precision in our benchmark; Q4_0 loses a lot
MODEL_URL=${GEMMA_GGUF_URL:-https://huggingface.co/unsloth/gemma-4-E2B-it-GGUF/resolve/main/$MODEL}
MMPROJ=mmproj-gemma-4-E2B-it-Q8_0.gguf
MMPROJ_URL=https://huggingface.co/ggml-org/gemma-4-E2B-it-GGUF/resolve/main/$MMPROJ
PORT=${GEMMA_PORT:-8095}
NET=${MEETBOT_NETWORK:-meetbot_meetbot}
HOST=${GEMMA_HOST:-$(docker network inspect "$NET" -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}')}
[ -n "$HOST" ] || { echo "no address: start the stack once (docker compose up -d) or set GEMMA_HOST"; exit 1; }
nvidia-smi -L >/dev/null || { echo "nvidia-smi failed: no usable NVIDIA GPU"; exit 1; }

mkdir -p "$DIR/bin"
cd "$DIR"
get() { [ -s "$2" ] || { echo "downloading $2"; curl -fSL --retry 5 -C - -o "$2.part" "$1" && mv "$2.part" "$2"; }; }
GH=https://github.com/ggml-org/llama.cpp/releases/download/$REL
get "$GH/llama-$REL-bin-ubuntu-cuda-$CUDA-x64.tar.gz" llama.tgz
get "$GH/cudart-llama-$REL-bin-ubuntu-cuda-$CUDA-x64.tar.gz" cudart.tgz
[ -d "bin/llama-$REL" ] || tar xzf llama.tgz -C bin
[ -d "bin/cudart-llama-$REL-bin-ubuntu-cuda-$CUDA-x64" ] || tar xzf cudart.tgz -C bin
get "$MODEL_URL" "$MODEL"
get "$MMPROJ_URL" "$MMPROJ"

LIB="$DIR/bin/llama-$REL:$DIR/bin/cudart-llama-$REL-bin-ubuntu-cuda-$CUDA-x64"
mkdir -p "$HOME/.config/systemd/user"
cat > "$HOME/.config/systemd/user/meetbot-gemma.service" <<UNIT
[Unit]
Description=MeetBot speech model: Gemma 4 E2B on the GPU (llama.cpp llama-server)
After=network-online.target

[Service]
WorkingDirectory=$DIR
Environment=LD_LIBRARY_PATH=$LIB
Environment='LLAMA_ARG_CHAT_TEMPLATE_KWARGS={"enable_thinking":false}'
ExecStart=$DIR/bin/llama-$REL/llama-server --jinja -m $DIR/$MODEL --mmproj $DIR/$MMPROJ -ngl 99 -c 4096 --parallel 1 --host $HOST --port $PORT
# the address only exists while Docker's meetbot network does: keep retrying
Restart=always
RestartSec=15

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now meetbot-gemma
systemctl --user restart meetbot-gemma
for i in $(seq 1 90); do curl -sf "http://$HOST:$PORT/health" >/dev/null && break; sleep 1; done
curl -sf "http://$HOST:$PORT/health" >/dev/null && echo "up. Put this in .env and run: docker compose up -d embedder
GEMMA_URL=http://$HOST:$PORT" || { echo "not answering yet: journalctl --user -u meetbot-gemma -n 50"; exit 1; }
