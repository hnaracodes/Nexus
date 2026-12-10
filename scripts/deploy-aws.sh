#!/usr/bin/env bash
# Deploy the hosted SynCode server to AWS (infra/aws/syncode.yml).
#
#   scripts/deploy-aws.sh infra     create or update the stack, open 8080 to CloudFront only
#   scripts/deploy-aws.sh secrets   copy GITHUB_APP_* from your shell environment into SSM
#   scripts/deploy-aws.sh image     build the Docker image, push it, restart the server
#   scripts/deploy-aws.sh status    print the public URL and the container's state
#   scripts/deploy-aws.sh all       infra, then image
#
# Environment: AWS_REGION (default us-west-1, nearest to the old Fly region),
# SYNCODE_STACK (default syncode), and the usual AWS credentials/profile.
#
# A commit is not a deploy: after `image`, check the served bundle and run
#   node scripts/smoke-ws.mjs <public url>
set -euo pipefail

REGION="${AWS_REGION:-us-west-1}"
STACK="${SYNCODE_STACK:-syncode}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export AWS_PAGER=""

aws_() { aws --region "$REGION" "$@"; }

output() {
  aws_ cloudformation describe-stacks --stack-name "$STACK" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

stack_exists() {
  aws_ cloudformation describe-stacks --stack-name "$STACK" >/dev/null 2>&1
}

infra() {
  local image_param
  if stack_exists; then
    # Keep the AMI the instance was built from; a new one replaces the instance.
    image_param="$(aws_ cloudformation describe-stacks --stack-name "$STACK" \
      --query "Stacks[0].Parameters[?ParameterKey=='ImageId'].ParameterValue" --output text)"
  else
    image_param="$(aws_ ssm get-parameter \
      --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64 \
      --query Parameter.Value --output text)"
  fi
  aws_ cloudformation deploy --stack-name "$STACK" \
    --template-file "$ROOT/infra/aws/syncode.yml" \
    --capabilities CAPABILITY_IAM \
    --parameter-overrides "ImageId=$image_param" \
    --no-fail-on-empty-changeset

  # Port 8080: only from the security group CloudFront created for the VPC
  # origin. Not the CloudFront prefix list, which would let any CloudFront
  # customer point a distribution at this instance.
  local vpc sg cf_sg err
  err="$(mktemp)"
  vpc="$(output VpcId)"
  sg="$(output ServerSecurityGroupId)"
  cf_sg="$(aws_ ec2 describe-security-groups \
    --filters "Name=vpc-id,Values=$vpc" "Name=group-name,Values=CloudFront-VPCOrigins-Service-SG*" \
    --query 'SecurityGroups[0].GroupId' --output text)"
  if [ -z "$cf_sg" ] || [ "$cf_sg" = "None" ]; then
    echo "CloudFront's VPC origin security group was not found in $vpc" >&2
    exit 1
  fi
  if ! aws_ ec2 authorize-security-group-ingress --group-id "$sg" \
      --ip-permissions "IpProtocol=tcp,FromPort=8080,ToPort=8080,UserIdGroupPairs=[{GroupId=$cf_sg,Description=CloudFront VPC origin}]" \
      >/dev/null 2>"$err"; then
    if grep -q InvalidPermission.Duplicate "$err"; then
      rm -f "$err"
    else
      cat "$err" >&2; rm -f "$err"; exit 1
    fi
  fi
  rm -f "$err"
  echo "infra ready: $(output PublicUrl)"
}

secrets() {
  local path name value missing=0
  path="$(output EnvParameterPath)"
  for name in GITHUB_APP_CLIENT_ID GITHUB_APP_CLIENT_SECRET GITHUB_APP_PRIVATE_KEY_B64; do
    value="${!name:-}"
    if [ -z "$value" ]; then echo "not set in this shell: $name" >&2; missing=1; continue; fi
    # file:// keeps the value out of `ps` and stops the CLI treating it as a URL.
    printf '%s' "$value" | aws_ ssm put-parameter --name "$path/$name" --type SecureString \
      --overwrite --value file:///dev/stdin >/dev/null
    echo "stored $path/$name"
  done
  [ "$missing" = 0 ] || exit 1
}

restart_server() {
  local instance command status
  instance="$(output InstanceId)"
  command="$(aws_ ssm send-command --instance-ids "$instance" \
    --document-name AWS-RunShellScript \
    --parameters 'commands=["/usr/local/bin/syncode-start"]' \
    --query Command.CommandId --output text)"
  for _ in $(seq 1 60); do
    status="$(aws_ ssm get-command-invocation --command-id "$command" --instance-id "$instance" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) echo "server restarted"; return 0 ;;
      Failed|Cancelled|TimedOut)
        aws_ ssm get-command-invocation --command-id "$command" --instance-id "$instance" \
          --query '[StandardOutputContent,StandardErrorContent]' --output text >&2
        exit 1 ;;
    esac
    sleep 5
  done
  echo "restart did not finish in 5 minutes (command $command)" >&2
  exit 1
}

image() {
  local repo registry sha
  repo="$(output RepositoryUri)"
  registry="${repo%%/*}"
  sha="$(git -C "$ROOT" rev-parse --short HEAD)"
  if [ -n "$(git -C "$ROOT" status --porcelain --untracked-files=no)" ]; then
    echo "uncommitted changes: the image would not match $sha. Commit first." >&2
    exit 1
  fi
  aws_ ecr get-login-password | docker login --username AWS --password-stdin "$registry"
  # The instance is arm64 (t4g).
  docker build --platform linux/arm64 -t "$repo:$sha" -t "$repo:live" "$ROOT"
  docker push "$repo:$sha"
  docker push "$repo:live"
  restart_server
  echo "deployed $sha to $(output PublicUrl)"
}

status() {
  local instance command
  echo "url: $(output PublicUrl)"
  instance="$(output InstanceId)"
  command="$(aws_ ssm send-command --instance-ids "$instance" \
    --document-name AWS-RunShellScript \
    --parameters 'commands=["docker ps -a --filter name=syncode --format \"{{.Image}} {{.Status}}\"","docker logs --tail 20 syncode 2>&1"]' \
    --query Command.CommandId --output text)"
  sleep 4
  aws_ ssm get-command-invocation --command-id "$command" --instance-id "$instance" \
    --query StandardOutputContent --output text
}

case "${1:-}" in
  infra) infra ;;
  secrets) secrets ;;
  image) image ;;
  status) status ;;
  all) infra; image ;;
  *) sed -n '2,15p' "$0"; exit 64 ;;
esac
