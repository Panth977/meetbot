FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json kit.mjs google.mjs meetingdata.mjs drive.mjs server.mjs ./
COPY public ./public
ENV NODE_NO_WARNINGS=1
CMD ["node", "server.mjs"]
