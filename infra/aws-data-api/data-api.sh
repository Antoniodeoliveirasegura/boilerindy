#!/usr/bin/env bash
# The BoilerIndy data API on AWS, driven from a Mac with the AWS CLI signed in
# (aws login --profile boilerindy), the Session Manager plugin and the Postgres
# 17 client. The runbook is docs/aws-data-api.md.
#
# Secrets come from Parameter Store or a hidden prompt, and travel on standard
# input or in one process's environment. None is printed, logged or put on a
# command line.
#
#   data-api.sh secrets                  make the four Parameter Store secrets, once
#   data-api.sh plan                     make a change set for the stack and list it
#   data-api.sh apply                    run the change set plan made, and wait
#   data-api.sh tunnel                   localhost:15432 to Postgres on the instance, until Ctrl-C
#   data-api.sh psql [args]              psql as postgres, through the tunnel
#   data-api.sh authenticator-password   set the authenticator role's password
#   data-api.sh dump                     dump Supabase's public schema (asks its password)
#   data-api.sh restore <file>           load a dump in one transaction, then
#                                        db/aws/bootstrap.sql and db/aws/check.sql
#   data-api.sh counts [supabase]        exact row counts of every public table
#   data-api.sh probe [table] [nokey]    HEAD /rest/v1/<table> (default users) with the
#                                        service key, or without it: status and row count
#   data-api.sh snapshot [note]          snapshot the database volume now
#   data-api.sh run '<command>'          a shell command on the instance (Run Command)
#   data-api.sh shell                    an interactive shell on the instance
#   data-api.sh env-file <file>          DATA_API_URL and DATA_API_SERVICE_KEY, mode 600
#   data-api.sh copy-key                 DATA_API_SERVICE_KEY to the clipboard
#
# The first plan needs ALARM_EMAIL and AZ in the environment. OVERRIDES passes
# more parameters to a plan, for example OVERRIDES="DbMaxRows=1000".
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd "$here/../.." && pwd)
export AWS_PROFILE=${AWS_PROFILE:-boilerindy}
export AWS_REGION=${AWS_REGION:-us-west-2}
stack=${STACK_NAME:-boilerindy-data-api}
params=${PARAMETER_PATH:-/boilerindy/data-api}
port=${TUNNEL_PORT:-15432}
pg_bin=${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}
dump_dir=${DUMP_DIR:-$HOME/.local/share/boilerindy-data-api}
# Supabase's session pooler. The password is asked for; it is never in this URL.
supabase_url=${SUPABASE_DB_URL:-postgresql://postgres.tsnazxzeaezfsoukwgti@aws-1-us-east-1.pooler.supabase.com:5432/postgres?sslmode=require}
# Postgres listens on the instance's localhost without TLS; the Session Manager
# tunnel carries the connection encrypted.
db_conninfo="host=localhost port=$port dbname=postgres user=postgres sslmode=disable"

die() {
  echo "data-api.sh: $*" >&2
  exit 1
}

stack_status() {
  aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE
}

output() {
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

secret_exists() {
  aws ssm get-parameter --name "$params/$1" --query Parameter.Name --output text >/dev/null 2>&1
}

secret() {
  aws ssm get-parameter --name "$params/$1" --with-decryption --query Parameter.Value --output text
}

# The value arrives on standard input.
put_secret() {
  aws ssm put-parameter --name "$params/$1" --type SecureString --description "$2" \
    --value file:///dev/stdin --query Version --output text >/dev/null
  echo "created $params/$1"
}

# 64 URL-safe characters (48 random bytes).
random_secret() {
  openssl rand -base64 48 | tr -d '\n=' | tr '+/' '-_'
}

require_tunnel() {
  nc -z localhost "$port" 2>/dev/null || die "nothing listens on localhost:$port: run data-api.sh tunnel in another tab first"
}

db_psql() {
  local password
  password=$(secret postgres-password)
  PGPASSWORD=$password "$pg_bin/psql" "$db_conninfo" -X -w -v ON_ERROR_STOP=1 "$@"
}

ask_supabase_password() {
  if [ -z "${PGPASSWORD:-}" ]; then
    read -rsp 'Supabase database password (hidden; the password only, not a URL): ' PGPASSWORD
    echo
    [ -n "$PGPASSWORD" ] || die "no password given"
    export PGPASSWORD
  fi
}

new_secret() {
  if secret_exists "$1"; then
    echo "$params/$1 exists, kept"
  else
    random_secret | put_secret "$1" "$2"
  fi
}

cmd_secrets() {
  new_secret postgres-password "Password of the postgres superuser (the Session Manager tunnel logs in with it)"
  new_secret authenticator-password "Password of the authenticator role PostgREST logs in as"
  new_secret jwt-secret "PostgREST jwt-secret (HS256)"
  if secret_exists service-key; then
    echo "$params/service-key exists, kept"
  else
    secret jwt-secret | node "$here/keys.mjs" service-key \
      | put_secret service-key "DATA_API_SERVICE_KEY, a JWT with role service_role signed with jwt-secret"
  fi
}

cmd_plan() {
  local status args=() result
  status=$(stack_status)
  if [ "$status" = NONE ] || [ "$status" = REVIEW_IN_PROGRESS ]; then
    [ -n "${ALARM_EMAIL:-}" ] || die "the first plan needs ALARM_EMAIL"
    [ -n "${AZ:-}" ] || die "the first plan needs AZ (docs/aws-data-api.md, Setup)"
    args=(--parameter-overrides "AvailabilityZone=$AZ" "AlarmEmail=$ALARM_EMAIL"
      "ImageId=$(aws ssm get-parameter --name /aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id --query Parameter.Value --output text)")
  fi
  if [ -n "${OVERRIDES:-}" ]; then
    [ ${#args[@]} -gt 0 ] || args=(--parameter-overrides)
    # shellcheck disable=SC2206 # space-separated Key=Value pairs, on purpose
    args+=($OVERRIDES)
  fi
  result=$(aws cloudformation deploy --stack-name "$stack" --template-file "$here/template.yaml" \
    --capabilities CAPABILITY_IAM --no-execute-changeset --no-fail-on-empty-changeset ${args[@]+"${args[@]}"})
  if printf '%s' "$result" | grep -q 'No changes to deploy'; then
    echo "No changes: the stack already matches the template and parameters."
    return
  fi
  aws cloudformation describe-change-set --stack-name "$stack" --change-set-name "$(latest_change_set)" \
    --query 'Changes[].ResourceChange.[Action, LogicalResourceId, ResourceType, Replacement]' --output table
  echo "Review the changes, then run: data-api.sh apply"
}

latest_change_set() {
  aws cloudformation list-change-sets --stack-name "$stack" \
    --query 'reverse(sort_by(Summaries, &CreationTime))[0].ChangeSetId' --output text
}

cmd_apply() {
  local change_set before waiter
  change_set=$(latest_change_set)
  [ -n "$change_set" ] && [ "$change_set" != None ] || die "no change set: run data-api.sh plan first"
  before=$(stack_status)
  aws cloudformation execute-change-set --stack-name "$stack" --change-set-name "$change_set"
  echo "Running the change set (stack was $before). A first create takes about 10 minutes."
  if [ "$before" = REVIEW_IN_PROGRESS ]; then
    waiter=stack-create-complete
  else
    waiter=stack-update-complete
  fi
  if ! aws cloudformation wait "$waiter" --stack-name "$stack"; then
    aws cloudformation describe-stack-events --stack-name "$stack" \
      --query 'StackEvents[?contains(ResourceStatus, `FAILED`)].[Timestamp, LogicalResourceId, ResourceStatusReason]' \
      --output table | head -40
    die "the stack did not finish: $(stack_status)"
  fi
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query 'Stacks[0].Outputs[].[OutputKey, OutputValue]' --output table
}

cmd_tunnel() {
  local instance
  instance=$(output InstanceId)
  echo "localhost:$port to Postgres on $instance. Ctrl-C closes it."
  exec aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSession \
    --parameters "{\"portNumber\":[\"5432\"],\"localPortNumber\":[\"$port\"]}"
}

cmd_shell() {
  exec aws ssm start-session --target "$(output InstanceId)"
}

cmd_run() {
  [ $# -gt 0 ] || die "usage: data-api.sh run '<shell command>'"
  local instance command_id parameters
  instance=$(output InstanceId)
  parameters=$(node -e 'process.stdout.write(JSON.stringify({ commands: [process.argv[1]] }))' "$*")
  command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
    --parameters "$parameters" --query Command.CommandId --output text)
  aws ssm wait command-executed --command-id "$command_id" --instance-id "$instance" 2>/dev/null || true
  aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
    --query '[Status, StandardOutputContent, StandardErrorContent]' --output text
}

cmd_psql() {
  require_tunnel
  db_psql "$@"
}

cmd_authenticator_password() {
  require_tunnel
  local verifier
  verifier=$(secret authenticator-password | node "$here/keys.mjs" scram)
  printf "alter role authenticator with login password '%s';\n" "$verifier" | db_psql -q -f -
  echo "authenticator's password set, as a SCRAM verifier of $params/authenticator-password"
}

cmd_dump() {
  mkdir -p "$dump_dir"
  chmod 700 "$dump_dir"
  ask_supabase_password
  local file
  file=$dump_dir/supabase-public-$(date -u +%Y%m%dT%H%M%SZ).dump
  echo "pg_dump started at $(date -u +%H:%M:%SZ)"
  "$pg_bin/pg_dump" "$supabase_url" -w --schema=public --no-owner --no-privileges \
    --no-publications --no-subscriptions --no-security-labels --format=custom --file="$file"
  chmod 600 "$file"
  echo "pg_dump finished at $(date -u +%H:%M:%SZ): $file ($(du -h "$file" | cut -f1 | tr -d ' '))"
  echo "Settings of the API roles on Supabase, which db/aws/bootstrap.sql mirrors:"
  "$pg_bin/psql" "$supabase_url" -X -w -q -A -t -F ' ' -v ON_ERROR_STOP=1 -f "$repo/db/aws/role-settings.sql"
}

cmd_restore() {
  local file=${1:-}
  [ -n "$file" ] && [ -f "$file" ] || die "usage: data-api.sh restore <dump file>"
  require_tunnel
  local list password
  list=$(mktemp)
  # Everything in the dump but the public schema itself, which exists already.
  "$pg_bin/pg_restore" --list "$file" | grep -Ev '^[0-9]+; [0-9]+ [0-9]+ (SCHEMA|COMMENT) - (SCHEMA )?public ' > "$list"
  echo "bootstrap before the restore (roles, extensions)"
  db_psql -q -f "$repo/db/aws/bootstrap.sql"
  echo "pg_restore started at $(date -u +%H:%M:%SZ), one transaction: all or nothing"
  password=$(secret postgres-password)
  PGPASSWORD=$password "$pg_bin/pg_restore" --dbname="$db_conninfo" -w --no-owner --no-privileges \
    --clean --if-exists --single-transaction --exit-on-error --use-list="$list" "$file"
  rm -f "$list"
  echo "pg_restore finished at $(date -u +%H:%M:%SZ)"
  echo "bootstrap after the restore (grants on the restored tables, PostgREST schema reload)"
  db_psql -q -f "$repo/db/aws/bootstrap.sql"
  db_psql -q -f "$repo/db/aws/check.sql"
  echo "db/aws/check.sql passed"
}

cmd_counts() {
  if [ "${1:-}" = supabase ]; then
    ask_supabase_password
    "$pg_bin/psql" "$supabase_url" -X -w -q -A -t -F ' ' -v ON_ERROR_STOP=1 -f "$repo/db/aws/counts.sql"
  else
    require_tunnel
    db_psql -q -A -t -F ' ' -f "$repo/db/aws/counts.sql"
  fi
}

# The key reaches curl as a config file on standard input, never in argv. The
# AWS CLI ends it with a newline, which inside the quoted header makes curl
# refuse the whole config (exit 26), so node trims it first.
cmd_probe() {
  local table=${1:-users} url
  url=$(output DataApiUrl)/rest/v1/$table
  if [ "${2:-}" = nokey ]; then
    curl -s -o /dev/null -I -w '%{http_code} without a key\n' "$url"
    return
  fi
  secret service-key \
    | node -e 'let k = ""; process.stdin.on("data", (c) => (k += c)).on("end", () => { k = k.trim(); process.stdout.write(`header = "Authorization: Bearer ${k}"\nheader = "apikey: ${k}"\n`) })' \
    | curl -s -K - -o /dev/null -I -H 'Prefer: count=exact' -w '%{http_code} content-range %header{content-range}\n' "$url"
}

cmd_snapshot() {
  local note=${1:-by hand}
  aws ec2 create-snapshot --volume-id "$(output DataVolumeId)" \
    --description "BoilerIndy database, $note" \
    --tag-specifications 'ResourceType=snapshot,Tags=[{Key=Name,Value=boilerindy-data-api-database}]' \
    --query '[SnapshotId, State, StartTime]' --output text
}

cmd_env_file() {
  local file=${1:-}
  [ -n "$file" ] || die "usage: data-api.sh env-file <file>"
  local url key
  url=$(output DataApiUrl)
  key=$(secret service-key)
  (umask 077 && printf 'DATA_API_URL=%s\nDATA_API_SERVICE_KEY=%s\n' "$url" "$key" > "$file")
  chmod 600 "$file"
  echo "wrote DATA_API_URL and DATA_API_SERVICE_KEY to $file (mode 600)"
}

cmd_copy_key() {
  secret service-key | tr -d '\n' | pbcopy
  echo "DATA_API_SERVICE_KEY is on the clipboard"
}

command=${1:-}
[ $# -gt 0 ] && shift
case $command in
  secrets) cmd_secrets ;;
  plan) cmd_plan ;;
  apply) cmd_apply ;;
  tunnel) cmd_tunnel ;;
  shell) cmd_shell ;;
  run) cmd_run "$@" ;;
  psql) cmd_psql "$@" ;;
  authenticator-password) cmd_authenticator_password ;;
  dump) cmd_dump ;;
  restore) cmd_restore "$@" ;;
  counts) cmd_counts "$@" ;;
  probe) cmd_probe "$@" ;;
  snapshot) cmd_snapshot "$@" ;;
  env-file) cmd_env_file "$@" ;;
  copy-key) cmd_copy_key ;;
  *)
    sed -n '2,/^set -euo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
