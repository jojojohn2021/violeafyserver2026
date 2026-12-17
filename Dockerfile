FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY dist ./dist

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

# Default entrypoint is main CRM API; override CMD per Cloud Run service:
#   violeafy-api              -> ["node", "dist/server.cjs"]
#   violeafy-whatsapp-worker  -> ["node", "dist/workerServer.cjs"]
#   violeafy-whatsapp-webhook -> ["node", "dist/webhookServer.cjs"]
#   violeafy-whatsapp-events  -> ["node", "dist/eventsServer.cjs"]
CMD ["node", "dist/server.cjs"]
