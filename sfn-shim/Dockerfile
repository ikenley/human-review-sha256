# Lambda image for the Step Functions shim.
# Build from the repo root so the client package is in the context:
#   docker build -f sfn-shim/Dockerfile -t human-review-sfn-shim .

FROM public.ecr.aws/lambda/nodejs:26.2026.12.07.15 AS builder

WORKDIR /build

# npm >= 12 is required by devEngines and the supply chain settings in .npmrc
RUN npm install -g npm@12.2.0

# Dependencies first, for layer caching. The shim depends on ../client.
COPY client/package*.json client/.npmrc client/
RUN cd client && npm ci
COPY sfn-shim/package*.json sfn-shim/.npmrc sfn-shim/
RUN cd sfn-shim && npm ci

COPY client client
COPY sfn-shim sfn-shim
RUN cd sfn-shim && npm run build

# Runtime: just the bundle. The AWS SDK is inside it, pinned by the lockfile.
FROM public.ecr.aws/lambda/nodejs:26.2026.12.07.15 AS runtime

COPY --from=builder /build/sfn-shim/dist/ ${LAMBDA_TASK_ROOT}/

ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION
CMD ["index.handler"]
