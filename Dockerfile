# Trellis for a server, in one container.
# Normally started with docker-compose.yml, which puts Caddy (automatic HTTPS)
# in front; see "Run it on a server" in the README.

FROM golang:1.24-alpine AS engine
WORKDIR /src
COPY rebuild/engine/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /trellis-engine .

FROM node:22-slim
ENV PORT=8790 \
    HOST=0.0.0.0 \
    TRELLIS_DATA=/data/trellis.json \
    TRELLIS_ENGINE_BIN=/app/trellis-engine
WORKDIR /app
COPY rebuild/server/ server/
COPY rebuild/ui/ ui/
COPY --from=engine /trellis-engine /app/trellis-engine
COPY rebuild/docker/entrypoint.sh /app/entrypoint.sh
COPY rebuild/docker/trellis-password /usr/local/bin/trellis-password
RUN rm -rf server/test ui/test \
 && chmod 755 /app/entrypoint.sh /usr/local/bin/trellis-password /app/trellis-engine \
 && mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8790
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8790/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/app/entrypoint.sh"]
