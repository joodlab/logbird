package main

import (
	"context"
	"net/http"
	"strings"

	logbird "github.com/joodlab/logbird/sdks/go"
)

// session is who sent a request, as the server verified it.
type session struct {
	User   logbird.Actor
	Tenant logbird.Tenant
}

// sessions is a fictional sign-in. Replace it with your own lookup, which must check the token on the server.
var sessions = map[string]session{
	"demo-lina": {logbird.Actor{Type: "user", ID: "usr_lina", Name: "Lina Haddad"}, logbird.Tenant{ID: "azure-hotels", Name: "Azure Hotels"}},
	"demo-omar": {logbird.Actor{Type: "user", ID: "usr_omar", Name: "Omar Nasser"}, logbird.Tenant{ID: "cedar-inn", Name: "Cedar Inn"}},
}

type sessionKey struct{}

// authenticate refuses a request without a valid session and puts the session in the context of the others.
func authenticate(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token, _ := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		current, ok := sessions[token]
		if !ok {
			writeError(w, http.StatusUnauthorized, "sign_in_required")
			return
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), sessionKey{}, current)))
	})
}

func currentSession(ctx context.Context) session {
	return ctx.Value(sessionKey{}).(session) // Every route is behind authenticate.
}

// identify tells Logbird who acts. It reads the verified session and nothing the caller sent.
func identify(r *http.Request) logbird.Scope {
	current := currentSession(r.Context())
	return logbird.Scope{Actor: &current.User, Tenant: &current.Tenant}
}
