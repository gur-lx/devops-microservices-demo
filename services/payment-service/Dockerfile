# Build context is ./services so the shared helpers in services/shared can be copied in.
FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /app
# Install exactly the locked dependencies; --ignore-scripts blocks install-time scripts from packages.
COPY payment-service/package.json payment-service/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY payment-service/server.js shared/service-kit.js ./
ENV PORT=3006
EXPOSE 3006
# Run as the unprivileged "node" user that ships with the image, not root.
# Log folder (a host folder is mounted here in production); owned by the runtime user.
RUN mkdir -p /app/logs && chown node:node /app/logs
USER node
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- http://localhost:3006/health || exit 1
CMD ["node", "server.js"]
