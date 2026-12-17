# Currents Desk for a server, in one container.
# Normally started with docker-compose.yml, which puts Caddy (automatic HTTPS)
# in front; see "Run it on a server" in the README.

FROM golang:1.24-alpine AS engine
WORKDIR /src
COPY rebuild/engine/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /currents-engine .

FROM node:22-slim
ENV PORT=8790 \
    HOST=0.0.0.0 \
    CURRENTS_DATA=/data/desk.json \
    CURRENTS_ENGINE_BIN=/app/currents-engine
WORKDIR /app
COPY rebuild/server/ server/
COPY rebuild/ui/ ui/
COPY --from=engine /currents-engine /app/currents-engine
COPY rebuild/docker/entrypoint.sh /app/entrypoint.sh
COPY rebuild/docker/desk-password /usr/local/bin/desk-password
RUN rm -rf server/test ui/test \
 && chmod 755 /app/entrypoint.sh /usr/local/bin/desk-password /app/currents-engine \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8790/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/entrypoint.sh"]
