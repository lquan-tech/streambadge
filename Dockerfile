FROM node:24-trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 python3-venv ffmpeg ca-certificates fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/streambadge
ENV PATH="/opt/venv/bin:${PATH}" PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY requirements-vps.txt ./
RUN python3 -m venv /opt/venv && pip install --no-cache-dir -r requirements-vps.txt
COPY Streamer/package*.json ./Streamer/
RUN npm ci --prefix Streamer --ignore-scripts --no-fund --no-audit --maxsockets=2
COPY Streamer/*.js Streamer/background.h264 ./Streamer/
COPY Watcher/*.py ./Watcher/
COPY session.py vps.py ./
USER node
ENTRYPOINT ["python", "vps.py"]
