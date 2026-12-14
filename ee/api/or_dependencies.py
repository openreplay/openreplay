import json
import logging
from typing import Callable

from fastapi import HTTPException, Depends, Security
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.routing import APIRoute
from fastapi.security import SecurityScopes
from starlette import status
from starlette.exceptions import HTTPException
from starlette.requests import Request
from starlette.responses import Response, JSONResponse

import schemas
from chalicelib.core import traces
from chalicelib.utils import helper
from chalicelib.utils.log import sanitize

logger = logging.getLogger(__name__)


async def OR_context(request: Request) -> schemas.CurrentContext:
    if hasattr(request.state, "currentContext"):
        return request.state.currentContext
    else:
        raise Exception("currentContext not found")


MAX_VALIDATION_ERRORS = 20


def validation_errors(exc: RequestValidationError) -> list:
    # "input"/"ctx" hold the raw request payload (before SecretStr wrapping): never log or return them,
    # a "missing" error would repeat the whole body once per missing field.
    # The number of errors is limited too, a list of invalid items gives several errors per item.
    return [{k: v for k, v in e.items() if k not in ("input", "ctx")}
            for e in exc.errors()[:MAX_VALIDATION_ERRORS]]


async def validation_exception_handler(request: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                        content={"detail": jsonable_encoder(validation_errors(exc))})


class ORRoute(APIRoute):
    def get_route_handler(self) -> Callable:
        original_route_handler = super().get_route_handler()

        async def custom_route_handler(request: Request) -> Response:
            try:
                response: Response = await original_route_handler(request)
            except RequestValidationError as exc:
                # 422 validation exception
                logger.warning(
                    f"!!! 422 exception when calling: {sanitize(request.method, max_length=16)} {sanitize(str(request.url))}")
                errors = validation_errors(exc)
                logger.warning(errors)
                for e in exc.errors():
                    if e.get("msg", "").endswith("must be alphanumeric"):
                        return JSONResponse(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                                            content={"errors": [e["msg"][18:]], "detail": errors})
                # handled by validation_exception_handler
                raise exc
            except HTTPException as e:
                if e.status_code // 100 == 4:
                    return JSONResponse(content={"errors": e.detail if isinstance(e.detail, list) else [e.detail]},
                                        status_code=e.status_code)
                elif e.status_code // 100 == 5:
                    logger.error(f"!!! status code:{e.status_code}")
                    logger.exception(e)
                    return JSONResponse(content={"errors": ["Internal server error."]},
                                        status_code=e.status_code)
                else:
                    raise e
            except Exception as e:
                logger.exception(e)
                return JSONResponse(content={"errors": ["Internal server error."]},
                                    status_code=status.HTTP_500_INTERNAL_SERVER_ERROR)

            if isinstance(response, JSONResponse):
                response: JSONResponse = response
                body = json.loads(response.body.decode('utf8'))
                response.body = response.render(helper.cast_session_id_to_string(body))
                response.headers["Content-Length"] = str(len(response.body))
                if response.status_code == 200 \
                        and body is not None and isinstance(body, dict) \
                        and body.get("errors") is not None:
                    if "not found" in body["errors"][0]:
                        response.status_code = status.HTTP_404_NOT_FOUND
                    else:
                        response.status_code = status.HTTP_400_BAD_REQUEST
            traces.trace(action=self.name, path_format=self.path_format, request=request, response=response)
            return response

        return custom_route_handler


def __check(security_scopes: SecurityScopes, context: schemas.CurrentContext = Depends(OR_context)):
    s_p = 0
    for scope in security_scopes.scopes:
        if isinstance(scope, schemas.ServicePermissions):
            s_p += 1
        if context.service_account and not isinstance(scope, schemas.ServicePermissions) \
                or not context.service_account and not isinstance(scope, schemas.Permissions):
            continue
        if scope not in context.permissions:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                                detail="Not enough permissions")
    if context.service_account and s_p == 0:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                            detail="Not enough permissions (service account)")


def OR_scope(*scopes):
    return Security(__check, scopes=list(scopes))


def __check_role(required_roles: SecurityScopes, context: schemas.CurrentContext = Depends(OR_context)):
    if len(required_roles.scopes) > 0:
        if context.role not in required_roles.scopes:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED,
                                detail="You need a different role to access this resource")


def OR_role(*required_roles):
    return Security(__check_role, scopes=list(required_roles))
