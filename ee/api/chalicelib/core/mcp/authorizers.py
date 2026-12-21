import hashlib
import hmac
import json
import logging

import jwt
from decouple import config
from fastapi import HTTPException

from chalicelib.utils import pg_client
from chalicelib.utils.TimeUTC import TimeUTC
from chalicelib.utils.log import sanitize
from schemas import schemas, MCP

logger = logging.getLogger(__name__)

AUDIENCE = "mcp:OpenReplay"
# time allowed between the approval and the token being collected; 0 disables the limit
MCP_LOGIN_TIMEOUT_S = config("MCP_LOGIN_TIMEOUT_S", cast=int, default=300)
# MCP apps that predate the approval code (they send no app_version on the authorize link) collect
# the token without it. While this is on, a login can be collected with client_id and state alone,
# both known to whoever wrote the authorize link: set it to false once the apps are updated.
MCP_ALLOW_LEGACY_LOGIN = config("MCP_ALLOW_LEGACY_LOGIN", cast=bool, default=True)


def get_supported_audience():
    return [AUDIENCE]


def is_mcp_token(token: str) -> bool:
    try:
        if len(token) < 5 or "." not in token:
            return False
        decoded_token = jwt.decode(token, options={"verify_signature": False, "verify_exp": False})
        audience = decoded_token.get("aud")
        return audience == AUDIENCE
    except jwt.InvalidTokenError:
        logger.error(f"Invalid token for is_mcp_token: {sanitize(token, max_length=16)}...")
        raise


def jwt_authorizer(scheme: str, token: str, leeway=0) -> dict | None:
    if scheme.lower() != "bearer" or len(token) < 5:
        return None
    try:
        payload = jwt.decode(jwt=token,
                             key=config("JWT_MCP_SECRET"),
                             algorithms=config("JWT_MCP_ALGORITHM"),
                             audience=get_supported_audience(),
                             leeway=leeway)
    except jwt.ExpiredSignatureError:
        logger.debug("! JWT Expired signature")
        return None
    except jwt.exceptions.InvalidSignatureError:
        logger.warning("! JWT Signature verification failed")
        return None
    except BaseException as e:
        logger.warning("! JWT Base Exception", exc_info=e)
        return None
    return payload


def generate_jwt(user_id, tenant_id, iat, jti, client_id):
    token = jwt.encode(
        payload={
            "userId": user_id,
            "tenantId": tenant_id,
            "exp": iat + config("JWT_MCP_EXPIRATION", cast=int),
            "iss": config("JWT_ISSUER"),
            "iat": iat,
            "jti": jti,
            "aud": AUDIENCE,
            "clientId": client_id
        },
        key=config("JWT_MCP_SECRET"),
        algorithm=config("JWT_MCP_ALGORITHM")
    )
    return token


def approval_code(user_id, client_id, state) -> str:
    """Code shown to the user who approved a login, and required to collect the token.
    state and client_id come from the link, so whoever wrote the link knows them;
    the code is only shown to the approving user, who gives it to their own MCP app.
    It is derived (not stored): 64 bits of an HMAC over the approval's identity."""
    message = json.dumps(["mcp-approval-code", user_id, client_id, state]).encode()
    return hmac.new(config("JWT_MCP_SECRET").encode(), message, hashlib.sha256).hexdigest()[:16]


def store_token_request(data: MCP.AuthorizeSchema, cotext: schemas.CurrentContext) -> str:
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            """
            INSERT INTO public.mcp_authentication_tokens(user_id, client_id, state, iat)
            VALUES (%(user_id)s, %(client_id)s, %(state)s,
                    timezone('utc'::text, now() - INTERVAL '10s')) ON CONFLICT DO NOTHING;""",
            {"client_id": data.client_id, "state": data.state,
             "user_id": cotext.user_id, },
        )
        cur.execute(query=query)
    return approval_code(user_id=cotext.user_id, client_id=data.client_id, state=data.state)


def get_token_by_state(client_id, state, code=None):
    """Returns the JWT of the user who approved (client_id, state) and was shown `code`.
    Without a code the request comes from an outdated MCP app: see MCP_ALLOW_LEGACY_LOGIN."""
    if code is None:
        if not MCP_ALLOW_LEGACY_LOGIN:
            raise HTTPException(status_code=404, detail="State not found or token already generated")
        legacy = True
        code = b""
    else:
        legacy = False
        code = code.strip().lower().encode()
    row = None
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            """
            SELECT user_id
            FROM public.mcp_authentication_tokens
            WHERE client_id = %(client_id)s
              AND state = %(state)s
              AND NOT generated
              AND iat IS NOT NULL;""",
            {"client_id": client_id, "state": state},
        )
        cur.execute(query=query)
        # several users may have approved the same link: only the one whose code was presented is redeemed
        user_id = None
        for r in cur.fetchall():
            expected = approval_code(user_id=r["user_id"], client_id=client_id, state=state).encode()
            if hmac.compare_digest(expected, code) or (legacy and user_id is None):
                user_id = r["user_id"]
        if user_id is not None:
            query = cur.mogrify(
                # @formatter:off
                """
                UPDATE public.mcp_authentication_tokens
                SET generated= TRUE
                WHERE user_id = %(user_id)s
                  AND client_id = %(client_id)s
                  AND state = %(state)s
                  AND NOT generated
                  AND iat IS NOT NULL
                RETURNING *,EXTRACT(epoch FROM iat)::BIGINT AS iat,
                    (SELECT tenant_id
                     FROM public.users
                     WHERE users.user_id = mcp_authentication_tokens.user_id
                        AND users.deleted_at IS NULL) AS tenant_id;""",
                # @formatter:on
                {"user_id": user_id, "client_id": client_id, "state": state},
            )
            cur.execute(query=query)
            row = cur.fetchone()

    if legacy and row is not None:
        logger.warning(f"MCP login collected without an approval code (outdated MCP app), user_id={row['user_id']}")
    # a wrong code answers like an unknown state
    if row is None:
        raise HTTPException(status_code=404, detail="State not found or token already generated")
    # row["iat"] is in epoch seconds, TimeUTC.now() is in epoch milliseconds
    if MCP_LOGIN_TIMEOUT_S > 0 and TimeUTC.now() > (row["iat"] + MCP_LOGIN_TIMEOUT_S) * 1000:
        raise HTTPException(status_code=408, detail="Login timed out")

    return generate_jwt(user_id=row["user_id"], tenant_id=row["tenant_id"], iat=row["iat"], client_id=client_id,
                        jti=row["jti"])


def logout(user_id):
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            """
            UPDATE public.mcp_authentication_tokens
            SET iat= NULL
            WHERE user_id = %(user_id)s
              AND state = %(state)s;""",
            {"user_id": user_id},
        )
        cur.execute(query=query)
