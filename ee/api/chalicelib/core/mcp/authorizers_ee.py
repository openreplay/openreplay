from . import authorizers as _base
from .authorizers import *

# tenant of the approving user (multi-tenant): a trusted SQL expression, never user input
_TENANT_ID_SQL = """(SELECT tenant_id
                 FROM public.users
                 WHERE users.user_id = mcp_authentication_tokens.user_id
                    AND users.deleted_at IS NULL)"""


def get_token_by_state(client_id, state, code):
    return _base.get_token_by_state(client_id=client_id, state=state, code=code, tenant_id_sql=_TENANT_ID_SQL)
