# WebKit browser signing tests

CI installs Playwright Chromium, Firefox, and WebKit, then runs `npm run test:browser`. The suite labels WebKit coverage as **desktop WebKit** and **WebKit with an iPhone 13 device profile**. That is not a physical iPhone.

Playwright WebKit has no touch-drag API. The WebKit iPhone profile cases draw with pointer input and assert that the signature pad recorded ink and filled `signatureData` before submit. Chromium Android and iPhone device-profile cases draw with CDP `Input.dispatchTouchEvent`.

`BROWSER_TEST_ARTIFACT_DIR` selects the screenshot directory. If it is unset, screenshots go under the operating system temp directory.

## What was run locally

On the Ubuntu environment used for this branch, Playwright 1.49.1 WebKit launched and the browser suite ran without Docker.

Playwright 1.49.1 WebKit did not launch on Debian 13 in an environment without Docker. On that kind of host, WebKit evidence is the CI browser job and the uploaded `browser-signing-<commit>` artifact. This branch keeps the lockfile pin on Playwright 1.49.1.

## Reproduce with Docker when system WebKit libraries are missing

Official Playwright Docker image:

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
- iPhone profile cases labeled as a WebKit device profile, not a physical iPhone
- CI job **Real-browser signing regressions** and the uploaded browser artifact on the pull request checks tab
