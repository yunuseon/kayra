FROM node:24.22.1-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53
WORKDIR /app
COPY . .
RUN npm install --no-audit --no-fund --silent pg@8.23.1
CMD ["node", "server.mjs"]
