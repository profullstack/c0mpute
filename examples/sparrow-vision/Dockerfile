# Sparrow (github.com/Solenvo/sparrow, Apache-2.0) as a c0mpute app:
# object detection, instance masks and COCO classes over HTTP, on CPU.
FROM python:3.12-slim

ARG SPARROW_VERSION=1.0.5

RUN pip install --no-cache-dir torch==2.9.1 torchvision==0.24.1 \
      --index-url https://download.pytorch.org/whl/cpu \
 && pip install --no-cache-dir "sparrow-vision==${SPARROW_VERSION}"

RUN useradd --create-home --uid 10001 sparrow
USER sparrow
WORKDIR /home/sparrow

# Bake the weights into the image: Sparrow downloads them and checks their
# SHA-256 on first use, so do that at build time, not on a node at request time.
RUN python -c "from sparrow import Sparrow; Sparrow('sparrow')"

EXPOSE 8000
CMD ["sparrow", "serve", "--model", "sparrow", "--host", "0.0.0.0", "--port", "8000"]
