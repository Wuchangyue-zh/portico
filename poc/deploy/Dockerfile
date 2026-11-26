FROM python:3.11-slim
WORKDIR /app
# REPO_ROOT = server.py 的 parents[4]，因此保持 /app/poc/src 与 /app/specs 的相对布局
COPY specs /app/specs
COPY poc/src /app/poc/src
COPY poc/smoke_mcp.py poc/deploy/entry_with_header_log.py /app/poc/
RUN pip install --no-cache-dir "jsonschema>=4.20" "mcp<2" uvicorn \
 && pip freeze | grep -iE '^(mcp|jsonschema|uvicorn|starlette)==' > /app/versions.txt
ENV PYTHONPATH=/app/poc/src PORTICO_HOST=0.0.0.0 PORTICO_PORT=8099 PYTHONUNBUFFERED=1
RUN useradd -r -u 10001 portico
USER portico
EXPOSE 8099
CMD ["python", "/app/poc/entry_with_header_log.py"]
