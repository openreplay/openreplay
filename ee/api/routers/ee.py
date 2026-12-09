from chalicelib.core import assist_records
from chalicelib.core.sessions import sessions_pg
from chalicelib.core import unlock

unlock.check()

from or_dependencies import OR_context, OR_scope
from schemas import Permissions, ServicePermissions
from routers.base import get_routers
import schemas
from fastapi import Depends, Body

public_app, app, app_apikey = get_routers()


@app.put('/{projectId}/assist/save', tags=["assist"],
         dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def sign_record_for_upload(projectId: int, data: schemas.AssistRecordPayloadSchema = Body(...),
                           context: schemas.CurrentContext = Depends(OR_context)):
    if not sessions_pg.session_exists(project_id=projectId, session_id=data.session_id):
        return {"errors": ["Session not found"]}
    return {"data": assist_records.presign_record(project_id=projectId, data=data, context=context)}


@app.put('/{projectId}/assist/save/done', tags=["assist"],
         dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def save_record_after_upload(projectId: int, data: schemas.AssistRecordSavePayloadSchema = Body(...),
                             context: schemas.CurrentContext = Depends(OR_context)):
    if not sessions_pg.session_exists(project_id=projectId, session_id=data.session_id):
        return {"errors": ["Session not found"]}
    result = assist_records.save_record(project_id=projectId, data=data, context=context)
    if "errors" in result:
        return result
    return {"data": {"URL": result}}


@app.post('/{projectId}/assist/records', tags=["assist"],
          dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def search_records(projectId: int, data: schemas.AssistRecordSearchPayloadSchema = Body(...),
                   context: schemas.CurrentContext = Depends(OR_context)):
    return {"data": assist_records.search_records(project_id=projectId, data=data, context=context)}


@app.get('/{projectId}/assist/records/{recordId}', tags=["assist"],
         dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def get_record(projectId: int, recordId: int, context: schemas.CurrentContext = Depends(OR_context)):
    return {"data": assist_records.get_record(project_id=projectId, record_id=recordId, context=context)}


@app.post('/{projectId}/assist/records/{recordId}', tags=["assist"],
          dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def update_record(projectId: int, recordId: int, data: schemas.AssistRecordUpdatePayloadSchema = Body(...),
                  context: schemas.CurrentContext = Depends(OR_context)):
    result = assist_records.update_record(project_id=projectId, record_id=recordId, data=data, context=context)
    if "errors" in result:
        return result
    return {"data": result}


@app.delete('/{projectId}/assist/records/{recordId}', tags=["assist"],
            dependencies=[OR_scope(Permissions.ASSIST_LIVE, ServicePermissions.ASSIST_LIVE)])
def delete_record(projectId: int, recordId: int, _=Body(None),
                  context: schemas.CurrentContext = Depends(OR_context)):
    result = assist_records.delete_record(project_id=projectId, record_id=recordId, context=context)
    if "errors" in result:
        return result
    return {"data": result}
