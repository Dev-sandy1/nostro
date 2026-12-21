package nostro

import (
	"encoding/json"
	"fmt"
	"math/big"
	"strings"
)

// Quantity is an exact decimal amount. It is encoded as a JSON string and
// never uses float64.
type Quantity string

// ParseQuantity validates and normalizes a decimal string.
func ParseQuantity(value string) (Quantity, error) {
	s := strings.TrimSpace(value)
	if s == "" {
		return "", fmt.Errorf("invalid amount %q", value)
	}
	sign := ""
	body := s
	if strings.HasPrefix(body, "+") {
		body = body[1:]
	} else if strings.HasPrefix(body, "-") {
		sign = "-"
		body = body[1:]
	}
	if body == "" {
		return "", fmt.Errorf("invalid amount %q", value)
	}
	parts := strings.Split(body, ".")
	if len(parts) > 2 {
		return "", fmt.Errorf("invalid amount %q", value)
	}
	whole := parts[0]
	frac := ""
	if len(parts) == 2 {
		frac = parts[1]
		if frac == "" {
			return "", fmt.Errorf("invalid amount %q", value)
		}
	}
	if whole == "" {
		whole = "0"
	}
	if !isDigits(whole) || !isDigits(frac) {
		return "", fmt.Errorf("invalid amount %q", value)
	}
	// Ensure it is a valid integer magnitude.
	mag := whole + frac
	if _, ok := new(big.Int).SetString(mag, 10); !ok {
		return "", fmt.Errorf("invalid amount %q", value)
	}
	_ = sign
	return Quantity(s), nil
}

func isDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func (q Quantity) String() string { return string(q) }

func (q Quantity) rat() (*big.Rat, error) {
	r, ok := new(big.Rat).SetString(strings.TrimSpace(string(q)))
	if !ok {
		return nil, fmt.Errorf("invalid amount %q", q)
	}
	return r, nil
}

// IsZero reports whether the quantity is zero.
func (q Quantity) IsZero() bool {
	r, err := q.rat()
	if err != nil {
		return false
	}
	return r.Sign() == 0
}

// Cmp compares quantities exactly.
func (q Quantity) Cmp(other Quantity) (int, error) {
	a, err := q.rat()
	if err != nil {
		return 0, err
	}
	b, err := other.rat()
	if err != nil {
		return 0, err
	}
	return a.Cmp(b), nil
}

func scaleOfDecimal(s string) int {
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "+")
	s = strings.TrimPrefix(s, "-")
	i := strings.IndexByte(s, '.')
	if i < 0 {
		return 0
	}
	return len(s) - i - 1
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

func formatRatDecimal(r *big.Rat, scale int) string {
	if scale < 0 {
		scale = 0
	}
	sign := ""
	if r.Sign() < 0 {
		sign = "-"
		r = new(big.Rat).Abs(r)
	}
	pow := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(scale)), nil)
	scaled := new(big.Rat).Mul(r, new(big.Rat).SetInt(pow))
	if !scaled.IsInt() {
		// Decimal inputs should never produce this; keep exact rational as fallback.
		return sign + r.RatString()
	}
	n := scaled.Num().String()
	if scale == 0 {
		return sign + n
	}
	if len(n) <= scale {
		n = strings.Repeat("0", scale-len(n)+1) + n
	}
	split := len(n) - scale
	return sign + n[:split] + "." + n[split:]
}

// Add adds two quantities exactly. The result scale is the widest input scale.
func (q Quantity) Add(other Quantity) (Quantity, error) {
	a, err := q.rat()
	if err != nil {
		return "", err
	}
	b, err := other.rat()
	if err != nil {
		return "", err
	}
	sum := new(big.Rat).Add(a, b)
	scale := maxInt(scaleOfDecimal(string(q)), scaleOfDecimal(string(other)))
	return Quantity(formatRatDecimal(sum, scale)), nil
}

// MarshalJSON encodes the quantity as a JSON string.
func (q Quantity) MarshalJSON() ([]byte, error) {
	if _, err := ParseQuantity(string(q)); err != nil {
		return nil, err
	}
	return json.Marshal(string(q))
}

// UnmarshalJSON decodes a JSON string quantity.
func (q *Quantity) UnmarshalJSON(b []byte) error {
	var s string
	if err := json.Unmarshal(b, &s); err != nil {
		return fmt.Errorf("amount must be a JSON string: %w", err)
	}
	qq, err := ParseQuantity(s)
	if err != nil {
		return err
	}
	*q = qq
	return nil
}

// Money is an exact amount and its full asset id.
// Asset is "native" or the full CODE:ISSUER string. Issuer is part of identity.
type Money struct {
	Amount Quantity `json:"amount"`
	Asset  Asset    `json:"asset"`
}

// ParseMoney validates amount and asset.
func ParseMoney(amount string, asset Asset) (Money, error) {
	q, err := ParseQuantity(amount)
	if err != nil {
		return Money{}, err
	}
	if strings.TrimSpace(string(asset)) == "" {
		return Money{}, fmt.Errorf("asset is required")
	}
	return Money{Amount: q, Asset: asset}, nil
}

// Add adds two monies. Assets must match exactly, including issuer.
func (m Money) Add(other Money) (Money, error) {
	if m.Asset != other.Asset {
		return Money{}, fmt.Errorf("asset mismatch: %s != %s", m.Asset, other.Asset)
	}
	sum, err := m.Amount.Add(other.Amount)
	if err != nil {
		return Money{}, err
	}
	return Money{Amount: sum, Asset: m.Asset}, nil
}

// Cmp compares two monies. Assets must match exactly, including issuer.
func (m Money) Cmp(other Money) (int, error) {
	if m.Asset != other.Asset {
		return 0, fmt.Errorf("asset mismatch: %s != %s", m.Asset, other.Asset)
	}
	return m.Amount.Cmp(other.Amount)
}

func (m Money) String() string {
	return fmt.Sprintf("%s %s", m.Amount, m.Asset)
}
