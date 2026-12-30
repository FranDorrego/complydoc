# syntax=docker/dockerfile:1
#
# The API, the workers and the cleaner: one image, three commands.
# Built from the repository root so complydoc is installed from this checkout:
#
#   docker build -f server/Dockerfile -t pdf-sanitizer-app .

FROM python:3.12-slim

ENV PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    COMPLYDOC_HOME=/opt/complydoc

# complydoc itself, with ONNX Runtime to read names without PyTorch.
WORKDIR /src
COPY pyproject.toml README.md LICENSE ./
COPY src/complydoc ./src/complydoc
COPY server/requirements.txt /tmp/requirements.txt
RUN pip install ".[onnx]" -r /tmp/requirements.txt

# The name model (people and organisations, seven languages, about 305 MB), put in
# the image so a running container downloads nothing. Build with NAME_MODEL="" to
# leave it out: identifiers with a fixed shape are still masked, names are not.
ARG NAME_MODEL=veil-mini
RUN if [ -n "$NAME_MODEL" ]; then complydoc download-model "$NAME_MODEL" --onnx; fi

RUN useradd --create-home --uid 1000 app \
    && mkdir -p /data \
    && chown app:app /data
WORKDIR /app
COPY server/app ./app

ENV HOME=/tmp DATA_DIR=/data
USER app
VOLUME ["/data"]
EXPOSE 8000
CMD ["uvicorn", "app.api:app", "--host", "0.0.0.0", "--port", "8000", "--no-server-header"]
