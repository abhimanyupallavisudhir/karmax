# The images CI pulls by digest, each from the first registry that serves it
# (.github/actions/pull-image). Nothing builds this file: it is a Dockerfile so
# that Dependabot (.github/dependabot.yml) proposes each new digest, as it does
# for the images we build. One Docker Hub official image per FROM line, as
# name:tag@digest. A digest is the same image in every registry that mirrors
# Docker Hub, and docker checks the bytes against it, so any of them will do.
#
# mirror-images.yml copies each one to ghcr.io/<owner>/mirror/<name> (the first
# registry CI tries) when this file changes on master, and weekly. Until a new
# digest's copy is there, CI pulls it from the next registry.
FROM postgres:16@sha256:8c56a5f8982cf54400049fdfa1887ac6c3894f9a3c2e1c96646a69a7b9751084
