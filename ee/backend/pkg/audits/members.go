package audits

import (
	"fmt"

	"openreplay/backend/pkg/db/postgres/pool"
)

// Members says which users may be emailed an audit's report: active users of
// the project's tenant with an email address who can open the project (their
// role covers all projects or lists this one) and, where roles apply (EE, or an
// enterprise plan), have the AUDITS permission. Satisfied by NewMembers.
type Members interface {
	Allowed(projectID int, ids []uint64) (map[uint64]bool, error)
}

type projectMembers struct{ conn pool.Pool }

// NewMembers reads recipients from public.users, roles and tenants.
func NewMembers(conn pool.Pool) Members { return &projectMembers{conn: conn} }

func (m *projectMembers) Allowed(projectID int, ids []uint64) (map[uint64]bool, error) {
	out := map[uint64]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	asInt := make([]int64, len(ids))
	for i, id := range ids {
		asInt[i] = int64(id)
	}
	rows, err := m.conn.Query(`
		SELECT u.user_id
		FROM public.users u
		JOIN public.projects p ON p.project_id = $1 AND p.tenant_id = u.tenant_id AND p.deleted_at IS NULL
		JOIN public.tenants t ON t.tenant_id = u.tenant_id AND t.deleted_at IS NULL
		JOIN public.roles r ON r.role_id = u.role_id
		WHERE u.user_id = ANY($2::bigint[]) AND u.deleted_at IS NULL AND NOT u.service_account
		  AND coalesce(u.email, '') <> ''
		  AND (r.all_projects OR EXISTS (SELECT 1 FROM public.roles_projects rp
		                                 WHERE rp.role_id = r.role_id AND rp.project_id = p.project_id))
		  AND (CASE WHEN to_jsonb(t) ? 'plan' THEN coalesce(to_jsonb(t) -> 'plan' ->> 'type', '') <> 'enterprise' ELSE FALSE END
		       OR 'AUDITS' = ANY(r.permissions))`, projectID, asInt)
	if err != nil {
		return nil, fmt.Errorf("read audit recipients: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("read audit recipients: %w", err)
		}
		out[uint64(id)] = true
	}
	return out, rows.Err()
}
