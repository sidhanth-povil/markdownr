# Monthly maintenance

On the 1st of each month GitHub runs every check and opens an issue with this list.

- [ ] **Checks are green.** If `npm audit` failed, a library that ships in the extension has a known hole. Fix that first.
- [ ] **Merge the Dependabot pull request** once its checks pass.
- [ ] **Read new store reviews and GitHub issues.** Every page that converts badly becomes a test before it's fixed.
- [ ] **Capture five real pages** in the built extension: a news article, a Wikipedia page, a docs page with code, a journal paper, and something behind a login. Use the toolbar icon, the shortcut and the right-click menu.
- [ ] **Permissions are unchanged**, or the README, `PRIVACY.md`, `docs/privacy.html` and store listing all say why.
- [ ] **Release if anything users would notice changed:** raise the version in `package.json`, run `npm run package`, upload `build/chrome-mv3-prod.zip`.

A security hole doesn't wait for the 1st. Fix and release it straight away.

GitHub turns off scheduled runs in a public repo after 60 days without activity. If no issue appears, turn the Checks workflow back on in the Actions tab.
