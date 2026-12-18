# The deriver: the converter host that makes thumbnails, previews and the
# text search reads of people's files (wiki ops/deriver; features/project-files § Thumbnails and
# previews). libvips, poppler, ffmpeg and LibreOffice parse untrusted uploads,
# so they run here and never in the app's container, which holds the vault key,
# the database URL and the object store's keys. This image gets no secret and no
# data: compose gives it no network, a read-only root, a scratch volume of its
# own for each job's files, and one directory shared with the app that holds
# sockets only (the bytes of a file and of its outputs travel over them).
#
# Built on the host by deploy/karmax (build_images), like PostgreSQL and Caddy,
# and only when this file or the converter host changed: its image carries the
# hash of both (karmax.deriver-source), and an unchanged hash builds nothing.
# The base is the app's own, pinned by digest, so the two share its layers.
FROM node:22-bookworm-slim@sha256:43ac6c60b8f89723f746e8a92ce91abd5017e627ce1ddfe4238355d3a30b772c

# No recommends: no X, no Java, no LibreOffice extensions. The metric-compatible
# fonts (Liberation, Carlito, Caladea) keep Word's and PowerPoint's line breaks.
# Text for search (C5b): poppler's pdftotext (in poppler-utils) and tesseract for
# OCR with English, German, French, Spanish, Portuguese and Italian — ≈16 MB in
# all: its library is in the image already (ffmpeg's OCR filter needs it).
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      libvips-tools poppler-utils ffmpeg \
      libreoffice-core-nogui libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      fonts-dejavu-core fonts-liberation2 fonts-crosextra-carlito fonts-crosextra-caladea \
      tesseract-ocr tesseract-ocr-eng tesseract-ocr-deu tesseract-ocr-fra tesseract-ocr-spa tesseract-ocr-por tesseract-ocr-ita \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* \
    && useradd --uid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin karmax \
    && mkdir -p /opt/deriver /run/derive /var/lib/deriver/scratch \
    && chown karmax:karmax /run/derive /var/lib/deriver/scratch && chmod 700 /run/derive /var/lib/deriver/scratch

COPY src/world/derive/converter-host.mjs /opt/deriver/converter-host.mjs
# The app's user (deploy/Dockerfile): the sockets are 0600, shared by uid.
USER karmax
ENV HOME=/tmp \
    KARMAX_DERIVE_SOCKET=/run/derive/host.sock \
    KARMAX_DERIVE_SCRATCH=/var/lib/deriver/scratch
# Every converter on a made-up file of its kind: an image whose tools do not work is never started.
RUN node /opt/deriver/converter-host.mjs --self-test

ARG KARMAX_DERIVER_SOURCE=
LABEL karmax.deriver-source=$KARMAX_DERIVER_SOURCE
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 CMD ["node", "/opt/deriver/converter-host.mjs", "--ping"]
CMD ["node", "/opt/deriver/converter-host.mjs"]
