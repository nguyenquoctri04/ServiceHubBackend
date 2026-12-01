# syntax=docker/dockerfile:1

FROM node:20-alpine AS dev

ENV NODE_ENV=development
ENV NODE_OPTIONS="--max-old-space-size=384"

WORKDIR /usr/src/app

RUN apk add --no-cache openssl font-dejavu

COPY package*.json ./

# npm ci bình thường — để các native addon (bcrypt, prisma) tự download
# prebuilt binary đúng platform (Linux/Alpine x64).
# Sau đó xóa @swc/core vì nó chỉ cần cho dev local (Windows), binary
# Windows sẽ không chạy được trên Linux và gây lỗi SIGBUS.
RUN --mount=type=cache,target=/root/.npm \
    npm ci \
    && rm -rf node_modules/@swc/core node_modules/@swc/core-win32-x64-msvc \
              node_modules/@swc/cli

COPY . .

# NestJS cần ghi dist
RUN mkdir -p /usr/src/app/dist \
    && chmod 755 /usr/src/app/dist

ARG APP_NAME
ENV APP_NAME=${APP_NAME}

# Generate Prisma Client nếu service có Prisma
RUN if [ -f "apps/${APP_NAME}/prisma/schema.prisma" ]; then \
      npx prisma generate --schema=apps/${APP_NAME}/prisma/schema.prisma; \
    fi

CMD ["sh", "-c", "node_modules/.bin/nest start ${APP_NAME}"]

FROM dev AS prod
ENV NODE_ENV=production
RUN npx nest build ${APP_NAME}
CMD ["sh", "-c", "node dist/apps/${APP_NAME}/main"]
