package nostro

import "encoding/json"

// Common scalar aliases. Assets are full canonical strings: "native" or "CODE:ISSUER".
type Asset string

type Memo struct {
	Type  string `json:"type"`
	Value string `json:"value"`
}

type Movement struct {
	ID            string          `json:"id"`
	Seq           int64           `json:"seq"`
	Network       string          `json:"network"`
	Source        string          `json:"source"`
	ExternalID    string          `json:"externalId"`
	Revision      int64           `json:"revision"`
	Account       string          `json:"account"`
	EntityID      *string         `json:"entityId"`
	Direction     string          `json:"direction"`
	Kind          string          `json:"kind"`
	Amount        Quantity        `json:"amount"`
	Asset         Asset           `json:"asset"`
	Counterparty  *string         `json:"counterparty"`
	MuxedID       *string         `json:"muxedId"`
	Memo          *Memo           `json:"memo"`
	Ledger        int64           `json:"ledger"`
	TxHash        *string         `json:"txHash"`
	OperationID   *string         `json:"operationId"`
	OccurredAt    string          `json:"occurredAt"`
	Enrichment    string          `json:"enrichment"`
	Disposition   string          `json:"disposition"`
	IgnoredReason *string         `json:"ignoredReason"`
	CreatedAt     string          `json:"createdAt"`
	Raw           json.RawMessage `json:"-"`
}

type Expectation struct {
	ID           string            `json:"id"`
	Seq          int64             `json:"seq"`
	Reference    string            `json:"reference"`
	Account      string            `json:"account"`
	Direction    string            `json:"direction"`
	Amount       Quantity          `json:"amount"`
	Asset        Asset             `json:"asset"`
	MuxedID      *string           `json:"muxedId"`
	Memo         *Memo             `json:"memo"`
	Payers       []string          `json:"payers"`
	DueAt        *string           `json:"dueAt"`
	ExpiresAt    *string           `json:"expiresAt"`
	Status       string            `json:"status"`
	CancelReason *string           `json:"cancelReason"`
	Metadata     map[string]string `json:"metadata"`
	CreatedAt    string            `json:"createdAt"`
	UpdatedAt    string            `json:"updatedAt"`
}

type Allocation struct {
	ID            string          `json:"id"`
	MovementID    string          `json:"movementId"`
	ExpectationID string          `json:"expectationId"`
	Amount        Quantity        `json:"amount"`
	Asset         Asset           `json:"asset"`
	Strategy      string          `json:"strategy"`
	Score         *json.Number    `json:"score"`
	Decision      json.RawMessage `json:"decision"`
	CreatedAt     string          `json:"createdAt"`
}

type Exception struct {
	ID             string          `json:"id"`
	Seq            int64           `json:"seq"`
	Code           string          `json:"code"`
	Status         string          `json:"status"`
	MovementID     *string         `json:"movementId"`
	ExpectationID  *string         `json:"expectationId"`
	Account        *string         `json:"account"`
	Amount         *Quantity       `json:"amount"`
	Asset          *Asset          `json:"asset"`
	Detail         string          `json:"detail"`
	Evidence       json.RawMessage `json:"evidence"`
	OpenedAt       string          `json:"openedAt"`
	ResolvedAt     *string         `json:"resolvedAt"`
	ResolutionNote *string         `json:"resolutionNote"`
}

type JournalLine struct {
	Account       string    `json:"account"`
	EntityID      *string   `json:"entityId"`
	Role          string    `json:"role"`
	Side          string    `json:"side"`
	Amount        Quantity  `json:"amount"`
	Asset         Asset     `json:"asset"`
	ExpectationID *string   `json:"expectationId"`
	ExceptionID   *string   `json:"exceptionId"`
}

type JournalEntry struct {
	ID          string        `json:"id"`
	Seq         int64         `json:"seq"`
	MovementID  *string       `json:"movementId"`
	PostingNo   *int64        `json:"postingNo"`
	Kind        string        `json:"kind"`
	EffectiveAt string        `json:"effectiveAt"`
	PostedAt    string        `json:"postedAt"`
	Description string        `json:"description"`
	Lines       []JournalLine `json:"lines"`
}

type MovementDetail struct {
	Movement    Movement          `json:"movement"`
	Allocations []Allocation      `json:"allocations"`
	Exceptions  []Exception       `json:"exceptions"`
	Journal     []JournalEntry    `json:"journal"`
	Refunds     []json.RawMessage `json:"refunds"`
	Decision    json.RawMessage   `json:"decision"`
}

type ExpectationDetail struct {
	Expectation Expectation  `json:"expectation"`
	Allocations []Allocation `json:"allocations"`
}

