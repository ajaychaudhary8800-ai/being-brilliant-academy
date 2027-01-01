#!/bin/sh
set -eu

if [ "${STORAGE_DRIVER:-local}" = "local" ]; then
  storage_path="${LOCAL_STORAGE_PATH:-/data/storage}"
  case "$storage_path" in
    ""|/|/data|/workspace|/workspace/apps|/workspace/apps/api)
      echo "Refusing unsafe LOCAL_STORAGE_PATH: $storage_path" >&2
      exit 1
      ;;
  esac
  mkdir -p "$storage_path"
  chown app:app "$storage_path"
fi


# V5-specific protected Razorpay credentials, mounted only in the API service.
if [ "${SCHOOLOS_V5_RAZORPAY_ENV_FILE:-}" = "/run/secrets/schoolos-v5-razorpay-api.env" ]; then
  secrets_file="$SCHOOLOS_V5_RAZORPAY_ENV_FILE"
  if [ ! -f "$secrets_file" ] || [ ! -r "$secrets_file" ]; then
    echo "V5 API Razorpay credential file missing/unreadable" >&2
    exit 1
  fi
  found_key=false
  found_webhook=false
  while IFS= read -r entry || [ -n "$entry" ]; do
    case "$entry" in
      RAZORPAY_KEY_SECRET=*|RAZORPAY_WEBHOOK_SECRET=*)
        key=${entry%%=*}
        value=${entry#*=}
        case "$value" in
          \"*\") value=${value#\"}; value=${value%\"} ;;
          \'*\') value=${value#\'}; value=${value%\'} ;;
        esac
        if [ -z "$value" ]; then
          echo "V5 API Razorpay credential value empty: $key" >&2
          exit 1
        fi
        export "$key=$value"
        case "$key" in
          RAZORPAY_KEY_SECRET) found_key=true ;;
          RAZORPAY_WEBHOOK_SECRET) found_webhook=true ;;
        esac
        ;;
    esac
  done < "$secrets_file"
  if [ "$found_key" != true ] || [ "$found_webhook" != true ]; then
    echo "V5 API Razorpay credential file is incomplete" >&2
    exit 1
  fi
  unset secrets_file found_key found_webhook entry key value
fi


# The V5-only API receives private classroom and optional recording settings
# from a dedicated bind mount. Never source/eval the file: allowlist literals.
# Native classrooms do not require recording storage.
if [ -n "${SCHOOLOS_V5_LIVEKIT_ENV_FILE:-}" ]; then
  if [ "$SCHOOLOS_V5_LIVEKIT_ENV_FILE" != "/run/secrets/schoolos-v5-livekit-api.env" ]; then
    echo "Invalid V5 media credential file path" >&2
    exit 1
  fi
  media_file="$SCHOOLOS_V5_LIVEKIT_ENV_FILE"
  if [ ! -f "$media_file" ] || [ ! -r "$media_file" ]; then
    echo "V5 API media credential file missing/unreadable" >&2
    exit 1
  fi
  # The protected file is authoritative, including absent recording settings.
  # Do not revive recording with an obsolete ambient value.
  unset LIVEKIT_URL LIVEKIT_API_KEY LIVEKIT_API_SECRET LIVEKIT_RECORDING_PREFIX \
    LIVEKIT_RECORDING_S3_REGION LIVEKIT_RECORDING_S3_BUCKET LIVEKIT_RECORDING_S3_ENDPOINT \
    LIVEKIT_RECORDING_S3_ACCESS_KEY_ID LIVEKIT_RECORDING_S3_SECRET_ACCESS_KEY
  seen_media=" "
  while IFS= read -r entry || [ -n "$entry" ]; do
    case "$entry" in
      ""|\#*) continue ;;
      LIVEKIT_URL=*|LIVEKIT_API_KEY=*|LIVEKIT_API_SECRET=*|\
      LIVEKIT_RECORDING_PREFIX=*|LIVEKIT_RECORDING_S3_REGION=*|\
      LIVEKIT_RECORDING_S3_BUCKET=*|LIVEKIT_RECORDING_S3_ENDPOINT=*|\
      LIVEKIT_RECORDING_S3_ACCESS_KEY_ID=*|LIVEKIT_RECORDING_S3_SECRET_ACCESS_KEY=*)
        key=${entry%%=*}
        value=${entry#*=}
        case " $seen_media " in
          *" $key "*) echo "Duplicate V5 media setting" >&2; exit 1 ;;
        esac
        case "$value" in
          \"*\") value=${value#\"}; value=${value%\"} ;;
          \'*\') value=${value#\'}; value=${value%\'} ;;
        esac
        if [ -z "$value" ]; then
          echo "Empty V5 media setting" >&2
          exit 1
        fi
        seen_media="$seen_media$key "
        export "$key=$value"
        ;;
      *) echo "Invalid V5 media credential file entry" >&2; exit 1 ;;
    esac
  done < "$media_file"
  for required in LIVEKIT_URL LIVEKIT_API_KEY LIVEKIT_API_SECRET; do
    case " $seen_media " in
      *" $required "*) ;;
      *) echo "V5 media credential file incomplete" >&2; exit 1 ;;
    esac
  done
  # Provision recording only as a complete endpoint/region/bucket/key group.
  # A prefix alone does not configure storage and is safe for native rooms.
  recording_present=0
  for required in LIVEKIT_RECORDING_S3_REGION LIVEKIT_RECORDING_S3_BUCKET \
    LIVEKIT_RECORDING_S3_ENDPOINT LIVEKIT_RECORDING_S3_ACCESS_KEY_ID \
    LIVEKIT_RECORDING_S3_SECRET_ACCESS_KEY; do
    case " $seen_media " in
      *" $required "*) recording_present=$((recording_present + 1)) ;;
    esac
  done
  if [ "$recording_present" -ne 0 ] && [ "$recording_present" -ne 5 ]; then
    echo "V5 recording credential group incomplete" >&2
    exit 1
  fi
  unset media_file seen_media entry key value required recording_present
