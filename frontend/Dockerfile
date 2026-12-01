# Stage 1: Build Next.js Static Export
FROM node:20-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY . .

# Build-time environment variables (en Coolify: marcar como "Build Variable")
ARG NEXT_PUBLIC_API_URL
ARG NEXT_PUBLIC_OAUTH_REDIRECT_URI
ARG NEXT_PUBLIC_ONEDRIVE_CLIENT_ID
ARG NEXT_PUBLIC_GDRIVE_CLIENT_ID

ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_OAUTH_REDIRECT_URI=$NEXT_PUBLIC_OAUTH_REDIRECT_URI
ENV NEXT_PUBLIC_ONEDRIVE_CLIENT_ID=$NEXT_PUBLIC_ONEDRIVE_CLIENT_ID
ENV NEXT_PUBLIC_GDRIVE_CLIENT_ID=$NEXT_PUBLIC_GDRIVE_CLIENT_ID
ENV NEXT_TELEMETRY_DISABLED=1

RUN npm run build

# Stage 2: Serve static export with Nginx
FROM nginx:1.27-alpine AS runner
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/out /usr/share/nginx/html

EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
