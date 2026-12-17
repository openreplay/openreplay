# Tag "2025" stays for compatibility:
# - v1.24/v1.25 charts run this image as the MinIO server.
# - Newer charts use it as the mc client (bash + mc) for migrations.
FROM cgr.dev/chainguard/wolfi-base

RUN apk add --no-cache 'minio>=0.20250000' mc openssl bash tini && \
  mkdir -p /bitnami/minio/data /home/nonroot && \
  chown -R 1001:1001 /bitnami/minio/data /home/nonroot

ENV HOME=/home/nonroot
ENV MINIO_ROOT_USER=""
ENV MINIO_ROOT_PASSWORD=""

USER 1001

ENTRYPOINT ["/sbin/tini", "--", "minio", "server", "/bitnami/minio/data"]
