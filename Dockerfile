# ---- build ----
# Full Debian image for the build stage: it has python, make, g++ and CA certificates,
# so native modules can compile if a prebuilt binary is not available.
FROM node:22-bookworm AS build
WORKDIR /app
ENV npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false
COPY package.json package-lock.json ./
# Print npm's debug log if the clean install fails, then fall back to a regular install.
RUN npm ci || (echo "---- npm ci failed, debug log ----"; tail -n 80 /root/.npm/_logs/*-debug-0.log; npm install)
COPY . .
RUN npm run build && npm prune --omit=dev

# ---- run ----
FROM node:22-bookworm-slim
ENV NODE_ENV=production PORT=3000 DATABASE_PATH=/data/twiggy.db
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/data ./data
COPY --from=build /app/src/db/schema.sql ./src/db/schema.sql
COPY package.json ./
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD node -e "fetch('http://localhost:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/server.js"]
