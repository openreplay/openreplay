from fastapi import HTTPException
from psycopg2.extras import Json
from starlette import status

from .users import *
# not exported by the wildcard import (underscore-prefixed)
from .users import __get_invitation_link


def update(tenant_id, user_id, changes, output=True):
    AUTH_KEYS = ["password", "invitationToken", "invitedAt", "changePwdExpireAt", "changePwdToken"]
    if len(changes.keys()) == 0:
        return None

    sub_query_users = []
    sub_query_bauth = []
    for key in changes.keys():
        if key in AUTH_KEYS:
            if key == "password":
                sub_query_bauth.append("password = crypt(%(password)s, gen_salt('bf', 12))")
                sub_query_bauth.append("changed_at = timezone('utc'::text, now())")
                # a new password ends every session: tokens issued before it stop matching
                sub_query_users.append("jwt_iat = NULL")
                sub_query_users.append("mcp_jwt_iat = NULL")
                sub_query_bauth.append("change_pwd_expire_at = NULL")
                sub_query_bauth.append("change_pwd_token = NULL")
                sub_query_bauth.append("invitation_token = NULL")
                sub_query_bauth.append("invited_at = NULL")
            else:
                sub_query_bauth.append(f"{helper.key_to_snake_case(key)} = %({key})s")
        else:
            if helper.key_to_snake_case(key) == "role_id":
                sub_query_users.append("""role_id=(SELECT COALESCE((SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND role_id = %(role_id)s),
                                                (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name = 'Member' LIMIT 1),
                                                (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name != 'Owner' LIMIT 1)))""")
            elif (
                    key == "data"
            ):  # this is hardcoded, maybe a generic solution would be better
                sub_query_users.append(f"data = data || %({(key)})s")
            else:
                sub_query_users.append(f"{helper.key_to_snake_case(key)} = %({key})s")
    # the cached user holds the role and the permissions of its role_id
    role_changed = any(helper.key_to_snake_case(key) in ("role", "role_id") for key in changes.keys())
    changes["role_id"] = changes.get("roleId", changes.get("role_id"))
    if "data" in changes:
        changes["data"] = Json(changes["data"])
    with pg_client.PostgresClient() as cur:
        if len(sub_query_users) > 0:
            query = cur.mogrify(
                f"""\
                UPDATE public.users
                SET {" ,".join(sub_query_users)}
                WHERE users.user_id = %(user_id)s
                  AND users.tenant_id = %(tenant_id)s;""",
                {"tenant_id": tenant_id, "user_id": user_id, **changes}
            )
            cur.execute(query)
        if len(sub_query_bauth) > 0:
            query = cur.mogrify(
                f"""\
                UPDATE public.basic_authentication
                SET {" ,".join(sub_query_bauth)}
                WHERE basic_authentication.user_id = %(user_id)s;""",
                {"tenant_id": tenant_id, "user_id": user_id, **changes}
            )
            cur.execute(query)
    if role_changed:
        remove_from_cache(user_id=user_id, tenant_id=tenant_id)
    if not output:
        return None
    return get_user(user_id=user_id, tenant_id=tenant_id)


@cached(cache, lock=cache_lock)
def get_user(user_id, tenant_id):
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                """SELECT users.user_id,
                          users.tenant_id,
                          email,
                          role,
                          users.name,
                          (CASE WHEN role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                          (CASE WHEN role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                          (CASE WHEN role = 'member' THEN TRUE ELSE FALSE END) AS member,
                          origin,
                          role_id,
                          roles.name                                           AS role_name,
                          roles.permissions,
                          roles.all_projects,
                          basic_authentication.password IS NOT NULL            AS has_password,
                          users.service_account,
                          settings
                   FROM public.users
                            LEFT JOIN public.basic_authentication ON users.user_id = basic_authentication.user_id
                            LEFT JOIN public.roles USING (role_id)
                   WHERE users.user_id = %(userId)s
                     AND users.deleted_at IS NULL
                     AND users.tenant_id = %(tenant_id)s
                     AND (roles.role_id IS NULL OR
                          roles.deleted_at IS NULL AND roles.tenant_id = %(tenant_id)s)
                   LIMIT 1;""",
                # @formatter:on
                {"userId": user_id, "tenant_id": tenant_id}
            )
        )
        r = cur.fetchone()
        result = helper.dict_to_camel_case(r)
        if result and isinstance(result, dict):
            if result.get("settings") is None or not isinstance(result.get("settings"), dict):
                result["settings"] = {}
            if not result["settings"].get("modules"):
                result["settings"]["modules"] = []
        return result


