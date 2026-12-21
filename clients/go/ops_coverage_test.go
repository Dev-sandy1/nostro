package nostro

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestCoversAllOpenAPIOperationIDs(t *testing.T) {
	b, err := os.ReadFile("../../contracts/openapi.json")
	if err != nil {
		t.Fatalf("read openapi: %v", err)
	}
	var doc struct {
		OpenAPI struct {
			Paths map[string]map[string]struct {
				OperationID string `json:"operationId"`
			} `json:"paths"`
		} `json:"openapi"`
	}
	if err := json.Unmarshal(b, &doc); err != nil {
		t.Fatalf("unmarshal openapi: %v", err)
	}
	rt := reflect.TypeOf(&Client{})
	missing := []string{}
	for _, methods := range doc.OpenAPI.Paths {
		for _, op := range methods {
			if op.OperationID == "" {
				continue
			}
			name := exportName(op.OperationID)
			if _, ok := rt.MethodByName(name); !ok {
				// allow alternate common Go name (ListXxxPage/iterator split) by checking base
				missing = append(missing, op.OperationID+" (want method "+name+")")
			}
		}
	}
	if len(missing) > 0 {
		t.Fatalf("missing client methods for operationIds: %s", strings.Join(missing, ", "))
	}
}

func exportName(id string) string {
	if id == "" { return "" }
	r := []rune(id)
	r[0] = []rune(strings.ToUpper(string(r[0])))[0]
	return string(r)
}
