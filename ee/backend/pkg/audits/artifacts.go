package audits

import (
	"fmt"
)

// ArtifactKind names one downloadable rendering of a finished audit's report.
type ArtifactKind string

const (
	ArtifactPDF    ArtifactKind = "pdf"
	ArtifactSlides ArtifactKind = "slides"
	// ArtifactHTML is the self-contained report page the report job stores.
	ArtifactHTML ArtifactKind = "html"
)

// artifactColumns maps each kind to the column holding its object key. The
// column name is interpolated into SQL, so only kinds listed here can reach a
// query.
var artifactColumns = map[ArtifactKind]string{
	ArtifactPDF:    "pdf_key",
	ArtifactSlides: "slides_key",
	ArtifactHTML:   "html_key",
}

// ParseArtifactKind validates a kind taken from a request path.
func ParseArtifactKind(s string) (ArtifactKind, bool) {
	k := ArtifactKind(s)
	_, ok := artifactColumns[k]
	return k, ok
}

// Presigner turns an object key into a short-lived download URL. Satisfied by
// objectstorage.ObjectStorage; declared narrowly here so the handler can be
// tested without one.
type Presigner interface {
	GetPreSignedDownloadUrlFromBucket(bucket, key string) (string, error)
}

// SetArtifact records where the producer stored one rendering of the report.
// Renderings are of the report, so only a ready audit can have one: on any
// other status the call fails with ErrReportNotReady rather than recording a
// file the list would then offer for an audit that has nothing to render.
func (s *auditsImpl) SetArtifact(projectID int, auditID string, kind ArtifactKind, key string) error {
	col, ok := artifactColumns[kind]
	if !ok {
		return fmt.Errorf("%w: unknown artifact kind %q", ErrInvalidConfig, kind)
	}
	if key == "" {
		return fmt.Errorf("%w: empty artifact key", ErrInvalidConfig)
	}
	var id string
	err := s.pgconn.QueryRow(`UPDATE public.audits SET `+col+`=$3
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL AND status='ready'
		RETURNING audit_id`, projectID, auditID, key).Scan(&id)
	if err != nil {
		if isNoRows(err) {
			a, getErr := s.Get(projectID, auditID)
			if getErr != nil {
				return getErr
			}
			return fmt.Errorf("%w: audit is %s", ErrReportNotReady, a.Status)
		}
		return fmt.Errorf("set audit artifact: %w", err)
	}
	return nil
}

// ArtifactKey returns the object key of one rendering, or ErrArtifactNotFound
// when that rendering has not been produced.
func (s *auditsImpl) ArtifactKey(projectID int, auditID string, kind ArtifactKind) (string, error) {
	col, ok := artifactColumns[kind]
	if !ok {
		return "", fmt.Errorf("%w: unknown artifact kind %q", ErrInvalidConfig, kind)
	}
	var key *string
	err := s.pgconn.QueryRow(`SELECT `+col+` FROM public.audits
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL`, projectID, auditID).Scan(&key)
	if err != nil {
		if isNoRows(err) {
			return "", ErrAuditNotFound
		}
		return "", fmt.Errorf("get audit artifact: %w", err)
	}
	if key == nil || *key == "" {
		return "", fmt.Errorf("%w: no %s for this audit", ErrArtifactNotFound, kind)
	}
	return *key, nil
}
