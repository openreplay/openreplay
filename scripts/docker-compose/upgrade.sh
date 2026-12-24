#!/usr/bin/env bash

# Path to the original and new env files
original_env_file="$1"

# Check if the original env file exists and is not empty
if [ ! -s "$original_env_file" ]; then
	echo "Error: The original env file is empty or does not exist."
	echo "Usage: $0 /path/to/original.env"
	exit 1
fi

new_env_file="./common.env"
temp_env_file=$(mktemp)

# Function to merge environment variables from original to new env file
function merge_envs() {
	while IFS='=' read -r key value; do
		# Skip blank lines, comments, and any line without a key
		[[ -z "$key" || "$key" == \#* ]] && continue
		# Skip the line if the key is COMMON_VERSION
		case "$key" in
		COMMON_VERSION)
			original_version=$(echo "$value" | xargs)
			continue
			;;
		COMMON_PG_PASSWORD)
			pgpassword=$(echo $value | xargs)
			;;
		*_VERSION)
			# Keep release-owned image versions from the new template.
			continue
			;;
		esac

		# Remove any existing entry from the new env file and add the new value
		grep -v "^$key=" "$new_env_file" >"$temp_env_file"
		mv "$temp_env_file" "$new_env_file"
		echo "$key=$value" >>"$new_env_file"
	done <"$original_env_file"
}

# Secrets added to the template since the old install still hold public
# change_me_ placeholders after merging; give them random values.
# JWT signing secrets are 256 chars long (128 bytes, hex-encoded); the rest 20.
function generate_new_secrets() {
	local token bytes
	for token in $(grep -o 'change_me_[a-zA-Z0-9_]*' "$new_env_file" | grep -vx 'change_me_domain' | sort -u); do
		case "$token" in
			*jwt*) bytes=128 ;;
			*) bytes=10 ;;
		esac
		sed -i "s/=${token}$/=$(openssl rand -hex "$bytes")/" "$new_env_file"
	done
}

# Chalice refuses JWT keys with fewer than 30 characters. Old installs have
# 20-char keys, and merge_envs keeps them: give each short key a new value.
JWT_KEYS="COMMON_JWT_SECRET COMMON_JWT_SPOT_SECRET COMMON_JWT_REFRESH_SECRET
COMMON_JWT_SPOT_REFRESH_SECRET COMMON_JWT_MCP_SECRET COMMON_ASSIST_JWT_SECRET"

