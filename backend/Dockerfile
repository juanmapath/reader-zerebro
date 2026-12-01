FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install
COPY tsconfig.json server.ts ./
EXPOSE 4000
CMD ["npm", "run", "start"]
