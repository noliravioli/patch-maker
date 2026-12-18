# Rules for this repo

This repo is public. Security comes first on every push:

1. Before any commit or push, scan for secrets, keys, tokens, passwords and personal info (emails, names, addresses, photo metadata). Run `gitleaks git .` if available.
2. Never commit `.env` files, credentials, or user photos.
3. Author commits with a GitHub noreply email, never a personal address.
4. Escape any user-provided text before putting it in `innerHTML`.
5. Pin third-party scripts to exact versions.
6. The `Secret scan` GitHub Action must pass before merging.
