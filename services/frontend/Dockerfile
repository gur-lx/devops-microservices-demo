# Build context is ./services (see Jenkinsfile / docker-compose.yml).
# nginx build that runs as an unprivileged user (uid 101) and listens on 8080.
FROM nginxinc/nginx-unprivileged:alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY frontend/*.html frontend/*.css frontend/*.js /usr/share/nginx/html/
EXPOSE 8080
FROM nginx:alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY index.html /usr/share/nginx/html/index.html
COPY docs.html /usr/share/nginx/html/docs.html
COPY style.css /usr/share/nginx/html/style.css
COPY docs.css /usr/share/nginx/html/docs.css
COPY app.js /usr/share/nginx/html/app.js
COPY login.html login.css login.js theme-init.js session.js portal.js admin.html admin.css admin.js /usr/share/nginx/html/

EXPOSE 80

HEALTHCHECK --interval=15s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8080/ || exit 1
