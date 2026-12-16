# One image, two processes: the web app and the 24/7 worker (see docker-compose.yml).
#FROM node:22-slim
FROM public.ecr.aws/docker/library/node:22-slim
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm i --no-audit --no-fund
COPY . .
ENV NITRO_PRESET=node-server NODE_ENV=production
RUN npm run build
ENV HELIOS_DATA_DIR=/data PORT=3000 HOST=0.0.0.0
VOLUME /data
EXPOSE 3000
# default = web + worker in ONE container (what Render/Railway/Fly need).
# docker-compose.yml overrides this to run them as separate services.
CMD ["node", "scripts/start-all.mjs"]
