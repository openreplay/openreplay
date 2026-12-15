import json
import logging
import os

import boto3
from decouple import config
from google import genai
from google.auth import aws as google_aws

logger = logging.getLogger(__name__)


class _BotoAwsSecurityCredentialsSupplier(google_aws.AwsSecurityCredentialsSupplier):
    """AWS credentials supplier for google-auth WIF, backed by boto3.

    boto3's credential chain resolves ECS task-role, EC2 IMDS, env vars, and
    shared config in that order, and auto-refreshes before expiry — which the
    google-auth built-in AWS source (hardcoded to EC2 IMDS at 169.254.169.254)
    does not do correctly on ECS tasks.
    """

    def __init__(self):
        self._session = boto3.Session()

    def get_aws_security_credentials(self, context, request):
        creds = self._session.get_credentials()
        if creds is None:
            raise RuntimeError("boto3 returned no AWS credentials")
        frozen = creds.get_frozen_credentials()
        return google_aws.AwsSecurityCredentials(
            frozen.access_key, frozen.secret_key, frozen.token,
        )

    def get_aws_region(self, context, request):
        region = self._session.region_name
        if not region:
            raise RuntimeError("AWS region not configured (set AWS_REGION)")
        return region


def _is_aws_wif_config(cfg: dict) -> bool:
    return (
        cfg.get("type") == "external_account"
        and cfg.get("credential_source", {}).get("environment_id", "").startswith("aws")
    )


def _build_aws_wif_credentials(cfg: dict):
    return google_aws.Credentials(
        audience=cfg["audience"],
        subject_token_type=cfg["subject_token_type"],
        token_url=cfg["token_url"],
        aws_security_credentials_supplier=_BotoAwsSecurityCredentialsSupplier(),
        universe_domain=cfg.get("universe_domain", "googleapis.com"),
        scopes=["https://www.googleapis.com/auth/cloud-platform"],
    )


def get_genai_client() -> genai.client.Client:
    api_key = config("GENAI_API_KEY", default=None)
    adc_path = config("GOOGLE_APPLICATION_CREDENTIALS", default=None)
    if api_key is not None and len(api_key) == 0:
        api_key = None
    if adc_path is not None and len(adc_path) == 0:
        adc_path = None
    use_vertex = config("GENAI_USE_VERTEX", default=False, cast=bool)
    project = config("GOOGLE_CLOUD_PROJECT", default=None)
    location = config("GOOGLE_CLOUD_LOCATION", default=None)

    # Use Vertex if explicitly opted in, or if a service-account file / GCP project is configured.
    use_vertex = use_vertex or bool(adc_path)

    genai_args: dict = {}
    if use_vertex:
        genai_args["vertexai"] = True
        if api_key:
            # Vertex AI Express Mode: API key only, no project/location
            genai_args["api_key"] = api_key
        else:
            if not project:
                raise Exception("Vertex AI requires GOOGLE_CLOUD_PROJECT")
            if not location:
                raise Exception("Vertex AI requires GOOGLE_CLOUD_LOCATION")
            genai_args["project"] = project
            genai_args["location"] = location
            if adc_path:
                with open(adc_path) as f:
                    cfg = json.load(f)
                if _is_aws_wif_config(cfg):
                    # AWS WIF: bypass google-auth's IMDS-only path; let boto3 resolve creds
                    # (ECS task role, EC2, env, etc.) and auto-refresh.
                    logger.info(f"Using AWS WIF via boto3 supplier: {adc_path}")
                    genai_args["credentials"] = _build_aws_wif_credentials(cfg)
                else:
                    os.environ["GOOGLE_APPLICATION_CREDENTIALS"] = adc_path
                    logger.info(f"Using GOOGLE_APPLICATION_CREDENTIALS: {adc_path}")
            else:
                # Falls back to gcloud-cached ADC.
                # Set up locally with: gcloud auth application-default login
                logger.info("Using gcloud Application Default Credentials")
    elif api_key:
        genai_args["api_key"] = api_key
    else:
        raise Exception("No GENAI_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, or gcloud ADC configured")

    client = genai.Client(**genai_args)
    try:
        # Force auth + connectivity; cheap, just enumerates models
        next(iter(client.models.list()), None)
    except Exception as e:
        raise Exception(f"genai.Client validation failed: {e}") from e
    return client
