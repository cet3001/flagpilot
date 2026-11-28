# Publish checklist (run before the repo goes public)

- [x] Source recovered and reviewed: no credentials, tokens, passcodes, or account-specific secrets anywhere in the tree.
- [x] Single clean commit (fresh history; nothing to squash, no secret ever committed).
- [x] `.dev.vars` is gitignored; only `.dev.vars.example` ships.
- [x] Rotate the Flagsmith org API key: done 2026-11-28 (new admin key flagpilot-agent-2026-11-28 live as Worker secret, verified against the Flagsmith API, old key revoked, vault updated).
- [ ] Calvin approves: public GitHub repo, demo video, and hackathon submission (via main).
- [ ] Push to GitHub only after the two items above.
- [ ] Record the demo video per VIDEO-RUNBOOK.md, with Calvin's real approval tap on camera.
