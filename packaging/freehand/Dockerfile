FROM ubuntu:24.04
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    bash ca-certificates curl file git procps python3 python3-venv xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --shell /bin/bash freehand \
    && chmod 700 /home/freehand \
    && printf '[user]\ndefault=freehand\n' > /etc/wsl.conf
ARG FREEHAND_VERSION=0.1.1
ARG FREEHAND_WHEEL_SHA=e783c7e925eb9fe56126dea1547d934169630e975f547ee8bdb51ae140da62d3
RUN python3 -m venv /opt/freehand \
    && /opt/freehand/bin/pip download --no-deps --only-binary=:all: --dest /tmp "freehand-ai==$FREEHAND_VERSION" \
    && wheel="/tmp/freehand_ai-${FREEHAND_VERSION}-py3-none-any.whl" \
    && printf '%s  %s\n' "$FREEHAND_WHEEL_SHA" "$wheel" | sha256sum -c - \
    && /opt/freehand/bin/pip install --no-cache-dir "$wheel" \
    && rm -f "$wheel" \
    && ln -s /opt/freehand/bin/freehand /usr/local/bin/freehand \
    && install -d -o freehand -g freehand /home/freehand/.local /home/freehand/.local/bin \
    && ln -s /opt/freehand/bin/freehand /home/freehand/.local/bin/freehand \
    && /opt/freehand/bin/freehand --version
COPY model-relay.py /opt/piweb-freehand/model-relay.py
COPY --chmod=0755 wsl-open.py /usr/local/bin/xdg-open
ENV PYTHONUNBUFFERED=1
