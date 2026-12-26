FROM python:3.12-slim
RUN useradd -m -u 10001 sandbox && mkdir -p /workspace && chown 10001:10001 /workspace
RUN pip install --no-cache-dir pandas openpyxl requests
USER 10001
WORKDIR /workspace
CMD ["sleep", "infinity"]