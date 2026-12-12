# Community MinIO is source-only; build its pinned official release independently.
FROM golang:1.27.5-alpine3.24@sha256:73ccbb50bd7aee45389a12248d61e76f144a841429551fd6208201b535b09868 AS build

RUN apk add --no-cache ca-certificates git
WORKDIR /src/minio

RUN git init . && \
    git remote add origin https://github.com/minio/minio.git && \
    git fetch --depth=1 origin 9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a && \
    git checkout --detach FETCH_HEAD && \
    test "$(git rev-parse HEAD)" = "9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a"

ENV CGO_ENABLED=0 \
    GOTOOLCHAIN=local

# Use upstream's build flags with the fixed release time, not the build time.
RUN go mod download && \
    go mod verify && \
    release_ldflags="$(MINIO_RELEASE=RELEASE go run buildscripts/gen-ldflags.go 2025-10-15T17:29:55Z)" && \
    go build -mod=readonly -tags kqueue -trimpath -ldflags "$release_ldflags" -o /out/minio . && \
    /out/minio --version

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

LABEL org.opencontainers.image.source="https://github.com/minio/minio" \
      org.opencontainers.image.revision="9e49d5e7a648f00e26f2246f4dc28e6b07f8c84a" \
      org.opencontainers.image.version="RELEASE.2025-10-15T17-29-55Z"

RUN apk add --no-cache ca-certificates wget && mkdir -p /data

COPY --from=build /out/minio /usr/local/bin/minio
COPY --from=build /src/minio/LICENSE /src/minio/NOTICE /src/minio/CREDITS /usr/share/licenses/minio/

EXPOSE 9000 9001
VOLUME ["/data"]

ENTRYPOINT ["/usr/local/bin/minio"]
CMD ["server", "/data"]
