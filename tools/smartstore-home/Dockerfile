# syntax=docker/dockerfile:1.7
# Optional overlay for an approved environment only. The existing image is unchanged.
ARG APP_IMAGE
ARG GO_IMAGE
FROM ${GO_IMAGE} AS client
WORKDIR /build
COPY tools/smartstore-home/go.mod tools/smartstore-home/go.sum ./
RUN go mod download && go mod verify
COPY tools/smartstore-home/*.go ./
RUN CGO_ENABLED=0 go build -mod=readonly -trimpath -o /out/smartstore-home .
FROM ${APP_IMAGE}
COPY --chmod=0555 --from=client /out/smartstore-home /usr/local/bin/smartstore-home
