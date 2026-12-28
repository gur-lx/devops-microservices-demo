# Build context is ./services so the shared helpers in services/shared can be copied in.
FROM node:20-alpine
# Pull in Alpine security fixes released after the base image was built.
# APK_REFRESH changes daily (set by Jenkins) so Docker re-runs the upgrade instead of reusing a stale cached layer.
ARG APK_REFRESH=none
RUN apk upgrade --no-cache
ENV NODE_ENV=production
WORKDIR /app
# Install exactly the locked dependencies; --ignore-scripts blocks install-time scripts from packages.
COPY payment-service/package.json payment-service/package-lock.json ./
# npm/npx/yarn are only needed for this install step. Their bundled dependencies carry CVEs and the
# container runs `node server.js`, so remove them from the final image.
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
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
