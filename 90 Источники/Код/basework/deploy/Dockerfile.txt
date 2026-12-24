ARG BASE_IMAGE=sha256:385495eb7845a573414eb9a48180f39b213687757b9e0b77dc098088af39ad3d
FROM ${BASE_IMAGE}
USER root
RUN python -c "import shutil; shutil.rmtree('/workspace')"
WORKDIR /workspace/backend
COPY backend/ /workspace/backend/
COPY frontend-release/ /workspace/frontend-release/
ENV PYTHONPATH=/workspace/backend PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
USER 10001:10001
ENTRYPOINT ["gunicorn"]
