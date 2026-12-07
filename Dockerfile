FROM node:24.22.3-trixie-slim AS builder

WORKDIR /usr/local/lib

# Install pnpm (version from Volta config in package.json)
COPY package.json ./
RUN npm install -g pnpm@$(node -p "require('./package.json').volta.pnpm")

COPY package.json pnpm-lock.yaml ./
COPY patches ./patches
RUN pnpm install --frozen-lockfile --quiet

COPY . .

RUN \
  NODE_ENV=production \
  NODE_PATH=/usr/local/lib/node_modules \
  PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/local/lib/node_modules/.bin" \
  pnpm build

# -slim skips buildpack-deps and its dev libraries (imagemagick, libpq, mariadb,
# ...), which craft never uses. Everything the targets need is installed below.
FROM node:24.22.3-trixie-slim

ENV DEBIAN_FRONTEND=noninteractive \
  DOTNET_CLI_TELEMETRY_OPTOUT=1 \
  # See https://github.com/CocoaPods/CocoaPods/issues/6795
  COCOAPODS_ALLOW_ROOT=1 \
  CARGO_HOME=/root/.cargo \
  RUSTUP_HOME=/root/.rustup \
  PATH=${PATH}:/root/.cargo/bin:/opt/flutter/bin:/venv/bin

# Upgrade the packages that come with the base image too: the pinned Node tag
# stops getting rebuilt once a newer Node patch is out.
RUN apt-get -qq update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends \
    apt-transport-https \
    build-essential \
    ca-certificates \
    curl \
    default-jdk-headless \
    dirmngr \
    gnupg \
    git \
    jq \
    python3-packaging \
    python3-venv \
    rsync \
    ruby-full \
    unzip \
    xz-utils \
    maven \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /venv \
  && pip install --upgrade pip --no-cache \
  && pip install twine==6.1.0 pkginfo==1.12.1.2 --no-cache

RUN : \
  && . /etc/os-release \
  && curl -fsSL "https://packages.microsoft.com/config/debian/${VERSION_ID}/packages-microsoft-prod.deb" -o /tmp/packages-microsoft-prod.deb \
  && dpkg -i /tmp/packages-microsoft-prod.deb \
  && rm /tmp/packages-microsoft-prod.deb \
  # Debian 13 no longer ships apt-key, so the Docker key goes in its own keyring
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian ${VERSION_CODENAME} stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update -qq \
  && apt-get install -y --no-install-recommends \
    dotnet-sdk-10.0 \
    docker-ce-cli \
    docker-buildx-plugin \
    erlang \
    elixir \
  && apt-get clean \
  && rm -rf /var/lib/apt/lists/* \
  && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s --  --profile minimal -y \
  && cargo --version \
  && cargo install cargo-hack \
  # Pin CocoaPods version to avoid bugs like https://github.com/CocoaPods/CocoaPods/issues/12081
  && gem install cocoapods -v 1.16.2 --no-document \
  # Install https://github.com/getsentry/symbol-collector
  && symbol_collector_url=$(curl -s https://api.github.com/repos/getsentry/symbol-collector/releases/tags/1.17.0 | \
  jq -r '.assets[].browser_download_url | select(endswith("symbolcollector-console-linux-x64.zip"))') \
  && curl -sL $symbol_collector_url -o "/tmp/sym-collector.zip" \
  && unzip /tmp/sym-collector.zip -d /usr/local/bin/ \
  && rm /tmp/sym-collector.zip \
  && chmod +x /usr/local/bin/SymbolCollector.Console

# https://docs.flutter.dev/get-started/install/linux#install-flutter-manually
RUN curl -fsSL https://storage.googleapis.com/flutter_infra_release/releases/stable/linux/flutter_linux_3.50.1-stable.tar.xz -o /opt/flutter.tar.xz \
  && tar xf /opt/flutter.tar.xz -C /opt \
  && rm /opt/flutter.tar.xz

# https://learn.microsoft.com/en-us/powershell/scripting/install/install-debian
RUN curl -fsSL https://github.com/PowerShell/PowerShell/releases/download/v7.6.10/powershell_7.6.10-1.deb_amd64.deb -o /opt/powershell.deb \
  && dpkg -i /opt/powershell.deb \
  && apt-get install -f \
  && apt-get clean \
  && rm /opt/powershell.deb

# Wrangler CLI for the "cloudflare" target (pinned; pulls the workerd binary)
RUN npm install -g wrangler@4.169.1 \
  && wrangler --version

# craft does `git` things against mounted directories as root
RUN git config --global --add safe.directory '*'

COPY --from=builder /usr/local/lib/dist/craft /usr/local/bin/craft
ARG SOURCE_COMMIT
ENV CRAFT_BUILD_SHA=$SOURCE_COMMIT

ENTRYPOINT ["craft"]
