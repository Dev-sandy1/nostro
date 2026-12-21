package nostro

import (
	"iter"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Client is a thin Nostro API client. It uses Bearer API key auth and decodes
// RFC 9457 problem details into *Problem errors.
type Client struct {
	BaseURL    string
	APIKey     string
	HTTPClient *http.Client
}

// NewClient creates a client. baseURL should point at the Nostro server root,
// e.g. https://nostro.example.com.
func NewClient(baseURL, apiKey string) *Client {
	return &Client{
		BaseURL: strings.TrimRight(baseURL, "/"),
		APIKey:  apiKey,
		HTTPClient: &http.Client{
			Timeout: 30 * time.Second,
		},
	}
}

type ListOptions struct {
	After  *int64
	Limit  *int
	Query  map[string]string
}

func (o *ListOptions) query() url.Values {
	v := url.Values{}
	if o == nil {
		return v
	}
	if o.After != nil {
		v.Set("after", strconv.FormatInt(*o.After, 10))
	}
	if o.Limit != nil {
		v.Set("limit", strconv.Itoa(*o.Limit))
	}
	for k, val := range o.Query {
		if val != "" {
			v.Set(k, val)
		}
	}
	return v
}

func (c *Client) doJSON(ctx context.Context, method, path string, query url.Values, body any, out any) error {
	if c.HTTPClient == nil {
		c.HTTPClient = http.DefaultClient
	}
	u := c.BaseURL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return fmt.Errorf("marshal request: %w", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, r)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	req.Header.Set("Accept", "application/json, application/problem+json")
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	if resp.StatusCode >= 400 {
		return decodeProblem(resp.StatusCode, data)
	}
	if out == nil || len(data) == 0 {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}
	return nil
}

func listPath(path string, opts *ListOptions) (string, url.Values) {
	return path, opts.query()
}

func joinPath(base string, parts ...string) string {
	out := strings.TrimRight(base, "/")
	for _, p := range parts {
		out += "/" + url.PathEscape(p)
	}
	return out
}

func ptr[T any](v T) *T { return &v }

func (c *Client) get(ctx context.Context, path string, query url.Values, out any) error {
	return c.doJSON(ctx, http.MethodGet, path, query, nil, out)
}
func (c *Client) post(ctx context.Context, path string, body any, out any) error {
	return c.doJSON(ctx, http.MethodPost, path, nil, body, out)
}
func (c *Client) del(ctx context.Context, path string, query url.Values, out any) error {
	return c.doJSON(ctx, http.MethodDelete, path, query, nil, out)
}

// Raw helpers for CSV/text endpoints.
func (c *Client) doRaw(ctx context.Context, method, path string, query url.Values, body any, accept string) ([]byte, int, error) {
	if c.HTTPClient == nil {
		c.HTTPClient = &http.Client{Timeout: 30 * time.Second}
	}
	u := c.BaseURL + path
	if len(query) > 0 {
		u += "?" + query.Encode()
	}
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, 0, fmt.Errorf("marshal request: %w", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u, r)
	if err != nil {
		return nil, 0, err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if c.APIKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.APIKey)
	}
	if accept == "" {
		accept = "*/*"
	}
	req.Header.Set("Accept", accept)
	resp, err := c.HTTPClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, resp.StatusCode, err
	}
	if resp.StatusCode >= 400 {
		return nil, resp.StatusCode, decodeProblem(resp.StatusCode, data)
	}
	return data, resp.StatusCode, nil
}



func pageIter[T any](ctx context.Context, first func(context.Context, *ListOptions) (Page[T], error), opts *ListOptions) iter.Seq2[T, error] {
	return func(yield func(T, error) bool) {
		o := ListOptions{}
		if opts != nil {
			o = *opts
			if opts.Query != nil {
				o.Query = make(map[string]string, len(opts.Query))
				for k, v := range opts.Query {
					o.Query[k] = v
				}
			}
		}
		for {
			page, err := first(ctx, &o)
			if err != nil {
				var zero T
				yield(zero, err)
				return
			}
			for _, item := range page.Data {
				if !yield(item, nil) {
					return
				}
			}
			if page.Next == nil {
				return
			}
			next := *page.Next
			o.After = &next
		}
	}
}

