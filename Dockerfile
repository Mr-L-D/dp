FROM node:24-alpine

WORKDIR /app

# 服务端零运行时依赖：只需要源码和 Node 24（默认支持 TypeScript 类型擦除）
COPY package.json ./
COPY packages ./packages
COPY apps ./apps

ENV PORT=80
EXPOSE 80

# 云托管会探活 /healthz
CMD ["node", "apps/server/src/main.ts"]
