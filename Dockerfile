# Playwright's official image ships Chromium + all the OS-level deps it
# needs preinstalled, which is by far the easiest way to run this in a
# container.
FROM mcr.microsoft.com/playwright:v1.48.0-jammy

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

ENV NODE_ENV=production
ENV FMG_HEADLESS=true
ENV FMG_OUTPUT_DIR=/app/fmg-output
ENV PORT=8787

EXPOSE 8787

CMD ["node", "dist/http.js"]
