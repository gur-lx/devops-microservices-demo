# Build context is ./services so the shared helpers in services/shared can be copied in.
FROM node:20-alpine
ENV NODE_ENV=production
WORKDIR /app
# Install exactly the locked dependencies; --ignore-scripts blocks install-time scripts from packages.
COPY notification-service/package.json notification-service/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY notification-service/server.js shared/service-kit.js ./
ENV PORT=3007
EXPOSE 3007
# Run as the unprivileged "node" user that ships with the image, not root.
USER node
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- http://localhost:3007/health || exit 1
CMD ["node", "server.js"]
