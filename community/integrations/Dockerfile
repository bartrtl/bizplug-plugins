# Every adapter in this folder in one small image, for any host that runs containers.
#
# Node runs the TypeScript sources as they are: nothing is installed and nothing is built. The image holds Node and
# the files below, and no package from a registry.
#
#   docker build -t bizplug-adapters .                                  from community/integrations
#   docker run --rm -p 8787:80 --env-file <your variables> bizplug-adapters
#   docker run ... bizplug-adapters node lodgify/src/server.ts          one adapter alone, at the root of its address
#
# The variables are in kit/README.md (Deploy). Only a MongoDB store needs a package, its driver:
#   docker build --build-arg MONGODB=mongodb@6 -t bizplug-adapters .
#
# The adapters write no file (unless STORE_URL names one), so the container can run as any user and read-only:
#   docker run --rm --user node --read-only -e PORT=8080 -p 8787:8080 --env-file <your variables> bizplug-adapters
FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
ARG MONGODB=""
RUN if [ -n "$MONGODB" ]; then npm install --no-save --no-audit --no-fund "$MONGODB"; fi
COPY kit/package.json kit/
COPY kit/src kit/src
COPY guesty/package.json guesty/
COPY guesty/src guesty/src
COPY hospitable/package.json hospitable/
COPY hospitable/src hospitable/src
COPY lodgify/package.json lodgify/
COPY lodgify/src lodgify/src
COPY server.mts ./
# Vercel sends traffic to port 80 unless PORT says otherwise.
ENV PORT=80
EXPOSE 80
CMD ["node", "server.mts"]