type ExceptionDetail struct {
	Exception   Exception    `json:"exception"`
	Movement    *Movement    `json:"movement"`
	Expectation *Expectation `json:"expectation"`
}

type Event struct {
	ID        string          `json:"id"`
	Seq       int64           `json:"seq"`
	Type      string          `json:"type"`
	SubjectID string          `json:"subjectId"`
	CreatedAt string          `json:"createdAt"`
	Data      json.RawMessage `json:"data"`
}

type WebhookConsumer struct {
	TenantID    string           `json:"tenantId"`
	Consumer    string           `json:"consumer"`
	Position    int64            `json:"position"`
	LatestSeq   int64            `json:"latestSeq"`
	Lag         int64            `json:"lag"`
	LastAttempt *DeliveryAttempt `json:"lastAttempt"`
	LastSuccess *DeliveryAttempt `json:"lastSuccess"`
	LastFailure *DeliveryAttempt `json:"lastFailure"`
}

type WebhookConsumerList struct {
	Data []WebhookConsumer `json:"data"`
}

type DeliveryAttempt struct {
	ID         string  `json:"id"`
	Seq        int64   `json:"seq"`
	EventID    string  `json:"eventId"`
	EventSeq   int64   `json:"eventSeq"`
	At         string  `json:"at"`
	HTTPStatus *int    `json:"httpStatus"`
	Error      *string `json:"error"`
	DurationMs int64   `json:"durationMs"`
	Outcome    string  `json:"outcome"`
	Reason     *string `json:"reason"`
}

type RewindRequest struct {
	ExpectedSeq int64  `json:"expectedSeq"`
	ToSeq       int64  `json:"toSeq"`
	Actor       string `json:"actor"`
}

type Rewind struct {
	ID       string `json:"id"`
	TenantID string `json:"tenantId"`
	Consumer string `json:"consumer"`
	FromSeq  int64  `json:"fromSeq"`
	ToSeq    int64  `json:"toSeq"`
	Actor    string `json:"actor"`
	At       string `json:"at"`
}

type WatchedAccount struct {
	Account   string `json:"account"`
	Network   string `json:"network,omitempty"`
	CreatedAt string `json:"createdAt,omitempty"`
}
type WatchedAccountList struct { Data []WatchedAccount `json:"data"` }

type AccountBody struct { Account string `json:"account"` }

type ReversedAllocation struct {
	Allocation Allocation `json:"allocation"`
	Exception  *Exception `json:"exception,omitempty"`
}

type ApiWriteAudit struct {
	ID          string          `json:"id"`
	Seq         int64           `json:"seq"`
	TenantID    string          `json:"tenantId"`
	KeyID       *string         `json:"keyId"`
	OperationID string          `json:"operationId"`
	Method      string          `json:"method"`
	Path        string          `json:"path"`
	SubjectID   *string         `json:"subjectId"`
	At          string          `json:"at"`
	Request     json.RawMessage `json:"request,omitempty"`
}
type ApiWriteAuditList struct { Data []ApiWriteAudit `json:"data"`; Next *int64 `json:"next"` }

type MoveAccountRequest struct {
	From        string  `json:"from"`
	To          string  `json:"to"`
	Note        *string `json:"note,omitempty"`
	EffectiveAt *string `json:"effectiveAt,omitempty"`
}
type MoveAccountResult struct { Journal []JournalEntry `json:"journal"` }

type ReplayReport struct {
	MovementsConsidered int             `json:"movementsConsidered"`
	Changed             int             `json:"changed"`
	Unchanged           int             `json:"unchanged"`
	Items               json.RawMessage `json:"items,omitempty"`
}

type Entity struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt string `json:"createdAt,omitempty"`
}
type EntityList struct { Data []Entity `json:"data"` }
type CreateEntityRequest struct { ID string `json:"id"`; Name string `json:"name"` }
type AccountEntity struct {
	ID        string `json:"id"`
	EntityID  string `json:"entityId"`
	Network   string `json:"network"`
	Account   string `json:"account"`
	CreatedAt string `json:"createdAt,omitempty"`
}
type AccountEntityList struct { Data []AccountEntity `json:"data"` }
type AssignEntityAccountRequest struct { Account string `json:"account"`; Network *string `json:"network,omitempty"` }

type ExceptionPage = Page[Exception]
type ExpectationPage = Page[Expectation]
type EventPage = Page[Event]
type JournalEntryPage = Page[JournalEntry]
type MovementPage = Page[Movement]

type BatchResolveRequest struct {
	Mode      string                 `json:"mode"`
	Decisions []BatchResolveDecision `json:"decisions"`
}
type BatchResolveDecision struct {
	ExceptionID string         `json:"exceptionId"`
	Decision    map[string]any `json:"decision"`
}
type BatchResolution struct {
	Results []json.RawMessage `json:"results,omitempty"`
	Data    json.RawMessage   `json:"data,omitempty"`
}

