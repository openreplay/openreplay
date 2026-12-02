from .authorizers import *


def get_token_by_state(client_id, state):
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            # @formatter:off
            """
            UPDATE public.mcp_authentication_tokens
            SET generated= TRUE
            WHERE client_id = %(client_id)s
              AND state = %(state)s
              AND NOT generated
            RETURNING *,EXTRACT(epoch FROM iat)::BIGINT AS iat,
                (SELECT tenant_id
                 FROM public.users
                 WHERE users.user_id = mcp_authentication_tokens.user_id
                    AND users.deleted_at IS NULL) AS tenant_id;""",
            # @formatter:on
            {"client_id": client_id, "state": state},
        )
        cur.execute(query=query)
        row = cur.fetchone()

    if row is None:
        raise HTTPException(status_code=404, detail="State not found or token already generated")
    # row["iat"] is in epoch seconds, TimeUTC.now() is in epoch milliseconds
    if MCP_LOGIN_TIMEOUT_S > 0 and TimeUTC.now() > (row["iat"] + MCP_LOGIN_TIMEOUT_S) * 1000:
        raise HTTPException(status_code=408, detail="Login timed out")

    return generate_jwt(user_id=row["user_id"], tenant_id=row["tenant_id"], iat=row["iat"], client_id=client_id,
                        jti=row["jti"])
