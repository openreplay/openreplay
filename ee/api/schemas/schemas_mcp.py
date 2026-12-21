from pydantic import Field

from .overrides import BaseModel


class AuthorizeSchema(BaseModel):
    # state identifies a login on the public /v1/mcp/auth-status endpoint, so it must not be short.
    # It is not a secret on its own (whoever wrote the link knows it): collecting the token
    # also needs the approval code shown to the user who approved.
    state: str = Field(..., min_length=32)
    # client_id is to identify the running MCP app for a client
    client_id: str = Field(...)
