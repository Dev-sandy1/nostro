package nostro

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestVerifyWebhookValid(t *testing.T) {
	secret := "test-secret"
	body := []byte(`{"id":"evt_1","type":"movement.recorded"}`)
	now := time.Unix(1710000000, 0)
	header := SignWebhook(secret, body, now)
	if !VerifyWebhook(secret, header, body, 5*time.Minute, now.Add(10*time.Second)) {
		t.Fatal("expected valid signature")
	}
}

func TestVerifyWebhookExpired(t *testing.T) {
	secret := "test-secret"
	body := []byte(`{"id":"evt_1"}`)
	now := time.Unix(1710000000, 0)
	header := SignWebhook(secret, body, now)
	if VerifyWebhook(secret, header, body, 5*time.Minute, now.Add(6*time.Minute)) {
		t.Fatal("expected expired signature to be rejected")
	}
}

func TestVerifyWebhookTampered(t *testing.T) {
	secret := "test-secret"
	body := []byte(`{"id":"evt_1"}`)
	now := time.Unix(1710000000, 0)
	header := SignWebhook(secret, body, now)
	tampered := []byte(`{"id":"evt_2"}`)
	if VerifyWebhook(secret, header, tampered, 5*time.Minute, now) {
		t.Fatal("expected tampered body to be rejected")
	}
}

func TestVerifyWebhookMalformed(t *testing.T) {
	secret := "test-secret"
	body := []byte(`{"id":"evt_1"}`)
	now := time.Unix(1710000000, 0)
	for _, header := range []string{
		"",
		"t=abc,v1=def",
		"t=1710000000",
		"v1=deadbeef",
		"t=1710000000,v1=zz",
		"t=1710000000,v1=" + strings.Repeat("a", 63),
	} {
		if VerifyWebhook(secret, header, body, 5*time.Minute, now) {
			t.Fatalf("expected malformed header to be rejected: %q", header)
		}
	}
}

func TestAmountRoundTripLargeExact(t *testing.T) {
	const huge = "100000000000000000000000.0000001" // > 2^64 with fraction
	q, err := ParseQuantity(huge)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if q.String() != huge {
		t.Fatalf("string: got %s want %s", q.String(), huge)
	}
	b, err := json.Marshal(q)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if string(b) != `"`+huge+`"` {
		t.Fatalf("json: got %s", string(b))
	}
	var back Quantity
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if back != q {
		t.Fatalf("round trip mismatch: got %s want %s", back, q)
	}
}

func TestClientPaging(t *testing.T) {
	var calls []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls = append(calls, r.URL.String())
		if got := r.Header.Get("Authorization"); got != "Bearer key" {
			t.Fatalf("auth header: %q", got)
		}
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("after") == "" {
			_, _ = w.Write([]byte(`{"data":[{"id":"e1","seq":1,"type":"movement.recorded","subjectId":"m1","createdAt":"2026-01-01T00:00:00Z","data":{}}],"next":1}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"e2","seq":2,"type":"movement.recorded","subjectId":"m2","createdAt":"2026-01-01T00:00:01Z","data":{}}],"next":null}`))
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "key")
	first, err := c.ListEventsPage(context.Background(), nil)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	items, err := CollectPages(context.Background(), first, func(ctx context.Context, after *int64) (Page[Event], error) {
		return c.ListEventsPage(ctx, &ListOptions{After: after})
	})
	if err != nil {
		t.Fatalf("collect: %v", err)
	}
	if len(items) != 2 || items[0].ID != "e1" || items[1].ID != "e2" {
		t.Fatalf("unexpected items: %+v", items)
	}
	if len(calls) != 2 || calls[1] != "/v1/events?after=1" {
		t.Fatalf("unexpected calls: %#v", calls)
	}
}


func TestListEventsIterator(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("after") == "" {
			_, _ = w.Write([]byte(`{"data":[{"id":"e1","seq":1,"type":"movement.recorded","subjectId":"m1","createdAt":"2026-01-01T00:00:00Z","data":{}}],"next":1}`))
			return
		}
		_, _ = w.Write([]byte(`{"data":[{"id":"e2","seq":2,"type":"movement.recorded","subjectId":"m2","createdAt":"2026-01-01T00:00:01Z","data":{}}],"next":null}`))
	}))
	defer srv.Close()
	c := NewClient(srv.URL, "key")
	var ids []string
	for ev, err := range c.ListEvents(context.Background(), nil) {
		if err != nil { t.Fatalf("iter: %v", err) }
		ids = append(ids, ev.ID)
	}
	if len(ids) != 2 || ids[0] != "e1" || ids[1] != "e2" {
		t.Fatalf("unexpected ids: %#v", ids)
	}
}

func TestClientProblemCode(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/problem+json")
		w.WriteHeader(404)
		_, _ = w.Write([]byte(`{"type":"about:blank","title":"Not Found","status":404,"code":"not_found","detail":"No movement m1."}`))
	}))
	defer srv.Close()

	c := NewClient(srv.URL, "key")
	_, err := c.GetMovement(context.Background(), "m1")
	if err == nil {
		t.Fatal("expected error")
	}
	var p *Problem
	if !errors.As(err, &p) {
		t.Fatalf("expected Problem, got %T: %v", err, err)
	}
	if p.Code != "not_found" || p.Status != 404 {
		t.Fatalf("unexpected problem: %+v", p)
	}
}


func TestMoneyAddAndCmpAssetMismatch(t *testing.T) {
	a, err := ParseMoney("1.00", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")
	if err != nil { t.Fatal(err) }
	b, err := ParseMoney("2.00", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")
	if err != nil { t.Fatal(err) }
	sum, err := a.Add(b)
	if err != nil { t.Fatal(err) }
	if sum.Amount != Quantity("3.00") { t.Fatalf("sum=%s", sum.Amount) }
	other, err := ParseMoney("1.00", "USDC:GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")
	if err != nil { t.Fatal(err) }
	if _, err := a.Add(other); err == nil { t.Fatal("expected asset mismatch") }
	if _, err := a.Cmp(other); err == nil { t.Fatal("expected asset mismatch") }
}

func TestSignatureVectors(t *testing.T) {
	b, err := os.ReadFile("../../fixtures/webhooks/signatures.json")
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var fx struct {
		Secret    string `json:"secret"`
		Tolerance int    `json:"tolerance"`
		Vectors   []struct {
			Name   string `json:"name"`
			Body   string `json:"body"`
			Header any    `json:"header"`
			Now    int64  `json:"now"`
			Valid  bool   `json:"valid"`
		} `json:"vectors"`
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatalf("unmarshal vectors: %v", err)
	}
	for _, v := range fx.Vectors {
		header, _ := v.Header.(string)
		got := VerifyWebhook(fx.Secret, header, []byte(v.Body), time.Duration(fx.Tolerance)*time.Second, time.Unix(v.Now, 0))
		if got != v.Valid {
			t.Fatalf("vector %s: got %v want %v", v.Name, got, v.Valid)
		}
	}
}
