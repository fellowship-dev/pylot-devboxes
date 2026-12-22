#!/bin/bash
# Explicit deterministic SECURITY QUALIFICATION, run by the existing recipe start hook.
# No model request, credential read, auth header, repository write, or execution endpoint.
# Configure only QUAL_SECURITY_* nonsecret scope + existing DEVBOX_PROXY_URL.
# Source and recipe must be separately frozen/admitted; ready/log output is NOT acceptance.
set -euo pipefail
node "$(dirname "$0")/qualification-security.mjs" launch
