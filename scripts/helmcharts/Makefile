help: ## Prints help for targets with comments
	@cat $(MAKEFILE_LIST) | grep -E '^[a-zA-Z_-]+:.*?## .*$$' | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-30s\033[0m %s\n", $$1, $$2}'

domain ?= $(shell echo $${DOMAIN:-})
override_file ?= "/home/ubuntu/vars_override.yaml"
version ?= $(shell yq e '.appVersion' openreplay/Chart.yaml || "")

download-cli: ## Download the latest version of the application
	sudo wget https://raw.githubusercontent.com/openreplay/openreplay/$(version)/scripts/helmcharts/openreplay-cli -O /bin/openreplay ; sudo chmod +x /bin/openreplay

clean: ## Clean up the installation
	sudo rm /var/lib/openreplay/vars.yaml
	kubectl delete cm openreplay-version -n app || true
	helm uninstall openreplay -n app || true
	helm uninstall databases -n db || true
	kubectl delete pvc -n db --all || true

install: ## Install the application
	OR_VERSION=$(version) OVERRIDE_FILE=$(override_file) openreplay -i $(domain)

upgrade-release: ## upgrade the application
	OR_VERSION=$(version) RELEASE_UPGRADE=1 openreplay -u

pull: ## Pull the latest version of the application
	for image in $(shell kubectl get pods -n app -o jsonpath='{.items[*].spec.containers[*].image}'); do \
		sudo crictl pull $$image; \
	done

restart: ## Restart the application
	kubectl rollout restart deployment -n app

# SRC: chart sources (another checkout for old tags). AppVersion is the
# release and drives the migration image, so patches only move VERSION.
SRC ?= .
CHARTS ?= databases openreplay
APP_VERSION ?= $(shell yq e '.AppVersion' $(SRC)/openreplay/Chart.yaml)
VERSION ?= $(patsubst v%,%,$(APP_VERSION))
DEST ?= dist
OCI_REPO ?= oci://public.ecr.aws/op3nr3play/helm

package: ## Package $(CHARTS) for OCI into $(DEST) (VERSION=1.28.0)
	@test -n "$(VERSION)" || { echo "VERSION is empty"; exit 1; }
	@v=$(VERSION); a=$(patsubst v%,%,$(APP_VERSION)); \
	[ "$${v%.*}" = "$${a%.*}" ] || { echo "VERSION $$v does not match AppVersion $(APP_VERSION)"; exit 1; }
	@set -e; tmp=$$(mktemp -d); trap 'rm -rf $$tmp' EXIT; mkdir -p $(DEST); \
	for c in $(CHARTS); do cp -r $(SRC)/$$c $$tmp/; done; \
	if [ -d $$tmp/openreplay ]; then yq e -i '.offlineMigration.enabled = true' $$tmp/openreplay/values.yaml; fi; \
	for c in $(CHARTS); do \
		helm package $$tmp/$$c --version $(VERSION) --app-version $(APP_VERSION) -d $(DEST); \
	done

publish: package ## Push the packaged charts to $(OCI_REPO)
	@for c in $(CHARTS); do \
		helm push $(DEST)/$$c-$(VERSION).tgz $(OCI_REPO); \
	done

template: ## Generate a template for the application
	@templater -i vars.yaml -o vars_templated.yaml
	@helm template op ./openreplay -f vars_templated.yaml
