# Two stages: build a static Go binary, ship it alone on scratch.
FROM golang:1.25-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY *.go ./
COPY web ./web
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /factory-view .

FROM scratch
COPY --from=build /factory-view /factory-view
USER 65532:65532
EXPOSE 8080 8081
ENTRYPOINT ["/factory-view"]
