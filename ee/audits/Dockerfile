FROM python:3.13-alpine

RUN apk add --no-cache tini

RUN addgroup -g 1001 -S openreplay && \
  adduser -S -D -H -u 1001 -h /work -s /sbin/nologin -G openreplay openreplay

WORKDIR /work
COPY requirements.txt requirements.txt
RUN pip install --no-cache-dir -r requirements.txt && \
  rm -rf /usr/local/lib/python3.13/site-packages/pip \
    /usr/local/lib/python3.13/site-packages/pip-*.dist-info \
    /usr/local/lib/python3.13/ensurepip \
    /usr/local/bin/pip /usr/local/bin/pip3 /usr/local/bin/pip3.*

COPY --chown=openreplay:openreplay . .

ARG GIT_SHA=""
ENV GIT_SHA=${GIT_SHA} \
  AUDITS_AI=false \
  AUDITS_MELONADE=false \
  AUDITS_PDF=false \
  AUDIT_DB=direct \
  PYTHONUNBUFFERED=1 \
  PYTHONDONTWRITEBYTECODE=1

USER openreplay
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["python", "main.py"]