# Prints why key $1 in common.env needs a new value, or nothing.
function jwt_key_problem() {
	local value
	value=$(grep -m1 "^$1=" "$new_env_file" | cut -d= -f2-)
	value=${value#[\"\']}
	value=${value%[\"\']}
	if [[ ${#value} -lt 30 ]]; then
		echo "it had ${#value} characters"
	# install.sh v1.28 and older replaced change_me_jwt inside the other
	# placeholders: those keys are the 20-char JWT secret plus a suffix.
	elif [[ $value =~ ^[0-9a-f]{20}_(spot|refresh|spot_refresh|mcp)$ ]]; then
		echo "it was made from the old COMMON_JWT_SECRET"
	fi
}

# Stop before migrate and docker compose up when a key stays short:
# else chalice crash-loops.
function rotate_short_jwt_secrets() {
	local key new tmp problem warned=0
	for key in $JWT_KEYS; do
		problem=$(jwt_key_problem "$key")
		[[ -z $problem ]] && continue
		if [[ $warned -eq 0 ]]; then
			warned=1
			log_message "[WARN] New JWT secrets: all users must log in again after the upgrade."
		fi
		log_message "[INFO] New value for $key, $problem"
		# Write a temp file next to common.env and rename it, so a failed
		# command never leaves a broken common.env.
		tmp=""
		if ! new=$(openssl rand -hex 64) || [[ ! $new =~ ^[0-9a-f]{128}$ ]] ||
			! tmp=$(mktemp "${new_env_file}.XXXXXX") ||
			! awk -v k="$key" -v v="$new" 'index($0, k "=") != 1 { print } END { print k "=" v }' "$new_env_file" >"$tmp" ||
			! mv "$tmp" "$new_env_file"; then
			[[ -n $tmp ]] && rm -f "$tmp"
			log_message "[ERROR] Cannot write a new $key to common.env. Your old env is in $original_env_file. Fix the error and run the upgrade again."
			exit 1
		fi
	done
	for key in $JWT_KEYS; do
		problem=$(jwt_key_problem "$key")
		if [[ -n $problem ]]; then
			log_message "[ERROR] $key did not change: $problem. The upgrade stops before the restart. Your old env is in $original_env_file."
			exit 1
		fi
	done
}

# Function to normalize version numbers for comparison
function normalise_version {
	echo "$1" | awk -F. '{ printf("%03d%03d%03d\n", $1, $2, $3); }'
}

# Function to log messages
function log_message() {
	echo "$@" >&2
}

# Function to create migration versions based on the current and previous application versions
function create_migration_versions() {
	SCHEMA_DIR="../schema/"
	cd $SCHEMA_DIR || {
		log_message "not able to cd $SCHEMA_DIR"
		exit 100
	}

	db=postgresql
	# List all version directories excluding 'create' directory
	all_versions=($(find db/init_dbs/$db -maxdepth 1 -type d -exec basename {} \; | grep -v create))

	# Normalize the previous application version for comparison
	PREVIOUS_APP_VERSION_NORMALIZED=$(normalise_version "${PREVIOUS_APP_VERSION}")

	migration_versions=()
	for ver in "${all_versions[@]}"; do
		if [[ $(normalise_version "$ver") > "$PREVIOUS_APP_VERSION_NORMALIZED" ]]; then
			migration_versions+=("$ver")
		fi
	done

	# Join migration versions into a single string separated by commas
	joined_migration_versions=$(
		IFS=,
		echo "${migration_versions[*]}"
	)

	# Return to the previous directory
	cd - >/dev/null || {
		log_message "not able to cd back"
		exit 100
	}

	log_message "output: $joined_migration_versions"
	echo "$joined_migration_versions"
}

export SCHEMA_DIR="$(readlink -f ../schema/)"
echo $SCHEMA_DIR
# Function to perform migration
function migrate() {
	# Set schema directory and previous application version
	export PREVIOUS_APP_VERSION=${original_version#v}

	# Create migration versions array
	IFS=',' read -ra joined_migration_versions <<<"$(create_migration_versions)"
	# Check if there are versions to migrate
	[[ ${#joined_migration_versions[@]} -eq 0 ]] && {
		echo "Nothing to migrate"
		return
	}
	# Loop through versions and prepare Docker run commands
	for ver in "${joined_migration_versions[@]}"; do
		echo "$ver"
		docker run --rm --network docker-compose_openreplay-net \
			--name pgmigrate -e PGHOST=postgres -e PGPORT=5432 \
			-e PGDATABASE=postgres -e PGUSER=postgres -e PGPASSWORD=$pgpassword \
			-v $SCHEMA_DIR:/opt/data/ postgres psql -f /opt/data/db/init_dbs/postgresql/$ver/$ver.sql
	done
}

# Merge environment variables and perform migration
merge_envs
generate_new_secrets
rotate_short_jwt_secrets
migrate

# Load variables from common.env into the current shell's environment
set -a # automatically export all variables
source common.env
set +a

# Use the `envsubst` command to substitute the shell environment variables into reference_var.env and output to a combined .env
find ./ -type f \( -iname "*.env" -o -iname "docker-compose.yaml" \) ! -name "common.env" -exec /bin/bash -c 'file="{}";cp "$file" "$file.bak"; envsubst < "$file.bak" > "$file"; rm "$file.bak"' \;

sudo -E docker compose up -d
