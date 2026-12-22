package service

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/flakeid"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/user"
)

// recordingPool keeps the arguments of the last statement.
type recordingPool struct {
	pool.Pool
	args []interface{}
}

type countRow struct{}

func (countRow) Scan(dest ...interface{}) error {
	*dest[0].(*int) = 1
	return nil
}

func (p *recordingPool) Exec(sql string, args ...interface{}) error {
	p.args = args
	return nil
}

func (p *recordingPool) QueryRow(sql string, args ...interface{}) pgx.Row {
	p.args = args
	return countRow{}
}

// Postgres refuses a name cut in the middle of a character.
func TestLongNameIsCutBetweenCharacters(t *testing.T) {
	p := &recordingPool{}
	spots := NewSpots(logger.New(), p, flakeid.NewFlaker(1))
	owner := &user.User{ID: 7, TenantID: 1}

	for _, title := range []string{"Панель администратора: заказы", "订单管理系统 - 后台管理 - 示例科技有限公司", strings.Repeat("a", 80)} {
		name := "Issues in — " + title
		if _, err := spots.Add(owner, name, "", 1000, nil); err != nil {
			t.Fatalf("add %q: %v", name, err)
		}
		added := p.args[1].(string)
		if _, err := spots.UpdateName(owner, 1, name); err != nil {
			t.Fatalf("rename to %q: %v", name, err)
		}
		renamed := p.args[0].(string)

		for _, stored := range []string{added, renamed} {
			if !utf8.ValidString(stored) || !strings.HasPrefix(name, stored) || len(stored) <= MaxNameLength-utf8.UTFMax || len(stored) > MaxNameLength {
				t.Errorf("%q stored as %q", name, stored)
			}
		}
	}
}
