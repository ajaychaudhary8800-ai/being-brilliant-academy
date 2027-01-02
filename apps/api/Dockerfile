# syntax=docker/dockerfile:1.7
FROM node:22-alpine AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NODE_OPTIONS=--max-old-space-size=3072
RUN corepack enable
WORKDIR /workspace
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
RUN --mount=type=cache,id=pnpm-api,target=/pnpm/store pnpm install --frozen-lockfile --prod=false --filter @bba/api...
# Fail closed unless the installed dotenv v16.6.1 README exactly matches the
# independently reviewed upstream placeholder-only document. Remove before
# copying dependencies to the final runtime image (not in a later OCI layer).
COPY scripts/schoolos-v5-prune-approved-dependency-docs.mjs /usr/local/lib/schoolos-v5-prune-approved-docs.mjs
RUN node /usr/local/lib/schoolos-v5-prune-approved-docs.mjs
COPY apps/api apps/api
RUN pnpm --filter @bba/api prisma:generate
RUN pnpm --filter @bba/api exec tsc -p tsconfig.json --noCheck

FROM node:22-alpine AS runtime
ARG SCHOOLOS_BUILD_REVISION=unattested
LABEL org.opencontainers.image.revision=$SCHOOLOS_BUILD_REVISION
ENV NODE_ENV=production PORT=4000
RUN apk add --no-cache tini curl su-exec imagemagick poppler-utils tesseract-ocr tesseract-ocr-data-eng font-dejavu font-urw-base35 rsvg-convert \
    && command -v rsvg-convert >/dev/null && tesseract --list-langs | grep -qx eng \
    && addgroup -S app && adduser -S -G app app && mkdir -p /data/storage && chown app:app /data/storage
WORKDIR /workspace
COPY --from=build --chown=app:app /workspace/package.json /workspace/pnpm-lock.yaml /workspace/pnpm-workspace.yaml ./
COPY --from=build --chown=app:app /workspace/node_modules ./node_modules
COPY --from=build --chown=app:app /workspace/apps/api/node_modules ./apps/api/node_modules
COPY --from=build --chown=app:app /workspace/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=app:app /workspace/apps/api/dist ./apps/api/dist
COPY --from=build --chown=app:app /workspace/apps/api/prisma ./apps/api/prisma
COPY --from=build --chown=app:app /workspace/apps/api/scripts ./apps/api/scripts
COPY --chown=app:app docs/legal-sales ./docs/legal-sales
COPY --chown=app:app config ./config
COPY --chmod=755 apps/api/docker-entrypoint.sh /usr/local/bin/bba-api-entrypoint
# Windows Docker Desktop checkouts may supply CRLF despite LF Git blobs.
# Canonicalize this executable inside the image and fail the build if invalid;
# do not depend solely on a developer's git core.autocrlf setting.
RUN sed -i 's/\r$//' /usr/local/bin/bba-api-entrypoint \
    && /bin/sh -n /usr/local/bin/bba-api-entrypoint \
    && test -x /usr/local/bin/bba-api-entrypoint
WORKDIR /workspace/apps/api
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD curl -fsS http://127.0.0.1:4000/health/ready || exit 1
ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/bba-api-entrypoint"]
CMD ["node", "scripts/start-production.mjs"]
