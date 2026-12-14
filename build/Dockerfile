FROM python:3.12-slim
WORKDIR /app
COPY pyproject.toml ./
COPY backupsite ./backupsite
RUN pip install --no-cache-dir .
ENV PYTHONUNBUFFERED=1
ENTRYPOINT ["backupsite"]
