# Google verification public-site changes

Scope: approved Studio public landing, legal routes, and 24 owner-supplied cover references already versioned in this repository. The public site does not enable YouTube publishing; it is currently under development on a separate existing branch. Contact supplied by owner: nose@beatgaler.com. No OAuth, account, backend, database or deployment configuration changes.

Before deployment: verify public artwork usage rights and the operator's legal identity, confirm data retention and deletion processes and legal text against production, run Web build and route tests, and ensure current main matches the intended active release. Google OAuth verification and YouTube API audit remain separate tasks. Public legal text has no draft label. Do not imply the YouTube feature is already live.

Validation: npm ci; npm run build:web; npx vitest run tests/component-dom/webExperience.test.tsx --environment jsdom; node scripts/test-public-operations-pages.mjs --dist. Deploy only via scripts/aws/deploy.sh from a validated, pushed main.