fi


# Isolated SchoolOS V5 staging-only: preserve the exact four existing API
# authentication/mail/Vault values without injecting them into other services.
# Do not source/eval; treat the root-owned read-only file as literal data.
# The setting is absent on frozen V4, which retains its existing startup path.
if [ -n "${SCHOOLOS_V5_APP_ENV_FILE:-}" ]; then
  if [ "$SCHOOLOS_V5_APP_ENV_FILE" != "/run/secrets/schoolos-v5-app-api.env" ]; then
    echo "Invalid V5 app credential file path" >&2
    exit 1
  fi
  app_file="$SCHOOLOS_V5_APP_ENV_FILE"
  if [ ! -f "$app_file" ] || [ ! -r "$app_file" ]; then
    echo "V5 API app credential file missing/unreadable" >&2
    exit 1
  fi
  # Reject any nonempty inherited provider settings; only the protected file is authoritative.
  for provider_key in AI_EXAMINER_PROVIDER_URL \
    AI_EXAMINER_API_KEY \
    AI_EXAMINER_MODEL \
    AI_EXAMINER_SECOND_PASS_PROVIDER_URL \
    AI_EXAMINER_SECOND_PASS_API_KEY \
    AI_EXAMINER_SECOND_PASS_MODEL \
    AI_EXAMINER_CODE_RUNNER_URL \
    AI_EXAMINER_CODE_RUNNER_TOKEN \
    PAYMENT_CREDENTIAL_ENCRYPTION_KEY; do
    if printenv "$provider_key" | grep -q .; then
      echo "Unexpected shared V5 provider configuration" >&2
      exit 1
    fi
    unset "$provider_key"
  done
  seen_app=" "
  while IFS= read -r entry || [ -n "$entry" ]; do
    case "$entry" in
      ""|\#*) continue ;;
      JWT_ACCESS_SECRET=*|JWT_REFRESH_SECRET=*|SMTP_PASSWORD=*|COMMERCIAL_DOCUMENT_ENCRYPTION_KEY=*|METRICS_TOKEN=*|\
      AI_EXAMINER_PROVIDER_URL=*|AI_EXAMINER_API_KEY=*|AI_EXAMINER_MODEL=*|\
      AI_EXAMINER_SECOND_PASS_PROVIDER_URL=*|AI_EXAMINER_SECOND_PASS_API_KEY=*|AI_EXAMINER_SECOND_PASS_MODEL=*|\
      AI_EXAMINER_CODE_RUNNER_URL=*|AI_EXAMINER_CODE_RUNNER_TOKEN=*|PAYMENT_CREDENTIAL_ENCRYPTION_KEY=*)
        key=${entry%%=*}
        value=${entry#*=}
        case " $seen_app " in
          *" $key "*) echo "Duplicate V5 app credential entry" >&2; exit 1 ;;
        esac
        case "$value" in
          \"*\") value=${value#\"}; value=${value%\"} ;;
          \'*\') value=${value#\'}; value=${value%\'} ;;
        esac
        if [ -z "$value" ]; then
          echo "Empty V5 app credential entry" >&2
          exit 1
        fi
        seen_app="$seen_app$key "
        export "$key=$value"
        ;;
      *) echo "Invalid V5 app credential entry" >&2; exit 1 ;;
    esac
  done < "$app_file"
  for required in JWT_ACCESS_SECRET JWT_REFRESH_SECRET SMTP_PASSWORD COMMERCIAL_DOCUMENT_ENCRYPTION_KEY; do
    case " $seen_app " in
      *" $required "*) ;;
      *) echo "V5 app credential file incomplete" >&2; exit 1 ;;
    esac
  done
  # Optional settings must be complete groups.
  for group in 'AI_EXAMINER_PROVIDER_URL AI_EXAMINER_API_KEY AI_EXAMINER_MODEL' \
    'AI_EXAMINER_SECOND_PASS_PROVIDER_URL AI_EXAMINER_SECOND_PASS_API_KEY AI_EXAMINER_SECOND_PASS_MODEL' \
    'AI_EXAMINER_CODE_RUNNER_URL AI_EXAMINER_CODE_RUNNER_TOKEN'; do
    present=0
    expected=0
    for provider_key in $group; do
      expected=$((expected + 1))
      case " $seen_app " in
        *" $provider_key "*) present=$((present + 1)) ;;
      esac
    done
    if [ "$present" -ne 0 ] && [ "$present" -ne "$expected" ]; then
      echo "Incomplete V5 provider configuration" >&2
      exit 1
    fi
  done
  if [ -n "${AI_EXAMINER_SECOND_PASS_PROVIDER_URL:-}${AI_EXAMINER_CODE_RUNNER_URL:-}" ] && [ -z "${AI_EXAMINER_PROVIDER_URL:-}" ]; then
    echo "V5 optional AI provider requires primary provider" >&2
    exit 1
  fi
  if [ -n "${PAYMENT_CREDENTIAL_ENCRYPTION_KEY:-}" ] && [ "${#PAYMENT_CREDENTIAL_ENCRYPTION_KEY}" -lt 32 ]; then
    echo "Invalid V5 institution payment encryption key length" >&2
    exit 1
  fi
  unset app_file seen_app entry key value required provider_key group present expected
fi

exec su-exec app "$@"