def get_member(tenant_id, user_id):
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                """SELECT users.user_id,
                          users.email,
                          users.role,
                          users.name,
                          users.created_at,
                          (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END) AS super_admin,
                          (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END) AS admin,
                          (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                          DATE_PART('day', timezone('utc'::text, now()) \
                              - COALESCE(basic_authentication.invited_at, '2000-01-01'::timestamp)) >=1 AS expired_invitation,
                          invitation_token,
                          basic_authentication.password IS NOT NULL OR users.origin IS NOT NULL AS joined,
                          role_id,
                          roles.name AS role_name
                   FROM public.users
                            LEFT JOIN public.basic_authentication ON users.user_id = basic_authentication.user_id
                            LEFT JOIN public.roles USING (role_id)
                   WHERE users.deleted_at IS NULL
                     AND users.user_id = %(user_id)s
                     AND users.tenant_id = %(tenant_id)s
                   ORDER BY name, user_id""",
                # @formatter:on
                {"tenant_id": tenant_id, "user_id": user_id}
            )
        )
        u = helper.dict_to_camel_case(cur.fetchone())
        if u:
            u["createdAt"] = TimeUTC.datetime_to_timestamp(u["createdAt"])
            invitation_token = u.pop("invitationToken")
            if invitation_token and not u["joined"]:
                u["invitationLink"] = __get_invitation_link(invitation_token)
            else:
                u["invitationLink"] = None

    return u


def get_members(tenant_id):
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                """SELECT users.user_id,
                          users.email,
                          users.role,
                          users.name,
                          users.created_at,
                          (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END)             AS super_admin,
                          (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END)             AS admin,
                          (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END)            AS member,
                          DATE_PART('day', timezone('utc'::text, now()) \
                              - COALESCE(basic_authentication.invited_at, '2000-01-01'::timestamp)) >=
                          1                                                                     AS expired_invitation,
                          basic_authentication.password IS NOT NULL OR users.origin IS NOT NULL AS joined,
                          invitation_token,
                          role_id,
                          roles.name                                                            AS role_name
                   FROM public.users
                            LEFT JOIN public.basic_authentication ON users.user_id = basic_authentication.user_id
                            LEFT JOIN public.roles USING (role_id)
                   WHERE users.deleted_at IS NULL
                     AND users.tenant_id = %(tenant_id)s
                     AND NOT users.service_account
                   ORDER BY name, user_id""",
                # @formatter:on
                {"tenant_id": tenant_id},
            )
        )
        r = cur.fetchall()
        if len(r):
            r = helper.list_to_camel_case(r)
            for u in r:
                u["createdAt"] = TimeUTC.datetime_to_timestamp(u["createdAt"])
                invitation_token = u.pop("invitationToken")
                if invitation_token and not u["joined"]:
                    u["invitationLink"] = __get_invitation_link(invitation_token)
                else:
                    u["invitationLink"] = None
            return r

    return []


def change_password(tenant_id, user_id, email, old_password, new_password):
    item = get_user(tenant_id=tenant_id, user_id=user_id)
    if item is None:
        return {"errors": ["access denied"]}
    if (
            item["origin"] is not None
            and config("enforce_SSO", cast=bool, default=False)
            and not item["superAdmin"]
            and helper.is_saml2_available()
    ):
        return {
            "errors": ["Please use your SSO to change your password, enforced by admin"]
        }
    if item["origin"] is not None and item["hasPassword"] is False:
        return {
            "errors": [
                "cannot change your password because you are logged-in from an SSO service"
            ]
        }
    if old_password == new_password:
        return {"errors": ["old and new password are the same"]}
    auth = authenticate(email, old_password, for_change_password=True)
    if auth is None:
        return {"errors": ["wrong password"]}
    changes = {"password": new_password}
    user = update(tenant_id=tenant_id, user_id=user_id, changes=changes)
    mcp_authorizers.logout(user_id=user_id)
    r = authenticate(user["email"], new_password)

    return {
        "jwt": r.pop("jwt"),
        "refreshToken": r.pop("refreshToken"),
        "refreshTokenMaxAge": r.pop("refreshTokenMaxAge"),
        "spotJwt": r.pop("spotJwt"),
        "spotRefreshToken": r.pop("spotRefreshToken"),
        "spotRefreshTokenMaxAge": r.pop("spotRefreshTokenMaxAge"),
        "tenantId": tenant_id,
    }


