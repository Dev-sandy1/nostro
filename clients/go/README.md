# Nostro Go Client

Minimal stdlib-only Go client for the Nostro API.

> Status: this module is not published/tagged yet. The API is being stabilized and may change (including the money field types introduced for this issue).

## Install

```bash
go get github.com/nostro-labs/nostro/clients/go
```

## Client

```go
c := nostro.NewClient(os.Getenv("NOSTRO_URL"), os.Getenv("NOSTRO_API_KEY"))
ctx := context.Background()

health, err := c.Health(ctx)
if err != nil { /* handle */ }
fmt.Println(health.OK)
```

The client uses `context.Context`, Bearer API key auth, JSON decoding, and returns typed `*nostro.Problem` errors for RFC 9457 problem responses. `Problem` includes `Status` and `Code`.

The default HTTP client has a 30 second timeout. Override `c.HTTPClient` if you need different transport behavior.

## Paging

List endpoints expose both page methods and `iter.Seq2` iterators (Go 1.23+). The iterator fetches pages as needed:

```go
for ex, err := range c.ListExceptions(ctx, &nostro.ListOptions{
	Query: map[string]string{"status": "open"},
}) {
	if err != nil { return err }
	fmt.Println(ex.ID, ex.Code)
}
```

If you keep your own cursor/position, use the page form:

```go
page, err := c.ListEventsPage(ctx, nil)
for {
	// ...
	if !page.HasNext() { break }
	after := *page.Next
	page, err = c.ListEventsPage(ctx, &nostro.ListOptions{After: &after})
}
```

## Exact Amounts

Money is represented as exact decimal strings (`Quantity`) and never as `float64`.
API amount fields decode into `Quantity` (a string type), so values larger than `2^64` and decimal values round-trip exactly.

```go
q, err := nostro.ParseQuantity("18446744073709551616.0000001")
if err != nil { return err }
fmt.Println(q.String()) // 18446744073709551616.0000001

m, err := nostro.ParseMoney("25.0000000", "USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN")
if err != nil { return err }
sum, err := m.Add(m) // error if assets differ (issuer included)
```

Assets are full canonical strings: `native` or `CODE:ISSUER`.

## Webhook Verification

Webhooks use `nostro-signature: t=<unix>,v1=<hex>` where `v1` is HMAC-SHA256 of
`<t>.<raw-body>` using the shared secret. Verify the raw body before parsing JSON.
Verification is constant-time and rejects malformed/stale/tampered signatures
(default tolerance 300s, matching core).

```go
func webhookHandler(secret string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		header := r.Header.Get(nostro.SignatureHeader)
		if !nostro.VerifyWebhook(secret, header, body, nostro.DefaultWebhookTolerance, time.Now()) {
			http.Error(w, "invalid signature", http.StatusUnauthorized)
			return
		}
		// parse JSON after verification; dedupe by event ID (delivery is at-least-once)
		w.WriteHeader(http.StatusNoContent)
	}
}
```

`SignWebhook` is provided for tests/tools; it does not handle secret storage.

## Scope

This module is hand-written, stdlib-only, and exposes one method per OpenAPI `operationId`.
It does not perform transaction signing.
