FROM mcr.microsoft.com/playwright:v1.65.1-noble
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends util-linux xvfb xauth && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund
COPY ticketcgv/ ./ticketcgv/
COPY scripts/ ./scripts/
COPY examples/ ./examples/
RUN chmod +x /app/scripts/container-entrypoint.sh && mkdir -p /app/runtime/cgv && chown -R pwuser:pwuser /app
USER pwuser
ENV CGV_BROWSER_CHANNEL=chromium CGV_RUNTIME_DIR=/app/runtime/cgv
ENTRYPOINT ["/app/scripts/container-entrypoint.sh"]
CMD ["xvfb-run", "-a", "node", "scripts/ticketcgv.mjs", "watch", "--visible"]
