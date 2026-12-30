# WebKit browser signing tests

CI installs Playwright Chromium, Firefox, and WebKit, then runs `npm run test:browser`. The suite labels WebKit coverage as **desktop WebKit** and **WebKit with an iPhone device profile** (touch drawing). That is not a physical iPhone.

## Reproduce on Debian when system WebKit libraries are missing

Official Playwright Docker image (recommended on Debian 13 and similar hosts):

```bash
docker run --rm -it -v "$PWD":/work -w /work mcr.microsoft.com/playwright:v1.49.1-jammy \
  bash -lc 'npm ci && npx playwright install webkit && npm run test:browser'
```

Or the repo helper (same image tag pinned to the Playwright version in `package.json`):

```bash
npm run test:browser:webkit:docker
```

## What to look for

- Test names mentioning `WebKit` or `webkit`
- iPhone profile cases labeled as WebKit device profile / touch drawing (not “physical iPhone”)
- CI job **Real-browser signing regressions** on the pull request checks tab
