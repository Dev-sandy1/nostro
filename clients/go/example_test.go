package nostro_test

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	nostro "github.com/nostro-labs/nostro/clients/go"
)

func Example_verifyWebhookHandler() {
	secret := os.Getenv("NOSTRO_WEBHOOK_SECRET")

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
		w.WriteHeader(http.StatusNoContent)
	})

	_ = http.ListenAndServe
	_ = handler
}

func ExampleClient_ListExceptions() {
	c := nostro.NewClient(os.Getenv("NOSTRO_URL"), os.Getenv("NOSTRO_API_KEY"))
	ctx := context.Background()

	for ex, err := range c.ListExceptions(ctx, &nostro.ListOptions{
		Query: map[string]string{"status": "open"},
	}) {
		if err != nil {
			fmt.Println("error:", err)
			return
		}
		amount := ""
		if ex.Amount != nil {
			amount = ex.Amount.String()
		}
		fmt.Println(ex.ID, ex.Code, amount)
	}
}