type CreateExpectationRequest struct {
	Reference string            `json:"reference"`
	Account   string            `json:"account"`
	Amount    Quantity          `json:"amount"`
	Asset     *Asset            `json:"asset,omitempty"`
	Direction *string           `json:"direction,omitempty"`
	MuxedID   *string           `json:"muxedId,omitempty"`
	Memo      *Memo             `json:"memo,omitempty"`
	Payers    []string          `json:"payers,omitempty"`
	DueAt     *string           `json:"dueAt,omitempty"`
	ExpiresAt *string           `json:"expiresAt,omitempty"`
	Metadata  map[string]string `json:"metadata,omitempty"`
}

type AmendExpectationRequest struct {
	Reason    string            `json:"reason"`
	Amount    *Quantity         `json:"amount,omitempty"`
	MuxedID   any               `json:"muxedId,omitempty"` // string, null, or absent
	Memo      any               `json:"memo,omitempty"`    // Memo, null, or absent
	Payers    []string          `json:"payers,omitempty"`
	DueAt     any               `json:"dueAt,omitempty"`     // string, null, or absent
	ExpiresAt any               `json:"expiresAt,omitempty"` // string, null, or absent
	Metadata  map[string]string `json:"metadata,omitempty"`
}
type CancelExpectationRequest struct { Reason string `json:"reason"` }

type PaymentRequest struct {
	ExpectationID string          `json:"expectationId"`
	Reference     string          `json:"reference"`
	Network       string          `json:"network"`
	Account       string          `json:"account"`
	MuxedAddress  *string         `json:"muxedAddress"`
	Memo          *Memo           `json:"memo"`
	Amount        Quantity        `json:"amount"`
	Asset         Asset           `json:"asset"`
	URI           *string         `json:"uri"`
	Warnings      []string        `json:"warnings"`
	Raw           json.RawMessage `json:"-"`
}

type Health struct { OK bool `json:"ok"` }

type PostJournalEntryRequest struct {
	Description string                 `json:"description"`
	Reason      string                 `json:"reason"`
	Lines       []JournalLineRequest   `json:"lines"`
	EffectiveAt *string                `json:"effectiveAt,omitempty"`
	PostedBy    *string                `json:"postedBy,omitempty"`
	Note        *string                `json:"note,omitempty"`
}
type JournalLineRequest struct {
	Account       string   `json:"account"`
	Role          string   `json:"role"`
	Side          string   `json:"side"`
	Amount        Quantity `json:"amount"`
	Asset         *Asset   `json:"asset,omitempty"`
	EntityID      *string  `json:"entityId,omitempty"`
	ExpectationID *string  `json:"expectationId,omitempty"`
	ExceptionID   *string  `json:"exceptionId,omitempty"`
}
type ReverseJournalEntryRequest struct {
	Reason      string  `json:"reason"`
	EffectiveAt *string `json:"effectiveAt,omitempty"`
	PostedBy    *string `json:"postedBy,omitempty"`
	Note        *string `json:"note,omitempty"`
}

type ExplainDecision struct {
	Movement  Movement        `json:"movement"`
	Recorded  json.RawMessage `json:"recorded"`
	Current   json.RawMessage `json:"current"`
	Changed   bool            `json:"changed"`
	Raw       json.RawMessage `json:"-"`
}

type SourceRecord struct {
	ID         string          `json:"id"`
	Provider   string          `json:"provider"`
	ExternalID string          `json:"externalId"`
	Kind       string          `json:"kind"`
	Asset      Asset           `json:"asset"`
	Amount     Quantity        `json:"amount"`
	Raw        json.RawMessage `json:"raw,omitempty"`
}
type SourceRecords struct { Data []SourceRecord `json:"data"` }

type AccountOpening struct {
	ID        string  `json:"id"`
	Network   string  `json:"network"`
	Account   string  `json:"account"`
	OpenedAt  *string `json:"openedAt"`
	CreatedAt string  `json:"createdAt,omitempty"`
}
type AccountOpeningList struct { Data []AccountOpening `json:"data"` }

type ApiKeySummary struct {
	ID        string   `json:"id"`
	TenantID  string   `json:"tenantId"`
	Label     string   `json:"label"`
	Scopes    []string `json:"scopes"`
	CreatedAt string   `json:"createdAt"`
	RevokedAt *string  `json:"revokedAt,omitempty"`
}
type ApiKeyList struct { Data []ApiKeySummary `json:"data"` }
type CreateOperatorKeyRequest struct { Tenant string `json:"tenant"`; Label string `json:"label"`; Scopes []string `json:"scopes"` }
type ApiKeyCreated struct {
	Key       string   `json:"key"`
	ID        string   `json:"id"`
	TenantID  string   `json:"tenantId"`
	Label     string   `json:"label"`
	Scopes    []string `json:"scopes"`
	CreatedAt string   `json:"createdAt"`
}