def set_password_invitation(tenant_id, user_id, new_password):
    changes = {"password": new_password}
    user = update(tenant_id=tenant_id, user_id=user_id, changes=changes)
    r = authenticate(user["email"], new_password)
    mcp_authorizers.logout(user_id=user_id)
    return {
        "jwt": r.pop("jwt"),
        "refreshToken": r.pop("refreshToken"),
        "refreshTokenMaxAge": r.pop("refreshTokenMaxAge"),
        "spotJwt": r.pop("spotJwt"),
        "spotRefreshToken": r.pop("spotRefreshToken"),
        "spotRefreshTokenMaxAge": r.pop("spotRefreshTokenMaxAge"),
        "tenantId": tenant_id,
        **r,
    }


def get_by_email_only(email):
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                """SELECT users.user_id,
                          users.tenant_id,
                          users.email,
                          users.role,
                          users.name,
                          (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                          (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                          (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                          origin,
                          basic_authentication.password IS NOT NULL                  AS has_password,
                          role_id,
                          internal_id,
                          roles.name                                                 AS role_name
                   FROM public.users
                            LEFT JOIN public.basic_authentication USING (user_id)
                            LEFT JOIN public.roles USING (role_id)
                   WHERE users.email = %(email)s
                     AND users.deleted_at IS NULL LIMIT 1;""",
                {"email": email},
            )
        )
        r = cur.fetchone()
    return helper.dict_to_camel_case(r)


def auth_exists(user_id, tenant_id, jwt_iat, mcp: bool = False) -> bool:
    # the iat of the user's last login of that kind: MCP logins are tracked apart from dashboard ones
    iat_column = "mcp_jwt_iat" if mcp else "jwt_iat"
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                f"""SELECT user_id,
                          EXTRACT(epoch FROM {iat_column})::BIGINT AS jwt_iat, changed_at,
                          service_account,
                          basic_authentication.user_id IS NOT NULL AS has_basic_auth
                   FROM public.users
                            LEFT JOIN public.basic_authentication USING (user_id)
                   WHERE user_id = %(userId)s
                     AND deleted_at IS NULL 
                     AND tenant_id = %(tenant_id)s
                   LIMIT 1;""",
                # @formatter:on
                {"userId": user_id, "tenant_id": tenant_id},
            )
        )
        r = cur.fetchone()
    return r is not None and (
            not mcp and r["service_account"] and not r["has_basic_auth"]
            or r.get("jwt_iat") is not None and (abs(jwt_iat - r["jwt_iat"]) <= 1)
    )


def refresh_auth_exists(user_id, tenant_id, jwt_jti, jwt_iat):
    # jwt_refresh_iat is set at login and kept by every refresh: it ties the token to its login
    if jwt_jti is None or jwt_iat is None:
        return False
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                """SELECT user_id
                   FROM public.users
                   WHERE user_id = %(userId)s
                     AND tenant_id = %(tenant_id)s
                     AND deleted_at IS NULL
                     AND jwt_refresh_jti = %(jwt_jti)s
                     AND EXTRACT(epoch FROM jwt_refresh_iat)::BIGINT = %(jwt_iat)s
                   LIMIT 1;""",
                # @formatter:on
                {"userId": user_id, "tenant_id": tenant_id, "jwt_jti": jwt_jti, "jwt_iat": jwt_iat},
            )
        )
        r = cur.fetchone()
    return r is not None