// Accounts
func (c *Client) ListAccountsPage(ctx context.Context) (*WatchedAccountList, error) {
	var out WatchedAccountList
	if err := c.get(ctx, "/v1/accounts", nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListAccounts(ctx context.Context) iter.Seq2[WatchedAccount, error] {
	return func(yield func(WatchedAccount, error) bool) {
		page, err := c.ListAccountsPage(ctx)
		if err != nil { var z WatchedAccount; yield(z, err); return }
		for _, a := range page.Data { if !yield(a, nil) { return } }
	}
}
func (c *Client) WatchAccount(ctx context.Context, req AccountBody) (*WatchedAccount, error) {
	var out WatchedAccount
	if err := c.post(ctx, "/v1/accounts", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) UnwatchAccount(ctx context.Context, account string, force *bool) error {
	q := url.Values{}
	if force != nil { q.Set("force", strconv.FormatBool(*force)) }
	return c.del(ctx, joinPath("/v1/accounts", account), q, nil)
}

// Allocations
func (c *Client) ExportAllocationsCsv(ctx context.Context, opts *ListOptions) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodGet, "/v1/allocations.csv", opts.query(), nil, "text/csv")
	return string(b), err
}
func (c *Client) ReverseAllocation(ctx context.Context, id string, req CancelExpectationRequest) (*ReversedAllocation, error) {
	var out ReversedAllocation
	if err := c.post(ctx, joinPath("/v1/allocations", id, "reverse"), req, &out); err != nil { return nil, err }
	return &out, nil
}

// Audit
func (c *Client) ListAuditWritesPage(ctx context.Context, opts *ListOptions) (Page[ApiWriteAudit], error) {
	path, q := listPath("/v1/audit", opts)
	var out Page[ApiWriteAudit]
	err := c.get(ctx, path, q, &out)
	return out, err
}
func (c *Client) ListAuditWrites(ctx context.Context, opts *ListOptions) iter.Seq2[ApiWriteAudit, error] {
	return pageIter(ctx, c.ListAuditWritesPage, opts)
}

// Chart
func (c *Client) MoveAccount(ctx context.Context, req MoveAccountRequest) (*MoveAccountResult, error) {
	var out MoveAccountResult
	if err := c.post(ctx, "/v1/chart/move", req, &out); err != nil { return nil, err }
	return &out, nil
}

// Decisions
func (c *Client) ReplayDecisions(ctx context.Context, opts *ListOptions) (*ReplayReport, error) {
	var out ReplayReport
	if err := c.get(ctx, "/v1/decisions/replay", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}

// Entities
func (c *Client) ListEntities(ctx context.Context) (*EntityList, error) {
	var out EntityList
	if err := c.get(ctx, "/v1/entities", nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) CreateEntity(ctx context.Context, req CreateEntityRequest) (*Entity, error) {
	var out Entity
	if err := c.post(ctx, "/v1/entities", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListEntityAccounts(ctx context.Context, id string) (*AccountEntityList, error) {
	var out AccountEntityList
	if err := c.get(ctx, joinPath("/v1/entities", id, "accounts"), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) AssignEntityAccount(ctx context.Context, id string, req AssignEntityAccountRequest) (*AccountEntity, error) {
	var out AccountEntity
	if err := c.post(ctx, joinPath("/v1/entities", id, "accounts"), req, &out); err != nil { return nil, err }
	return &out, nil
}

// Events
func (c *Client) ListEventsPage(ctx context.Context, opts *ListOptions) (Page[Event], error) {
	path, q := listPath("/v1/events", opts)
	var page Page[Event]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) ListEvents(ctx context.Context, opts *ListOptions) iter.Seq2[Event, error] {
	return pageIter(ctx, c.ListEventsPage, opts)
}

// Exceptions
func (c *Client) ListExceptionsPage(ctx context.Context, opts *ListOptions) (Page[Exception], error) {
	path, q := listPath("/v1/exceptions", opts)
	var page Page[Exception]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) ListExceptions(ctx context.Context, opts *ListOptions) iter.Seq2[Exception, error] {
	return pageIter(ctx, c.ListExceptionsPage, opts)
}
func (c *Client) ExportExceptionsCsv(ctx context.Context, opts *ListOptions) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodGet, "/v1/exceptions.csv", opts.query(), nil, "text/csv")
	return string(b), err
}
func (c *Client) ResolveExceptions(ctx context.Context, req BatchResolveRequest) (*BatchResolution, error) {
	var out BatchResolution
	if err := c.post(ctx, "/v1/exceptions/resolve", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetException(ctx context.Context, id string) (*ExceptionDetail, error) {
	var out ExceptionDetail
	if err := c.get(ctx, joinPath("/v1/exceptions", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ResolveException(ctx context.Context, id string, req map[string]any) (*json.RawMessage, error) {
	var out json.RawMessage
	if err := c.post(ctx, joinPath("/v1/exceptions", id, "resolve"), req, &out); err != nil { return nil, err }
	return &out, nil
}

// Expectations
func (c *Client) ListExpectationsPage(ctx context.Context, opts *ListOptions) (Page[Expectation], error) {
	path, q := listPath("/v1/expectations", opts)
	var page Page[Expectation]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) ListExpectations(ctx context.Context, opts *ListOptions) iter.Seq2[Expectation, error] {
	return pageIter(ctx, c.ListExpectationsPage, opts)
}
func (c *Client) CreateExpectation(ctx context.Context, req CreateExpectationRequest) (*Expectation, error) {
	var out Expectation
	if err := c.post(ctx, "/v1/expectations", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ExportExpectationsCsv(ctx context.Context, opts *ListOptions) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodGet, "/v1/expectations.csv", opts.query(), nil, "text/csv")
	return string(b), err
}
func (c *Client) BatchCreateExpectations(ctx context.Context, req []CreateExpectationRequest) (*json.RawMessage, error) {
	var out json.RawMessage
	if err := c.post(ctx, "/v1/expectations/batch", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetExpectationByReference(ctx context.Context, reference string) (*ExpectationDetail, error) {
	q := url.Values{}
	q.Set("reference", reference)
	var out ExpectationDetail
	if err := c.get(ctx, "/v1/expectations/by-reference", q, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetExpectation(ctx context.Context, id string) (*ExpectationDetail, error) {
	var out ExpectationDetail
	if err := c.get(ctx, joinPath("/v1/expectations", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) AmendExpectation(ctx context.Context, id string, req map[string]any) (*Expectation, error) {
	// map[string]any allows explicit nulls for muxedId/memo/dueAt/expiresAt
	var out Expectation
	if err := c.post(ctx, joinPath("/v1/expectations", id, "amend"), req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) CancelExpectation(ctx context.Context, id string, req CancelExpectationRequest) (*Expectation, error) {
	var out Expectation
	if err := c.post(ctx, joinPath("/v1/expectations", id, "cancel"), req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetPaymentRequest(ctx context.Context, id string, network string) (*PaymentRequest, error) {
	q := url.Values{}
	q.Set("network", network)
	var out PaymentRequest
	if err := c.get(ctx, joinPath("/v1/expectations", id, "payment-request"), q, &out); err != nil { return nil, err }
	return &out, nil
}

// Exports
func (c *Client) ExportAccounting(ctx context.Context, format string, req map[string]any) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodPost, joinPath("/v1/exports", format), nil, req, "text/csv, application/json")
	return string(b), err
}

// Health/OpenAPI
func (c *Client) Health(ctx context.Context) (*Health, error) {
	var out Health
	if err := c.get(ctx, "/v1/health", nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) OpenAPI(ctx context.Context) (json.RawMessage, error) {
	var out json.RawMessage
	if err := c.get(ctx, "/v1/openapi.json", nil, &out); err != nil { return nil, err }
	return out, nil
}

// Journal
func (c *Client) ListJournalEntriesPage(ctx context.Context, opts *ListOptions) (Page[JournalEntry], error) {
	path, q := listPath("/v1/journal", opts)
	var page Page[JournalEntry]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) ListJournalEntries(ctx context.Context, opts *ListOptions) iter.Seq2[JournalEntry, error] {
	return pageIter(ctx, c.ListJournalEntriesPage, opts)
}
func (c *Client) PostManualJournalEntry(ctx context.Context, req PostJournalEntryRequest) (*JournalEntry, error) {
	var out JournalEntry
	if err := c.post(ctx, "/v1/journal", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ExportJournal(ctx context.Context, opts *ListOptions) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodGet, "/v1/journal.csv", opts.query(), nil, "text/csv")
	return string(b), err
}
func (c *Client) ReverseManualJournalEntry(ctx context.Context, id string, req ReverseJournalEntryRequest) (*JournalEntry, error) {
	var out JournalEntry
	if err := c.post(ctx, joinPath("/v1/journal", id, "reverse"), req, &out); err != nil { return nil, err }
	return &out, nil
}

// Movements
func (c *Client) ListMovementsPage(ctx context.Context, opts *ListOptions) (Page[Movement], error) {
	path, q := listPath("/v1/movements", opts)
	var page Page[Movement]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) ListMovements(ctx context.Context, opts *ListOptions) iter.Seq2[Movement, error] {
	return pageIter(ctx, c.ListMovementsPage, opts)
}
func (c *Client) ExportMovementsCsv(ctx context.Context, opts *ListOptions) (string, error) {
	b, _, err := c.doRaw(ctx, http.MethodGet, "/v1/movements.csv", opts.query(), nil, "text/csv")
	return string(b), err
}
func (c *Client) GetMovement(ctx context.Context, id string) (*MovementDetail, error) {
	var out MovementDetail
	if err := c.get(ctx, joinPath("/v1/movements", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ExplainMovement(ctx context.Context, id string) (*ExplainDecision, error) {
	var out ExplainDecision
	if err := c.get(ctx, joinPath("/v1/movements", id, "explain"), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetMovementSourceRecords(ctx context.Context, id string) (*SourceRecords, error) {
	var out SourceRecords
	if err := c.get(ctx, joinPath("/v1/movements", id, "source-records"), nil, &out); err != nil { return nil, err }
	return &out, nil
}

// Openings / operator / periods / reports / rounds / schedules / webhooks
func (c *Client) ListOpenings(ctx context.Context, opts *ListOptions) (*AccountOpeningList, error) {
	var out AccountOpeningList
	if err := c.get(ctx, "/v1/openings", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListOperatorKeys(ctx context.Context, tenant string) (*ApiKeyList, error) {
	q := url.Values{}
	if tenant != "" { q.Set("tenant", tenant) }
	var out ApiKeyList
	if err := c.get(ctx, "/v1/operator/keys", q, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) CreateOperatorKey(ctx context.Context, req CreateOperatorKeyRequest) (*ApiKeyCreated, error) {
	var out ApiKeyCreated
	if err := c.post(ctx, "/v1/operator/keys", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) RevokeOperatorKey(ctx context.Context, id string) (*ApiKeySummary, error) {
	var out ApiKeySummary
	if err := c.del(ctx, joinPath("/v1/operator/keys", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListPeriods(ctx context.Context) ([]JournalPeriodAction, error) {
	var out []JournalPeriodAction
	if err := c.get(ctx, "/v1/periods", nil, &out); err != nil { return nil, err }
	return out, nil
}
func (c *Client) CheckPeriod(ctx context.Context, through string) (*PeriodCheckReport, error) {
	q := url.Values{}; q.Set("through", through)
	var out PeriodCheckReport
	if err := c.get(ctx, "/v1/periods/check", q, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ClosePeriod(ctx context.Context, req ClosePeriodRequest) (*ClosePeriodResponse, error) {
	var out ClosePeriodResponse
	if err := c.post(ctx, "/v1/periods/close", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ReopenPeriod(ctx context.Context, req ReopenPeriodRequest) (*ReopenPeriodResponse, error) {
	var out ReopenPeriodResponse
	if err := c.post(ctx, "/v1/periods/reopen", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) AgingReport(ctx context.Context, opts *ListOptions) (*AgingReport, error) {
	var out AgingReport
	if err := c.get(ctx, "/v1/reports/aging", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) BalanceSheet(ctx context.Context, opts *ListOptions) (*BalanceSheetReport, error) {
	var out BalanceSheetReport
	if err := c.get(ctx, "/v1/reports/balance-sheet", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ReportChanges(ctx context.Context, opts *ListOptions) (*ReportChangesResult, error) {
	var out ReportChangesResult
	if err := c.get(ctx, "/v1/reports/changes", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) IncomeStatement(ctx context.Context, opts *ListOptions) (*IncomeStatementReport, error) {
	var out IncomeStatementReport
	if err := c.get(ctx, "/v1/reports/income", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) IntercompanyReport(ctx context.Context, opts *ListOptions) (*IntercompanyReport, error) {
	var out IntercompanyReport
	if err := c.get(ctx, "/v1/reports/intercompany", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) AccountLedger(ctx context.Context, opts *ListOptions) (*AccountLedgerReport, error) {
	var out AccountLedgerReport
	if err := c.get(ctx, "/v1/reports/ledger", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) TrialBalance(ctx context.Context, opts *ListOptions) (*TrialBalanceReport, error) {
	var out TrialBalanceReport
	if err := c.get(ctx, "/v1/reports/trial-balance", opts.query(), &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) TriggerRound(ctx context.Context, req TriggerRoundRequest) (json.RawMessage, error) {
	var out json.RawMessage
	if err := c.post(ctx, "/v1/rounds", req, &out); err != nil { return nil, err }
	return out, nil
}
func (c *Client) GetRound(ctx context.Context, id string) (*Round, error) {
	var out Round
	if err := c.get(ctx, joinPath("/v1/rounds", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListSchedulesPage(ctx context.Context, opts *ListOptions) (SchedulePage, error) {
	path, q := listPath("/v1/schedules", opts)
	var out SchedulePage
	err := c.get(ctx, path, q, &out)
	return out, err
}
func (c *Client) ListSchedules(ctx context.Context, opts *ListOptions) iter.Seq2[Schedule, error] {
	return func(yield func(Schedule, error) bool) {
		// schedules page shape may differ; use generic page iter via ListSchedulesPage
		o := ListOptions{}; if opts != nil { o = *opts; if opts.Query!=nil { o.Query=map[string]string{}; for k,v := range opts.Query { o.Query[k]=v } } }
		for {
			page, err := c.ListSchedulesPage(ctx, &o)
			if err != nil { var z Schedule; yield(z, err); return }
			for _, it := range page.Data { if !yield(it, nil) { return } }
			if page.Next == nil { return }
			n := *page.Next; o.After = &n
		}
	}
}
func (c *Client) CreateSchedule(ctx context.Context, req CreateScheduleRequest) (*Schedule, error) {
	var out Schedule
	if err := c.post(ctx, "/v1/schedules", req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) GetSchedule(ctx context.Context, id string) (*Schedule, error) {
	var out Schedule
	if err := c.get(ctx, joinPath("/v1/schedules", id), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) EndSchedule(ctx context.Context, id string) (*Schedule, error) {
	var out Schedule
	if err := c.post(ctx, joinPath("/v1/schedules", id, "end"), nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) ListWebhookConsumers(ctx context.Context) (*WebhookConsumerList, error) {
	var out WebhookConsumerList
	if err := c.get(ctx, "/v1/webhooks", nil, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) WebhookAttemptsPage(ctx context.Context, consumer string, opts *ListOptions) (Page[DeliveryAttempt], error) {
	path, q := listPath(joinPath("/v1/webhooks", consumer, "attempts"), opts)
	var page Page[DeliveryAttempt]
	err := c.get(ctx, path, q, &page)
	return page, err
}
func (c *Client) WebhookAttempts(ctx context.Context, consumer string, opts *ListOptions) iter.Seq2[DeliveryAttempt, error] {
	return func(yield func(DeliveryAttempt, error) bool) {
		o := ListOptions{}; if opts != nil { o=*opts; if opts.Query!=nil { o.Query=map[string]string{}; for k,v:=range opts.Query { o.Query[k]=v } } }
		for {
			page, err := c.WebhookAttemptsPage(ctx, consumer, &o)
			if err != nil { var z DeliveryAttempt; yield(z, err); return }
			for _, it := range page.Data { if !yield(it, nil) { return } }
			if page.Next == nil { return }
			n := *page.Next; o.After = &n
		}
	}
}
func (c *Client) ReplayWebhook(ctx context.Context, consumer string, req RewindRequest) (*Rewind, error) {
	var out Rewind
	if err := c.post(ctx, joinPath("/v1/webhooks", consumer, "replay"), req, &out); err != nil { return nil, err }
	return &out, nil
}
func (c *Client) WebhookStatus(ctx context.Context, consumer string) (*WebhookConsumer, error) {
	var out WebhookConsumer
	if err := c.get(ctx, joinPath("/v1/webhooks", consumer, "status"), nil, &out); err != nil { return nil, err }
	return &out, nil
}


// OperationId aliases / coverage helpers.
func (c *Client) ListAccountsPageOnly(ctx context.Context) (*WatchedAccountList, error) { return c.ListAccountsPage(ctx) }

func (c *Client) Openapi(ctx context.Context) (json.RawMessage, error) { return c.OpenAPI(ctx) }
