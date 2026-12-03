# Robô da Automine (Python): conversa, leitura de documentos, análises, contrato e faturas.
# Imagem multi-arquitetura: roda em x86 e em ARM (Oracle Cloud Ampere A1).
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# poppler-utils: texto de PDFs | tesseract-ocr-por: fotos e PDFs escaneados, em português
# libpango + libharfbuzz-subset0: bibliotecas do WeasyPrint para gerar os PDFs (contrato e faturas)
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      poppler-utils tesseract-ocr tesseract-ocr-por \
      libpango-1.0-0 libpangoft2-1.0-0 libharfbuzz-subset0 fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install -r requirements.txt

COPY automine_bot ./automine_bot
COPY certs/trust ./certs/trust
COPY scripts ./scripts

# Usuário sem privilégios (uid 1000, o mesmo do usuário "ubuntu" da VM, dono da pasta data/)
RUN useradd --create-home --uid 1000 automine && mkdir -p /data && chown automine:automine /data
USER automine

ENV APP_ENV=prod DATA_DIR=/data TRUST_DIR=/app/certs/trust BOT_HOST=0.0.0.0 BOT_PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=40s --retries=3 \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"
CMD ["python", "-m", "automine_bot"]