def authenticate(email, password, for_change_password=False) -> dict | None:
    if config("enforce_SSO", cast=bool, default=False) and helper.is_saml2_available():
        return {"errors": ["must sign-in with SSO, enforced by admin"]}
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            # @formatter:off
            """SELECT users.user_id,
                      users.tenant_id,
                      users.role,
                      users.name,
                      (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                      (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                      (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                      users.origin,
                      users.role_id,
                      roles.name                                                 AS role_name,
                      roles.permissions,
                      users.service_account
               FROM public.users
                        INNER JOIN public.basic_authentication USING (user_id)
                        LEFT JOIN public.roles ON (roles.role_id = users.role_id AND roles.tenant_id = users.tenant_id)
               WHERE users.email = %(email)s
                 AND basic_authentication.password = crypt(%(password)s, basic_authentication.password)
                 AND basic_authentication.user_id =
                     (SELECT su.user_id FROM public.users AS su WHERE su.email = %(email)s AND su.deleted_at IS NULL
                   LIMIT 1)
                 AND (roles.role_id IS NULL
                  OR roles.deleted_at IS NULL)
               LIMIT 1;""",
            # @formatter:on
            {"email": email, "password": password}
        )

        cur.execute(query)
        r = cur.fetchone()
        if r is None and helper.is_saml2_available():
            query = cur.mogrify(
                # @formatter:off
                """SELECT 1
                   FROM public.users
                   WHERE users.email = %(email)s
                     AND users.deleted_at IS NULL
                     AND users.origin IS NOT NULL 
                   LIMIT 1;""",
                # @formatter:on
                {"email": email}
            )
            cur.execute(query)
            if cur.fetchone() is not None:
                return {"errors": ["must sign-in with SSO"]}

    if r is not None:
        if for_change_password:
            return {}
        r = helper.dict_to_camel_case(r)
        if r["serviceAccount"]:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="service account is not authorized to login",
            )
        elif (
                config("enforce_SSO", cast=bool, default=False)
                and helper.is_saml2_available()
        ):
            return {"errors": ["must sign-in with SSO, enforced by admin"]}

        j_r = change_jwt_iat_jti(user_id=r["userId"])
        response = {
            "jwt": authorizers.generate_jwt(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.jwt_iat,
                aud=AUDIENCE,
            ),
            "refreshToken": authorizers.generate_jwt_refresh(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.jwt_refresh_iat,
                aud=AUDIENCE,
                jwt_jti=j_r.jwt_refresh_jti,
                for_spot=False,
            ),
            "refreshTokenMaxAge": config("JWT_REFRESH_EXPIRATION", cast=int),
            "email": email,
            "spotJwt": authorizers.generate_jwt(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.spot_jwt_iat,
                aud=spot.AUDIENCE,
                for_spot=True,
            ),
            "spotRefreshToken": authorizers.generate_jwt_refresh(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.spot_jwt_refresh_iat,
                aud=spot.AUDIENCE,
                jwt_jti=j_r.spot_jwt_refresh_jti,
                for_spot=True,
            ),
            "spotRefreshTokenMaxAge": config("JWT_SPOT_REFRESH_EXPIRATION", cast=int),
            **r,
        }
        return response

    return None


def get_user_role(tenant_id, user_id):
    with pg_client.PostgresClient() as cur:
        cur.execute(
            cur.mogrify(
                # @formatter:off
                """SELECT users.user_id,
                          users.email,
                          users.role,
                          users.name,
                          users.created_at,
                          (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                          (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                          (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END) AS member
                   FROM public.users
                   WHERE users.deleted_at IS NULL
                     AND users.user_id = %(user_id)s
                     AND users.tenant_id = %(tenant_id)s 
                   LIMIT 1""",
                # @formatter:on
                {"tenant_id": tenant_id, "user_id": user_id}
            )
        )
        return helper.dict_to_camel_case(cur.fetchone())


def create_sso_user(tenant_id, email, admin, name, origin, role_id, internal_id=None):
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            # @formatter:off
            """ \
            WITH u AS (
                INSERT INTO public.users (tenant_id, email, role, name, data, origin, internal_id, role_id)
                VALUES (%(tenant_id)s, %(email)s, %(role)s, %(name)s, %(data)s, %(origin)s, %(internal_id)s, 
                    (SELECT COALESCE ((SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND role_id = %(role_id)s), 
                                      (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name = 'Member' LIMIT 1), 
                                      (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name != 'Owner' LIMIT 1))))
                RETURNING *), 
            au AS (
                INSERT INTO public.basic_authentication(user_id)
                VALUES ((SELECT user_id FROM u)))
            SELECT u.user_id AS id,
                   u.email,
                   u.role,
                   u.name,
                   (CASE WHEN u.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                   (CASE WHEN u.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                   (CASE WHEN u.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                   origin
            FROM u;""",
            # @formatter:on
            {
                "tenant_id": tenant_id,
                "email": email,
                "internal_id": internal_id,
                "role": "admin" if admin else "member",
                "name": name,
                "origin": origin,
                "role_id": role_id,
                "data": json.dumps({"lastAnnouncementView": TimeUTC.now()}),
            },
        )
        cur.execute(query)
        return helper.dict_to_camel_case(cur.fetchone())


