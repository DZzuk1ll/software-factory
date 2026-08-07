FROM node:24.15.0-alpine
RUN apk add --no-cache git=2.52.0-r0
WORKDIR /workspace
USER 65532:65532
ENTRYPOINT ["node", "/workspace/.sssf-p2/attack-runner.js"]
