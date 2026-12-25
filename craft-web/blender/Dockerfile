# syntax=docker/dockerfile:1
# Blender in the browser (https://github.com/HeyPuter/blender-wasm) as a craft app: upstream's
# prebuilt site, the page scripts of craft-web/remote, and bridge.py, which lets an MCP client
# drive the open Blender through craft-mcp. Build from craft-web/:
#   docker build -f blender/Dockerfile -t hayone/blender:remote .
ARG NGINX_VERSION=1.28-alpine
FROM alpine:3.23 AS site
# Upstream publishes every build as an asset of the release 1.0.0; the checksum pins one.
ARG BUILD=blender8-1
ARG SHA256=a2ea27d43657450d2fb3309f5e453bf103e35442e0281ccb362b5689555b4d91
RUN apk add --no-cache curl python3
RUN curl -fsSL --retry 3 -o /tmp/site.tar.gz "https://github.com/HeyPuter/blender-wasm/releases/download/1.0.0/$BUILD.tar.gz" \
    && echo "$SHA256  /tmp/site.tar.gz" | sha256sum -c - \
    && mkdir /site && tar -xzf /tmp/site.tar.gz -C /site --strip-components=1 --no-same-owner && rm /tmp/site.tar.gz
COPY remote/ /build/remote/
COPY blender/ /build/blender/
RUN python3 /build/blender/prepare.py /site && python3 /build/remote/inject.py blender /site \
    && find /site -type f \( -name '*.js' -o -name '*.css' -o -name '*.html' -o -name '*.json' \) -exec gzip -9 -k {} \;

FROM nginx:${NGINX_VERSION}
COPY blender/nginx.conf /etc/nginx/nginx.conf
COPY --chmod=755 craft-start.sh /craft-start.sh
COPY --from=site --chown=nginx:nginx /site/ /usr/share/nginx/html/
LABEL org.opencontainers.image.title=blender \
      org.opencontainers.image.description="Blender in the browser (blender-wasm), drivable over MCP" \
      org.opencontainers.image.source=https://github.com/hayone1/Docker_Images \
      org.opencontainers.image.licenses=GPL-3.0-or-later
USER nginx
EXPOSE 8080
ENTRYPOINT []
CMD ["/craft-start.sh"]
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
    CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