def authenticate_sso(email: str, internal_id: str):
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            f"""SELECT users.user_id,
                      users.tenant_id,
                      users.role,
                      users.name,
                      (CASE WHEN users.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                      (CASE WHEN users.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                      (CASE WHEN users.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                      origin,
                      role_id,
                      service_account
               FROM public.users
               WHERE users.email = %(email)s;""",
            {"email": email},
        )

        cur.execute(query)
        r = cur.fetchone()

    if r is not None:
        r = helper.dict_to_camel_case(r)
        if r["serviceAccount"]:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="service account is not authorized to login",
            )
        j_r = change_jwt_iat_jti(user_id=r["userId"])
        response = {
            "jwt": authorizers.generate_jwt(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.jwt_iat,
                aud=AUDIENCE,
            ),
            "refreshToken": authorizers.generate_jwt_refresh(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.jwt_refresh_iat,
                aud=AUDIENCE,
                jwt_jti=j_r.jwt_refresh_jti,
            ),
            "refreshTokenMaxAge": config("JWT_REFRESH_EXPIRATION", cast=int),
            "spotJwt": authorizers.generate_jwt(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.spot_jwt_iat,
                aud=spot.AUDIENCE,
                for_spot=True,
            ),
            "spotRefreshToken": authorizers.generate_jwt_refresh(
                user_id=r["userId"],
                tenant_id=r["tenantId"],
                iat=j_r.spot_jwt_refresh_iat,
                aud=spot.AUDIENCE,
                jwt_jti=j_r.spot_jwt_refresh_jti,
                for_spot=True,
            ),
            "spotRefreshTokenMaxAge": config("JWT_SPOT_REFRESH_EXPIRATION", cast=int),
        }
        return response
    logger.warning(f"SSO user not found with email: {email} and internal_id: {internal_id}")
    return None


def restore_sso_user(
        user_id, tenant_id, email, admin, name, origin, role_id, internal_id=None
):
    with pg_client.PostgresClient() as cur:
        query = cur.mogrify(
            # @formatter:off
            """ \
            WITH u AS (
                        UPDATE public.users
                        SET tenant_id= %(tenant_id)s,
                            role= %(role)s,
                            name= %(name)s,
                            data= %(data)s,
                            origin= %(origin)s,
                            internal_id= %(internal_id)s,
                            role_id= (SELECT COALESCE((SELECT role_id
                                                       FROM roles
                                                       WHERE tenant_id = %(tenant_id)s
                                                         AND role_id = %(role_id)s),
                                                      (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name = 'Member'
                                                      LIMIT 1),
                                                            (SELECT role_id FROM roles WHERE tenant_id = %(tenant_id)s AND name != 'Owner' LIMIT 1))),
                            deleted_at= NULL,
                            created_at= default,
                            api_key= default,
                            jwt_iat= NULL,
                            mcp_jwt_iat= NULL,
                            weekly_report= default
                        WHERE user_id = %(user_id)s 
                        RETURNING *),
                au AS (
                        UPDATE public.basic_authentication
                        SET password= default, invitation_token= default, invited_at= default, change_pwd_token= default, change_pwd_expire_at= default, changed_at= NULL
                        WHERE user_id = %(user_id)s
                        RETURNING user_id)
            SELECT u.user_id AS id,
                   u.email,
                   u.role,
                   u.name,
                   (CASE WHEN u.role = 'owner' THEN TRUE ELSE FALSE END)  AS super_admin,
                   (CASE WHEN u.role = 'admin' THEN TRUE ELSE FALSE END)  AS admin,
                   (CASE WHEN u.role = 'member' THEN TRUE ELSE FALSE END) AS member,
                   origin
            FROM u;""",
            # @formatter:on
            {
                "tenant_id": tenant_id,
                "email": email,
                "internal_id": internal_id,
                "role": "admin" if admin else "member",
                "name": name,
                "origin": origin,
                "role_id": role_id,
                "data": json.dumps({"lastAnnouncementView": TimeUTC.now()}),
                "user_id": user_id,
            },
        )
        cur.execute(query)
        restored = helper.dict_to_camel_case(cur.fetchone())
    # the user comes back with a new role and role_id (and was cached as missing while deleted)
    remove_from_cache(user_id=user_id, tenant_id=tenant_id)
    return restored
