package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	enteCloudAPI    = "https://api.ente.com"
	defaultEndpoint = enteCloudAPI
	thumbProxy      = "https://thumbnails.ente.com/?fileID="
	fileProxy       = "https://files.ente.com/?fileID="
	clientPackage   = "io.ente.photos"
)

type apiError struct {
	Status int
	Body   string
}

// details returns the error code and message Ente sends as JSON, if any.
func (e *apiError) details() (code, message string) {
	var d struct{ Code, Message string }
	_ = json.Unmarshal([]byte(e.Body), &d)
	return d.Code, d.Message
}

func (e *apiError) Error() string {
	_, msg := e.details()
	if msg == "" {
		msg = http.StatusText(e.Status)
	}
	return fmt.Sprintf("Ente answered: %s (%d)", msg, e.Status)
}

type apiClient struct {
	http     *http.Client
	endpoint string
	token    string
}

// normalizeEndpoint accepts e.g. "ente.example.com/api" and returns "https://ente.example.com/api".
func normalizeEndpoint(e string) string {
	e = strings.TrimRight(strings.TrimSpace(e), "/")
	if !strings.HasPrefix(e, "http://") && !strings.HasPrefix(e, "https://") {
		e = "https://" + e
	}
	return e
}

func newAPIClient(endpoint string) *apiClient {
	return &apiClient{http: &http.Client{Timeout: 2 * time.Minute}, endpoint: normalizeEndpoint(endpoint)}
}

func (c *apiClient) do(ctx context.Context, method, rawURL string, body, out any) error {
	var payload []byte
	if body != nil {
		var err error
		if payload, err = json.Marshal(body); err != nil {
			return err
		}
	}
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt*attempt) * time.Second)
		}
		var rd io.Reader
		if payload != nil {
			rd = bytes.NewReader(payload)
		}
		req, err := http.NewRequestWithContext(ctx, method, rawURL, rd)
		if err != nil {
			return err
		}
		req.Header.Set("X-Client-Package", clientPackage)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if c.token != "" {
			req.Header.Set("X-Auth-Token", c.token)
		}
		res, err := c.http.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		data, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			lastErr = err
			continue
		}
		if res.StatusCode == 429 || res.StatusCode >= 500 {
			lastErr = &apiError{res.StatusCode, string(data)}
			continue
		}
		if res.StatusCode >= 300 {
			return &apiError{res.StatusCode, string(data)}
		}
		if out == nil {
			return nil
		}
		if b, ok := out.(*[]byte); ok {
			*b = data
			return nil
		}
		return json.Unmarshal(data, out)
	}
	return lastErr
}

func (c *apiClient) get(ctx context.Context, path string, q url.Values, out any) error {
	u := c.endpoint + path
	if len(q) > 0 {
		u += "?" + q.Encode()
	}
	return c.do(ctx, http.MethodGet, u, nil, out)
}

func (c *apiClient) post(ctx context.Context, path string, body, out any) error {
	return c.do(ctx, http.MethodPost, c.endpoint+path, body, out)
}

// --- Auth types ---

type srpAttributes struct {
	SRPUserID         string `json:"srpUserID"`
	SRPSalt           string `json:"srpSalt"`
	MemLimit          int    `json:"memLimit"`
	OpsLimit          int    `json:"opsLimit"`
	KekSalt           string `json:"kekSalt"`
	IsEmailMFAEnabled bool   `json:"isEmailMFAEnabled"`
}

type keyAttributes struct {
	KEKSalt                  string `json:"kekSalt"`
	EncryptedKey             string `json:"encryptedKey"`
	KeyDecryptionNonce       string `json:"keyDecryptionNonce"`
	PublicKey                string `json:"publicKey"`
	EncryptedSecretKey       string `json:"encryptedSecretKey"`
	SecretKeyDecryptionNonce string `json:"secretKeyDecryptionNonce"`
	MemLimit                 int    `json:"memLimit"`
	OpsLimit                 int    `json:"opsLimit"`
}

type authResponse struct {
	ID                 int64          `json:"id"`
	KeyAttributes      *keyAttributes `json:"keyAttributes,omitempty"`
	EncryptedToken     string         `json:"encryptedToken,omitempty"`
	AccountsURL        string         `json:"accountsUrl"`
	TwoFactorSessionID string         `json:"twoFactorSessionID"`
	PasskeySessionID   string         `json:"passkeySessionID"`
}

