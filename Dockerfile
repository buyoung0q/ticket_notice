FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
COPY ticketcgv/ ./ticketcgv/
COPY scripts/ ./scripts/
COPY examples/ ./examples/
RUN mkdir -p /app/runtime/cgv && chown -R pwuser:pwuser /app
USER pwuser
ENV CGV_BROWSER_CHANNEL=chromium CGV_RUNTIME_DIR=/app/runtime/cgv
CMD ["node", "scripts/ticketcgv.mjs", "watch"]
