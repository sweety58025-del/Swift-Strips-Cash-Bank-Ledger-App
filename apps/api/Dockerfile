FROM node:24-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY . .
RUN npm run build

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/src/vendor-account-security.ts ./src/vendor-account-security.ts
COPY --from=build /app/prisma.config.ts ./prisma.config.ts
EXPOSE 10000
CMD ["sh", "-c", "npm run db:migrate && exec node dist/index.js"]
