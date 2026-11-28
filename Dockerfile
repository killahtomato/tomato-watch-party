FROM node:20-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg curl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json* ./
COPY config.json* ./
RUN npm install --production

COPY server/ ./server/
RUN cd server && npm install --production

COPY client/ ./client/
RUN cd client && npm install && npm run build

COPY mobile/ ./mobile/
RUN cd mobile && npm install && npm run build

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/app/server/data

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS http://localhost:3000/ || exit 1

CMD ["npm", "start"]
