FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY kit.mjs google.mjs calendar.mjs rooms.mjs trim.mjs server.mjs ./
COPY public ./public
ENV NODE_NO_WARNINGS=1
CMD ["node", "server.mjs"]
