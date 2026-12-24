// Package httpx holds the small HTTP helpers shared by every boxd service:
// JSON encoding, the error envelope, body decoding with limits and bearer auth.
package httpx

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// Error codes defined by PROTOCOL.md §1.
const (
	CodeBadRequest       = "bad_request"
	CodeUnauthorized     = "unauthorized"
	CodePathForbidden    = "path_forbidden"
	CodeNotFound         = "not_found"
	CodeMethodNotAllowed = "method_not_allowed"
	CodeChecksumMismatch = "checksum_mismatch"
	CodeConflict         = "conflict"
	CodeTooLarge         = "too_large"
	CodeUnsupported      = "unsupported"
	CodeUnavailable      = "unavailable"
	CodeInternal         = "internal"
)

// Error is an error that knows its HTTP status and protocol code.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// Errorf builds an *Error.
func Errorf(status int, code, format string, args ...any) *Error {
	return &Error{Status: status, Code: code, Message: fmt.Sprintf(format, args...)}
}

// BadRequest is shorthand for a 400 error.
func BadRequest(format string, args ...any) *Error {
	return Errorf(http.StatusBadRequest, CodeBadRequest, format, args...)
}

// NotFound is shorthand for a 404 error.
func NotFound(format string, args ...any) *Error {
	return Errorf(http.StatusNotFound, CodeNotFound, format, args...)
}

// WriteJSON writes v as JSON with the given status.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
}

// WriteOK writes {"ok":true}.
func WriteOK(w http.ResponseWriter) { WriteJSON(w, http.StatusOK, map[string]bool{"ok": true}) }

// WriteError writes the protocol error envelope. Non-*Error values become 500.
func WriteError(w http.ResponseWriter, err error) {
	var he *Error
	if !errors.As(err, &he) {
		he = &Error{Status: http.StatusInternalServerError, Code: CodeInternal, Message: err.Error()}
	}
	WriteJSON(w, he.Status, map[string]any{"error": map[string]string{"code": he.Code, "message": he.Message}})
}

// DecodeJSON decodes a JSON request body of at most maxBytes into v.
// An empty body decodes as {} so that all-optional requests may omit it.
func DecodeJSON(r *http.Request, v any, maxBytes int64) error {
	body := http.MaxBytesReader(nil, r.Body, maxBytes)
	data, err := io.ReadAll(body)
	if err != nil {
		var mbe *http.MaxBytesError
		if errors.As(err, &mbe) {
			return Errorf(http.StatusRequestEntityTooLarge, CodeTooLarge, "request body exceeds %d bytes", maxBytes)
		}
		return BadRequest("read body: %v", err)
	}
	if len(strings.TrimSpace(string(data))) == 0 {
		data = []byte("{}")
	}
	if err := json.Unmarshal(data, v); err != nil {
		return BadRequest("invalid JSON: %v", err)
	}
	return nil
}

// Handler is an http handler that may return an error to be rendered.
type Handler func(w http.ResponseWriter, r *http.Request) error

// Wrap adapts a Handler to http.HandlerFunc.
func Wrap(h Handler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if err := h(w, r); err != nil {
			WriteError(w, err)
		}
	}
}

// ValidToken reports whether a configured token satisfies the protocol rules.
func ValidToken(tok string) error {
	if len(tok) < 32 || len(tok) > 256 {
		return fmt.Errorf("token must be 32-256 characters (got %d)", len(tok))
	}
	for _, c := range tok {
		if c < 0x21 || c > 0x7e {
			return errors.New("token must be printable ASCII without spaces")
		}
	}
	return nil
}

// Authorized checks the bearer token in r in constant time.
func Authorized(r *http.Request, token string) bool {
	h := r.Header.Get("Authorization")
	const prefix = "bearer "
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return false
	}
	got := sha256.Sum256([]byte(strings.TrimSpace(h[len(prefix):])))
	want := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(got[:], want[:]) == 1
}

// RequireAuth wraps next so that every request except unauthenticated
// GET /health needs a valid bearer token. /health handlers can call
// Authorized themselves to decide how much to reveal.
func RequireAuth(token string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" || Authorized(r, token) {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Set("WWW-Authenticate", `Bearer realm="boxd"`)
		WriteError(w, Errorf(http.StatusUnauthorized, CodeUnauthorized, "missing or invalid bearer token"))
	})
}
