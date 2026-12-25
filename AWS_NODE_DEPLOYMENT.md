# Automatic Node deployment

GitHub Actions runs on a repository-scoped self-hosted runner installed as a
system service on the existing TezCall EC2 instance. The runner stays connected
to GitHub independently of this computer, an `aws login` session, or this chat.
It deploys only when a Node source or container build file changes on `main`.

The workflow checks out the committed release without root `.env` files, then
calls `/usr/local/sbin/tezcall-deploy-node` through a restricted `sudo` rule.
That root-owned helper creates a clean source archive, excludes `.env*`, `.git`,
and `node_modules`, and invokes the root-owned EC2 rollback helper. The helper
rebuilds only `agent-node`, checks `http://127.0.0.1:5000/api/health`, and
restores the previous source and container if the health check fails. The
production environment file remains on the host.

The runner does not need AWS user credentials or an AWS OIDC role for this
deploy: it runs on the target EC2 host and uses its local Docker Compose setup.
If a workflow step needs AWS APIs later, the instance profile provides
temporary EC2 role credentials without depending on a user's CLI session.

## One-time runner setup

From the `agent-node` repository, authenticate with `aws login` and `gh auth
login`, then run:

```bash
./scripts/bootstrap-node-runner.sh
```

This one-time bootstrap registers the runner with a single-use GitHub token,
downloads the official Linux x64 runner, verifies its SHA-256 digest, installs
the two root-owned deployment helpers, and starts the service. The temporary
AWS and GitHub login sessions are only used for bootstrap. Future deployments
do not depend on them.

The runner service is registered to the private `pvcube66/agent-node`
repository, runs as an unprivileged `github-runner` user, and has the custom
label `tezcall-prod`. It is not granted Docker group access. Its only elevated
operation is the fixed, root-owned Node deployment command. The runner is
configured as a system service so it restarts after an EC2 reboot.

The workflow is restricted to pushes on `main`; it has no pull-request trigger.
Keep the repository private and restrict who can push to `main`, because
self-hosted runners execute repository workflow code on the EC2 host.

This runner is used because the current AWS managed project policy blocks
creating an IAM OIDC provider in this account. It avoids changing that policy
or switching the account plan.
