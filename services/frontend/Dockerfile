# Build context is ./services (see Jenkinsfile / docker-compose.yml).
# nginx build that runs as an unprivileged user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:alpine
# Pull in Alpine security fixes released after the base image was built (needs root; drop back to nginx user).
USER root
# APK_REFRESH changes daily (set by Jenkins) so Docker re-runs the upgrade instead of reusing a stale cached layer.
ARG APK_REFRESH=none
RUN apk upgrade --no-cache
USER 101
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY frontend/*.html frontend/*.css frontend/*.js /usr/share/nginx/html/
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ || exit 1
