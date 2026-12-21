package nostro

import (
	"strings"
	"context"
	"os"
	"testing"
	"time"
)

func liveClient(t *testing.T) *Client {
	t.Helper()
	url := os.Getenv("NOSTRO_TEST_API_URL")
	key := os.Getenv("NOSTRO_TEST_API_KEY")
	if url == "" || key == "" {
		t.Skip("set NOSTRO_TEST_API_URL and NOSTRO_TEST_API_KEY to run live tests")
	}
	return NewClient(url, key)
}

func TestLive_ExpectationLifecycleAnd409(t *testing.T) {
	c := liveClient(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	account := "G" + strings.Repeat("A", 55)
	_, _ = c.WatchAccount(ctx, AccountBody{Account: account})

	ref := "go-live-" + time.Now().UTC().Format("20060102150405.000000000")
	created, err := c.CreateExpectation(ctx, CreateExpectationRequest{
		Reference: ref,
		Account:   account,
		Amount:    Quantity("18446744073709551616.0000001"), // > 2^64
		Asset:     ptr(Asset("native")),
	})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if created.Amount != Quantity("18446744073709551616.0000001") {
		t.Fatalf("amount round trip on create: %s", created.Amount)
	}

	got, err := c.GetExpectation(ctx, created.ID)
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Expectation.Amount != Quantity("18446744073709551616.0000001") {
		t.Fatalf("amount round trip on get: %s", got.Expectation.Amount)
	}

	// list and find it
	found := false
	for e, err := range c.ListExpectations(ctx, &ListOptions{Query: map[string]string{"referencePrefix": "go-live-"}}) {
		if err != nil {
			t.Fatalf("list: %v", err)
		}
		if e.ID == created.ID {
			found = true
			if e.Amount != Quantity("18446744073709551616.0000001") {
				t.Fatalf("amount round trip on list: %s", e.Amount)
			}
		}
	}
	if !found {
		t.Fatalf("created expectation not found in list")
	}

	amended, err := c.AmendExpectation(ctx, created.ID, map[string]any{
		"reason": "fix amount",
		"amount": "18446744073709551616.0000002",
	})
	if err != nil {
		t.Fatalf("amend: %v", err)
	}
	if amended.Amount != Quantity("18446744073709551616.0000002") {
		t.Fatalf("amended amount: %s", amended.Amount)
	}

	_, err = c.CancelExpectation(ctx, created.ID, CancelExpectationRequest{Reason: "done"})
	if err != nil {
		t.Fatalf("cancel: %v", err)
	}

	// cancelling again should produce a 409 with a stable code
	_, err = c.CancelExpectation(ctx, created.ID, CancelExpectationRequest{Reason: "again"})
	if err == nil {
		t.Fatal("expected 409")
	}
	p, ok := err.(*Problem)
	if !ok {
		t.Fatalf("expected *Problem, got %T: %v", err, err)
	}
	if p.Status != 409 || p.Code == "" {
		t.Fatalf("expected 409 with code, got status=%d code=%q detail=%q", p.Status, p.Code, p.Detail)
	}
}