type JournalPeriodAction struct {
	ID         string  `json:"id"`
	Action     string  `json:"action"`
	Through    string  `json:"through"`
	At         string  `json:"at"`
	Note       *string `json:"note,omitempty"`
	Reason     *string `json:"reason,omitempty"`
	AcceptOpen *string `json:"acceptOpen,omitempty"`
}
type PeriodCheckReport struct {
	Through  string          `json:"through"`
	Blocked  bool            `json:"blocked"`
	Open     json.RawMessage `json:"open,omitempty"`
	Raw      json.RawMessage `json:"-"`
}
type ClosePeriodRequest struct { Through string `json:"through"`; Note *string `json:"note,omitempty"`; AcceptOpen *string `json:"acceptOpen,omitempty"` }
type ClosePeriodResponse struct {
	Period json.RawMessage `json:"period,omitempty"`
	Report json.RawMessage `json:"report,omitempty"`
	Closed bool            `json:"closed,omitempty"`
}
type ReopenPeriodRequest struct { Reason string `json:"reason"` }
type ReopenPeriodResponse struct { Reopened bool `json:"reopened"`; Period json.RawMessage `json:"period,omitempty"` }

type AgingReport struct { Raw json.RawMessage `json:"-"` }
func (r *AgingReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r AgingReport) MarshalJSON() ([]byte, error) {
	if len(r.Raw) == 0 { return []byte("null"), nil }; return r.Raw, nil
}
type BalanceSheetReport struct { Raw json.RawMessage `json:"-"` }
func (r *BalanceSheetReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r BalanceSheetReport) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }
type ReportChangesResult struct { Raw json.RawMessage `json:"-"` }
func (r *ReportChangesResult) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r ReportChangesResult) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }
type IncomeStatementReport struct { Raw json.RawMessage `json:"-"` }
func (r *IncomeStatementReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r IncomeStatementReport) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }
type IntercompanyReport struct { Raw json.RawMessage `json:"-"` }
func (r *IntercompanyReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r IntercompanyReport) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }
type AccountLedgerReport struct { Raw json.RawMessage `json:"-"` }
func (r *AccountLedgerReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r AccountLedgerReport) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }
type TrialBalanceReport struct { Raw json.RawMessage `json:"-"` }
func (r *TrialBalanceReport) UnmarshalJSON(b []byte) error { r.Raw = append(r.Raw[:0], b...); return nil }
func (r TrialBalanceReport) MarshalJSON() ([]byte, error) { if len(r.Raw)==0 {return []byte("null"),nil}; return r.Raw,nil }

type TriggerRoundRequest struct { Account *string `json:"account,omitempty"` }
type Round struct {
	ID        string          `json:"id"`
	Status    string          `json:"status"`
	StartedAt string          `json:"startedAt,omitempty"`
	EndedAt   *string         `json:"endedAt,omitempty"`
	Summary   json.RawMessage `json:"summary,omitempty"`
	Error     *string         `json:"error,omitempty"`
}

type Schedule struct {
	ID               string          `json:"id"`
	Seq              int64           `json:"seq,omitempty"`
	ReferencePattern string          `json:"referencePattern"`
	Account          string          `json:"account"`
	Amount           Quantity        `json:"amount"`
	Asset            Asset           `json:"asset"`
	Direction        string          `json:"direction"`
	Memo             *Memo           `json:"memo"`
	Payers           []string        `json:"payers"`
	Cadence          json.RawMessage `json:"cadence"`
	StartAt          string          `json:"startAt"`
	EndAt            *string         `json:"endAt"`
	Active           bool            `json:"active"`
	CreatedAt        string          `json:"createdAt,omitempty"`
}
type SchedulePage struct { Data []Schedule `json:"data"`; Next *int64 `json:"next"` }
type CreateScheduleRequest struct {
	ReferencePattern string          `json:"referencePattern"`
	Account          string          `json:"account"`
	Amount           Quantity        `json:"amount"`
	Asset            *Asset          `json:"asset,omitempty"`
	Direction        *string         `json:"direction,omitempty"`
	Memo             *Memo           `json:"memo,omitempty"`
	Payers           []string        `json:"payers,omitempty"`
	Cadence          json.RawMessage `json:"cadence"`
	StartAt          string          `json:"startAt"`
	EndAt            *string         `json:"endAt,omitempty"`
}
