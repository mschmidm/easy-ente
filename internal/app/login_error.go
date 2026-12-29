package app

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// serverName is the endpoint as people know it: "ente.example.com" for "https://ente.example.com/api".
func serverName(endpoint string) string {
	if endpoint == enteCloudAPI {
		return "ente.com"
	}
	_, name, _ := strings.Cut(endpoint, "://")
	return strings.TrimSuffix(name, "/api")
}

// loginError turns a failed login step into something the person at the login form can act on.
// step is the one that failed: "" for email and password, or stepTOTP, stepEmailOTP, stepPasskey.
func loginError(err error, step, endpoint string) error {
	server := serverName(endpoint)
	notEnte := errors.New(server + " doesn't answer like an Ente server. Check the server address.")
	var syntax *json.SyntaxError
	if errors.As(err, &syntax) {
		return notEnte
	}
	var ae *apiError
	if !errors.As(err, &ae) {
		var ue *url.Error
		if errors.As(err, &ue) {
			return errors.New("Couldn't reach " + server + ". Check your internet connection and try again.")
		}
		return err
	}
	code, _ := ae.details()
	switch {
	case ae.Status == http.StatusTooManyRequests:
		return errors.New("Too many attempts. Wait a few minutes, then try again.")
	case ae.Status >= 500:
		return errors.New(server + " has a problem right now. Try again in a few minutes.")
	case code == "USER_NOT_REGISTERED":
		msg := "There is no account with this email on " + server + "."
		if endpoint == enteCloudAPI {
			return errors.New(msg + " Check the spelling. If you run your own Ente server, type its address in the Server field.")
		}
		return errors.New(msg + " Check the spelling, and that this is the right server.")
	case step == "" && ae.Status == http.StatusNotFound:
		return notEnte
	case step == stepPasskey && ae.Status != http.StatusGone:
		return errors.New("Your passkey isn't confirmed yet. Finish on the passkey page, then try again.")
	case ae.Status == http.StatusGone:
		return errors.New("This took too long and has expired. Start the login again.")
	case step == stepTOTP || step == stepEmailOTP:
		return errors.New("That code isn't right. Check it, or use the newest one.")
	}
	return err
}
