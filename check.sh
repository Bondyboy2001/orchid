#!/bin/sh
# Quick checks: scripts/check.sh without Playwright and the build (run that before a release).
QUICK=1 exec sh "$(dirname "$0")/scripts/check.sh"