// --- Photos types ---

type magicMetadata struct {
	Version int    `json:"version"`
	Count   int    `json:"count"`
	Data    string `json:"data"`
	Header  string `json:"header"`
}

type collection struct {
	ID    int64 `json:"id"`
	Owner struct {
		ID int64 `json:"id"`
	} `json:"owner"`
	EncryptedKey        string         `json:"encryptedKey"`
	KeyDecryptionNonce  string         `json:"keyDecryptionNonce"`
	Name                string         `json:"name"`
	EncryptedName       string         `json:"encryptedName"`
	NameDecryptionNonce string         `json:"nameDecryptionNonce"`
	Type                string         `json:"type"`
	UpdationTime        int64          `json:"updationTime"`
	IsDeleted           bool           `json:"isDeleted"`
	MagicMetadata       *magicMetadata `json:"magicMetadata,omitempty"`
}

type fileAttributes struct {
	EncryptedData    string `json:"encryptedData,omitempty"`
	DecryptionHeader string `json:"decryptionHeader"`
}

type remoteFile struct {
	ID                 int64          `json:"id"`
	OwnerID            int64          `json:"ownerID"`
	CollectionID       int64          `json:"collectionID"`
	EncryptedKey       string         `json:"encryptedKey"`
	KeyDecryptionNonce string         `json:"keyDecryptionNonce"`
	File               fileAttributes `json:"file"`
	Thumbnail          fileAttributes `json:"thumbnail"`
	Metadata           fileAttributes `json:"metadata"`
	IsDeleted          bool           `json:"isDeleted"`
	UpdationTime       int64          `json:"updationTime"`
	MagicMetadata      *magicMetadata `json:"magicMetadata,omitempty"`
	PubMagicMetadata   *magicMetadata `json:"pubMagicMetadata,omitempty"`
	Info               *struct {
		FileSize      int64 `json:"fileSize"`
		ThumbnailSize int64 `json:"thumbSize"`
	} `json:"info,omitempty"`
}

type remoteFileData struct {
	FileID           int64  `json:"fileID"`
	EncryptedData    string `json:"encryptedData"`
	DecryptionHeader string `json:"decryptionHeader"`
}

// fetchObject returns the encrypted thumbnail or file, following
// web/packages/base/file-download.ts: the cloud uses its proxies; self-hosted
// museums get /files/{thumbnail,download}/v3 (pre-signed URL) or, on older
// versions, the legacy redirect endpoint with the token as query parameter.
func (c *apiClient) fetchObject(ctx context.Context, fileID int64, kind string) ([]byte, error) {
	if c.endpoint == enteCloudAPI {
		proxy := thumbProxy
		if kind == "file" {
			proxy = fileProxy
		}
		var data []byte
		err := c.do(ctx, http.MethodGet, fmt.Sprintf("%s%d", proxy, fileID), nil, &data)
		return data, err
	}
	v3, legacy := "thumbnail", "preview"
	if kind == "file" {
		v3, legacy = "download", "download"
	}
	var res struct {
		URL string `json:"url"`
	}
	target := ""
	err := c.get(ctx, fmt.Sprintf("/files/%s/v3/%d", v3, fileID), nil, &res)
	var ae *apiError
	switch {
	case err == nil:
		target = res.URL
	case errors.As(err, &ae) && ae.Status == http.StatusNotFound:
		target = fmt.Sprintf("%s/files/%s/%d?token=%s", c.endpoint, legacy, fileID, url.QueryEscape(c.token))
	default:
		return nil, fmt.Errorf("getting %s URL: %w", kind, err)
	}
	// Plain request: no auth header towards the storage bucket.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-Client-Package", clientPackage)
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("downloading %s: %w", kind, redactToken(err, c.token))
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return nil, fmt.Errorf("downloading %s from %s: %w", kind, resp.Request.URL.Host, &apiError{resp.StatusCode, string(b)})
	}
	return io.ReadAll(resp.Body)
}

func redactToken(err error, token string) error {
	if token == "" {
		return err
	}
	return errors.New(strings.ReplaceAll(err.Error(), url.QueryEscape(token), "<token>"))
}
