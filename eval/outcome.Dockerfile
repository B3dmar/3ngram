# SPDX-License-Identifier: Apache-2.0
# A clean machine for the agent-outcome eval (#800): Node, a pinned Claude Code and this repository,
# built. No plugin, hook or setting from the host reaches it. See outcome.compose.yml.
FROM node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN npm install -g --ignore-scripts pnpm@11.29.0
RUN npm install -g @anthropic-ai/claude-code@2.1.358 && claude --version
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm --filter "@3ngram/server..." build
USER node
