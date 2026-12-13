# Small, non-root image (~60 MB). Build from the project root:
#   docker build -f deploy/Dockerfile -t calls-dashboard:1.0 .
FROM node:22-alpine
ENV NODE_ENV=production DATA_DIR=/data PORT=8080 BIND_ADDRESS=0.0.0.0 TRUST_PROXY=true
WORKDIR /app
COPY --chown=root:root package.json ./
COPY --chown=root:root src ./src
COPY --chown=root:root public ./public
COPY --chown=root:root scripts ./scripts
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD wget -qO- http://127.0.0.1:8080/api/health || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/index.js"]
