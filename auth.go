package main

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"sync"

	"github.com/kong/go-srp"
)

// Login steps reported to the UI.
const (
	stepDone     = "done"
	stepTOTP     = "totp"
	stepEmailOTP = "email_otp"
	stepPasskey  = "passkey"
)

type account struct {
	UserID    int64
	Email     string
	MasterKey []byte
	SecretKey []byte
	PublicKey []byte
}

// session holds the in-progress login and, once finished, the decrypted keys.
// Nothing is written to disk; restarting the app requires logging in again.
type session struct {
	mu       sync.Mutex
	api      *apiClient
	email    string
	password string
	kek      []byte
	auth     *authResponse
	acc      *account
}

type loginResult struct {
	Step       string `json:"step"`
	PasskeyURL string `json:"passkeyURL,omitempty"`
}

func (s *session) loggedIn() *account {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.acc
}

// restore resumes a session saved in the Keychain.
func (s *session) restore(acc *account, token string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.acc = acc
	s.api.token = token
}

func (s *session) logout() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.acc, s.auth, s.password, s.kek = nil, nil, "", nil
	s.api.token = ""
}

func (s *session) start(ctx context.Context, email, password string) (*loginResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.email, s.password, s.kek, s.auth, s.acc = email, password, nil, nil, nil
	s.api.token = ""

	var res struct {
		Attributes *srpAttributes `json:"attributes"`
	}
	err := s.api.get(ctx, "/users/srp/attributes", url.Values{"email": {email}}, &res)
	var ae *apiError
	noSRP := errors.As(err, &ae) && ae.Status == 404
	if err != nil && !noSRP {
		return nil, err
	}
	if noSRP || res.Attributes.IsEmailMFAEnabled {
		if err := s.api.post(ctx, "/users/ott", map[string]string{"email": email, "purpose": "login"}, nil); err != nil {
			return nil, err
		}
		return &loginResult{Step: stepEmailOTP}, nil
	}

	attr := res.Attributes
	kek, err := deriveArgonKey(password, attr.KekSalt, attr.MemLimit, attr.OpsLimit)
	if err != nil {
		return nil, err
	}
	params := srp.GetParams(4096)
	client := srp.NewClient(params, b64(attr.SRPSalt), []byte(attr.SRPUserID), deriveLoginKey(kek), srp.GenKey())
	var sess struct {
		SessionID string `json:"sessionID"`
		SRPB      string `json:"srpB"`
	}
	if err := s.api.post(ctx, "/users/srp/create-session",
		map[string]string{"srpUserID": attr.SRPUserID, "srpA": b64enc(client.ComputeA())}, &sess); err != nil {
		return nil, err
	}
	client.SetB(b64(sess.SRPB))
	var verified struct {
		authResponse
		SrpM2 string `json:"srpM2"`
	}
	err = s.api.post(ctx, "/users/srp/verify-session", map[string]string{
		"srpUserID": attr.SRPUserID,
		"sessionID": sess.SessionID,
		"srpM1":     b64enc(client.ComputeM1()),
	}, &verified)
	if errors.As(err, &ae) && ae.Status == 401 {
		return nil, errors.New("wrong email or password")
	}
	if err != nil {
		return nil, err
	}
	if verified.SrpM2 != "" && client.CheckM2(b64(verified.SrpM2)) != nil {
		return nil, errors.New("server failed SRP verification")
	}
	s.kek = kek
	auth := verified.authResponse
	return s.advance(ctx, &auth)
}

func (s *session) emailOTP(ctx context.Context, code string) (*loginResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var auth authResponse
	if err := s.api.post(ctx, "/users/verify-email", map[string]string{"email": s.email, "ott": code}, &auth); err != nil {
		return nil, err
	}
	return s.advance(ctx, &auth)
}

func (s *session) totp(ctx context.Context, code string) (*loginResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.auth == nil {
		return nil, errors.New("no login in progress")
	}
	var auth authResponse
	if err := s.api.post(ctx, "/users/two-factor/verify",
		map[string]string{"sessionID": s.auth.TwoFactorSessionID, "code": code}, &auth); err != nil {
		return nil, err
	}
	return s.advance(ctx, &auth)
}

func (s *session) passkeyCheck(ctx context.Context) (*loginResult, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.auth == nil {
		return nil, errors.New("no login in progress")
	}
	var auth authResponse
	if err := s.api.get(ctx, "/users/two-factor/passkeys/get-token",
		url.Values{"sessionID": {s.auth.PasskeySessionID}}, &auth); err != nil {
		return nil, err
	}
	return s.advance(ctx, &auth)
}

// advance decides the next step for an auth response; caller holds s.mu.
func (s *session) advance(_ context.Context, auth *authResponse) (*loginResult, error) {
	s.auth = auth
	if auth.PasskeySessionID != "" {
		u := fmt.Sprintf("%s/passkeys/verify?passkeySessionID=%s&redirect=%s&clientPackage=%s",
			auth.AccountsURL, url.QueryEscape(auth.PasskeySessionID),
			url.QueryEscape("ente-cli://passkey"), clientPackage)
		return &loginResult{Step: stepPasskey, PasskeyURL: u}, nil
	}
	if auth.TwoFactorSessionID != "" {
		return &loginResult{Step: stepTOTP}, nil
	}
	if auth.KeyAttributes == nil || auth.EncryptedToken == "" {
		return nil, errors.New("server response is missing key attributes")
	}
	ka := auth.KeyAttributes
	kek := s.kek
	if kek == nil {
		var err error
		if kek, err = deriveArgonKey(s.password, ka.KEKSalt, ka.MemLimit, ka.OpsLimit); err != nil {
			return nil, err
		}
	}
	masterKey, err := secretBoxOpen(b64(ka.EncryptedKey), b64(ka.KeyDecryptionNonce), kek)
	if err != nil {
		return nil, errors.New("wrong password (could not decrypt master key)")
	}
	secretKey, err := secretBoxOpen(b64(ka.EncryptedSecretKey), b64(ka.SecretKeyDecryptionNonce), masterKey)
	if err != nil {
		return nil, fmt.Errorf("decrypting secret key: %w", err)
	}
	publicKey := b64(ka.PublicKey)
	token, err := sealedBoxOpen(b64(auth.EncryptedToken), publicKey, secretKey)
	if err != nil {
		return nil, fmt.Errorf("decrypting token: %w", err)
	}
	// The token is sent as URL-safe base64.
	s.api.token = base64URL(token)
	s.acc = &account{UserID: auth.ID, Email: s.email, MasterKey: masterKey, SecretKey: secretKey, PublicKey: publicKey}
	s.password, s.kek = "", nil
	return &loginResult{Step: stepDone}, nil
}
