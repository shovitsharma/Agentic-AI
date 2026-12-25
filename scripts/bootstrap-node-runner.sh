#!/usr/bin/env bash
set -Eeuo pipefail

readonly AWS_REGION=ap-southeast-2
readonly AWS_ACCOUNT_ID=619648596356
readonly EC2_INSTANCE_ID=i-080d40bc689646772
readonly REPOSITORY=pvcube66/agent-node

for command_name in aws gh jq git base64; do
  if ! command -v "$command_name" >/dev/null 2>&1; then
    echo "Required command is missing: $command_name" >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel)"
CALLER_ACCOUNT="$(aws sts get-caller-identity --query Account --output text)"
if [[ "$CALLER_ACCOUNT" != "$AWS_ACCOUNT_ID" ]]; then
  echo "AWS CLI is authenticated to account $CALLER_ACCOUNT, expected $AWS_ACCOUNT_ID." >&2
  exit 1
fi

RUNNER_RELEASE="$(gh api repos/actions/runner/releases/latest)"
RUNNER_ASSET="$(jq -cer '[.assets[] | select(.name | test("^actions-runner-linux-x64-[0-9.]+\\.tar\\.gz$")) | select(.digest | startswith("sha256:"))] | first' <<<"$RUNNER_RELEASE")"
RUNNER_URL="$(jq -r .browser_download_url <<<"$RUNNER_ASSET")"
RUNNER_SHA256="$(jq -r .digest <<<"$RUNNER_ASSET" | sed 's/^sha256://')"

# This token is single-use and expires after one hour. Never print it.
RUNNER_TOKEN="$(gh api --method POST "repos/$REPOSITORY/actions/runners/registration-token" --jq .token)"
DEPLOY_ROOT_B64="$(base64 < "$REPO_ROOT/scripts/deploy-node-aws-root.sh" | tr -d '\n')"
DEPLOY_HELPER_B64="$(base64 < "$REPO_ROOT/.github/scripts/deploy-node-on-ec2.sh" | tr -d '\n')"

printf -v REMOTE_SCRIPT \
  'set -Eeuo pipefail\nRUNNER_URL=%q\nRUNNER_SHA256=%q\nRUNNER_TOKEN=%q\nDEPLOY_ROOT_B64=%q\nDEPLOY_HELPER_B64=%q\nREPO_URL=https://github.com/%s\nRUNNER_DIR=/opt/actions-runner\nif id github-runner >/dev/null 2>&1 || [[ -e "$RUNNER_DIR/.runner" ]]; then echo "A TezCall GitHub runner already exists; refusing duplicate setup." >&2; exit 1; fi\nuseradd --system --create-home --home-dir /home/github-runner --shell /bin/bash github-runner\ninstall -d -o github-runner -g github-runner -m 0750 "$RUNNER_DIR"\ninstall -d -o root -g root -m 0755 /usr/local/lib/tezcall\nprintf "%%s" "$DEPLOY_ROOT_B64" | base64 --decode > /usr/local/sbin/tezcall-deploy-node\nchown root:root /usr/local/sbin/tezcall-deploy-node\nchmod 0755 /usr/local/sbin/tezcall-deploy-node\nprintf "%%s" "$DEPLOY_HELPER_B64" | base64 --decode > /usr/local/lib/tezcall/deploy-node-on-ec2.sh\nchown root:root /usr/local/lib/tezcall/deploy-node-on-ec2.sh\nchmod 0755 /usr/local/lib/tezcall/deploy-node-on-ec2.sh\nprintf "github-runner ALL=(root) NOPASSWD: /usr/local/sbin/tezcall-deploy-node\\n" > /etc/sudoers.d/tezcall-github-runner\nchmod 0440 /etc/sudoers.d/tezcall-github-runner\nvisudo -cf /etc/sudoers.d/tezcall-github-runner >/dev/null\ncd "$RUNNER_DIR"\ncurl --fail --silent --show-error --location --retry 3 "$RUNNER_URL" -o /tmp/actions-runner-linux-x64.tar.gz\nprintf "%%s  %%s\\n" "$RUNNER_SHA256" /tmp/actions-runner-linux-x64.tar.gz | sha256sum --check --status\ntar -xzf /tmp/actions-runner-linux-x64.tar.gz -C "$RUNNER_DIR"\nrm -f /tmp/actions-runner-linux-x64.tar.gz\nchown -R github-runner:github-runner "$RUNNER_DIR"\nrunuser -u github-runner -- "$RUNNER_DIR/config.sh" --unattended --url "$REPO_URL" --token "$RUNNER_TOKEN" --name tezcall-prod-node --labels tezcall-prod --work _work\n"$RUNNER_DIR/svc.sh" install github-runner\n"$RUNNER_DIR/svc.sh" start\n' \
  "$RUNNER_URL" "$RUNNER_SHA256" "$RUNNER_TOKEN" "$DEPLOY_ROOT_B64" "$DEPLOY_HELPER_B64" "$REPOSITORY"

REMOTE_SCRIPT_B64="$(printf '%s' "$REMOTE_SCRIPT" | base64 | tr -d '\n')"
REMOTE_COMMAND="printf '%s' '$REMOTE_SCRIPT_B64' | base64 --decode | bash"
PARAMETERS="$(jq -cn --arg command "$REMOTE_COMMAND" '{commands: [$command]}')"
COMMAND_ID="$(aws ssm send-command \
  --region "$AWS_REGION" \
  --instance-ids "$EC2_INSTANCE_ID" \
  --document-name AWS-RunShellScript \
  --comment "Install private TezCall Node deployment runner" \
  --parameters "$PARAMETERS" \
  --query 'Command.CommandId' \
  --output text)"
unset RUNNER_TOKEN REMOTE_SCRIPT REMOTE_SCRIPT_B64 REMOTE_COMMAND PARAMETERS

echo "Installing the persistent GitHub runner on EC2 (SSM command $COMMAND_ID)."
STATUS=Pending
for attempt in $(seq 1 120); do
  STATUS="$(aws ssm get-command-invocation \
    --region "$AWS_REGION" \
    --command-id "$COMMAND_ID" \
    --instance-id "$EC2_INSTANCE_ID" \
    --query Status \
    --output text 2>/dev/null || true)"
  case "$STATUS" in
    Success|Failed|TimedOut|Cancelled|Cancelling|Undeliverable|Terminated)
      break
      ;;
  esac
  sleep 5
done

aws ssm get-command-invocation \
  --region "$AWS_REGION" \
  --command-id "$COMMAND_ID" \
  --instance-id "$EC2_INSTANCE_ID" \
  --query '{Status:Status,Output:StandardOutputContent,Error:StandardErrorContent}' \
  --output json

if [[ "$STATUS" != Success ]]; then
  echo "Runner setup failed or timed out (SSM status: $STATUS)." >&2
  exit 1
fi
