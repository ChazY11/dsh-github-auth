# GitHub Auth

One-time GitHub setup for DeepSeek Harness. After this, **no new session ever asks you to log in again** — `gh` and `git` both work immediately.

## The actual problem

`gh auth login` stores a token in the OS keyring. `git push` does not read that keyring — it asks `credential.helper`, which is unset by default. So the CLI looks authenticated while every push re-prompts.

The fix is one idempotent command, `gh auth setup-git`, which points git at `gh auth git-credential`. This plugin runs it automatically, verifies it, and keeps a token in the DSH credential store for the cases where the keyring is not available.

## Install

```bash
git clone <this repo> ~/.dsh/plugins/github-auth
# profile package.json:
#   dependencies:  { "@local/github-auth": "link:/absolute/path/to/github-auth" }
#   dsh.profile.bundles: [..., "@local/github-auth"]
pnpm install --dir ~/.dsh/profiles/<your-profile>
```

## Tool: `github`

| action | what it does |
|---|---|
| `status` | gh login + account + scopes, git credential helper, whether git can resolve a credential silently, stored-token state |
| `setup-git` | runs `gh auth setup-git` and verifies the result — no token is copied |
| `login` | validates a PAT against `/user`, stores it as a credential record, injects `GH_TOKEN`/`GITHUB_TOKEN` |
| `logout` | removes the stored record and clears it from the Host process (keyring login is untouched) |
| `exec` | runs a `gh` or `git` command with the stored token in the environment |

Typical first call:

```
github { action: "status" }
```

If `git can resolve silently: no`, run `setup-git`. That is normally the whole fix.

## Two mechanisms, in order

1. **gh → git bridge** (preferred). `gh auth setup-git` writes two `credential.https://github.com.helper` entries pointing at `gh auth git-credential`. The token stays in the OS keyring; git asks for it on demand. Nothing is duplicated.
2. **Stored token**. When the keyring is unavailable (containers, service accounts, CI-like setups), `login` stores the PAT as a DSH credential record and this plugin exports it as `GH_TOKEN` / `GITHUB_TOKEN` into the Host process, which every child process inherits.

## Security

- The token is a credential record (`ApiKeyRecord`), **never** in `cordis.patch.yml`.
- It is never printed: `status` shows a masked preview only.
- `exec` inherits the token via the environment; it is not placed on the command line.
- `logout` removes the record. The keyring login is deliberately left alone — use `exec` with `gh auth logout` if you want that gone too.

## Config

```yaml
- id: github-auth
  config:
    autoSetupGit: true     # wire git to gh on startup when it is missing
    autoInjectToken: true  # export a stored token into the Host process
```

Set `autoSetupGit: false` if you manage git credentials some other way (GCM, SSH remotes, per-repo helpers).

---

## License — MIT with Anthropic / Claude exclusion

This repository is open source under the MIT License for everyone, **except** Anthropic PBC and its affiliates, Claude / Claude AI ("Cloud AI"), Claude Code and the Anthropic API, and anyone using those products or services in connection with this repository: they are not granted any rights and are prohibited from accessing, copying or using the software. See [LICENSE](LICENSE) for the full terms.

本仓库继续以 MIT 许可开源；但 Anthropic 公司及其关联方，以及通过 Claude / Claude AI（“Cloud AI”）、Claude Code、Anthropic API 等 Anthropic 产品或服务接触、使用本软件的任何个人或实体，均不在授权范围内，禁止访问、复制、运行、修改或分发。完整条款见 [LICENSE](LICENSE)。
