// Package execsvc implements command execution, NDJSON streaming, stdin feeding
// and process-group cancellation for boxd. See PROTOCOL.md §3.2–3.4.
package execsvc

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"rokbot.dev/boxd/internal/httpx"
	"rokbot.dev/boxd/internal/pathguard"
)

const (
	DefaultTimeoutMs      = 120_000
	MaxTimeoutMs          = 3_600_000
	DefaultMaxOutputBytes = 1 << 20  // 1 MiB per stream
	MaxOutputBytesLimit   = 16 << 20 // 16 MiB per stream
	MaxRequestBytes       = 4 << 20
	GracePeriod           = 2 * time.Second
)

var validIDRe = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

// Service manages active executions.
type Service struct {
	Guard       *pathguard.Guard
	DefaultCwd  string
	DefaultEnv  map[string]string // extra env merged after os.Environ()
	mu          sync.Mutex
	jobs        map[string]*Job
	onTracked   func(*Job)
}

// New creates an exec Service.
func New(guard *pathguard.Guard, defaultCwd string, defaultEnv map[string]string) *Service {
	return &Service{
		Guard:      guard,
		DefaultCwd: defaultCwd,
		DefaultEnv: defaultEnv,
		jobs:       make(map[string]*Job),
	}
}

// Job represents a running command.
type Job struct {
	ID          string
	CmdSummary  string
	Cwd         string
	StartedAtMs int64
	Streaming   bool
	Interactive bool

	mu         sync.Mutex
	cmd        *exec.Cmd
	pgid       int
	stdinPipe  io.WriteCloser
	cancelFn   func(syscall.Signal)
	stopTimers func()
	cancelled  bool
	timedOut   bool
	done       chan struct{}
}

// ExecRequest is the body of POST /v1/exec and POST /v1/exec/stream.
type ExecRequest struct {
	ID             string            `json:"id"`
	Cmd            json.RawMessage   `json:"cmd"`
	Cwd            string            `json:"cwd"`
	Env            map[string]string `json:"env"`
	Stdin          string            `json:"stdin"`
	TimeoutMs      int               `json:"timeoutMs"`
	MaxOutputBytes int               `json:"maxOutputBytes"`
	Interactive    bool              `json:"interactive"`
}

// ExecResponse is the response of POST /v1/exec.
type ExecResponse struct {
	ID           string  `json:"id"`
	Stdout       string  `json:"stdout"`
	Stderr       string  `json:"stderr"`
	StdoutBase64 bool    `json:"stdoutBase64"`
	StderrBase64 bool    `json:"stderrBase64"`
	ExitCode     int     `json:"exitCode"`
	Signal       *string `json:"signal"`
	TimedOut     bool    `json:"timedOut"`
	Cancelled    bool    `json:"cancelled"`
	Truncated    bool    `json:"truncated"`
	DurationMs   int64   `json:"durationMs"`
}

// RunningJobInfo is an item in GET /v1/exec.
type RunningJobInfo struct {
	ID          string `json:"id"`
	PID         int    `json:"pid"`
	Cmd         string `json:"cmd"`
	Cwd         string `json:"cwd"`
	StartedAtMs int64  `json:"startedAtMs"`
	Streaming   bool   `json:"streaming"`
}

// KillAll terminates all running jobs in this service (used when deleting a fork).
func (s *Service) KillAll() {
	s.mu.Lock()
	jobs := make([]*Job, 0, len(s.jobs))
	for _, j := range s.jobs {
		jobs = append(jobs, j)
	}
	s.mu.Unlock()
	for _, j := range jobs {
		j.Cancel(syscall.SIGKILL)
	}
	for _, j := range jobs {
		<-j.done
	}
}

// Cancel terminates a running job by id.
func (j *Job) Cancel(sig syscall.Signal) {
	j.mu.Lock()
	j.cancelled = true
	fn := j.cancelFn
	j.mu.Unlock()
	if fn != nil {
		fn(sig)
	}
}

// HandleExec runs a command to completion.
func (s *Service) HandleExec(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req ExecRequest
	if err := httpx.DecodeJSON(r, &req, MaxRequestBytes); err != nil {
		return err
	}
	prep, err := s.prepare(req, false)
	if err != nil {
		return err
	}
	defer s.untrack(prep.job.ID)

	var stdoutBuf, stderrBuf cappedBuffer
	stdoutBuf.limit = prep.maxOut
	stderrBuf.limit = prep.maxOut
	prep.cmd.Stdout = &stdoutBuf
	prep.cmd.Stderr = &stderrBuf

	if len(prep.stdinBytes) > 0 {
		prep.cmd.Stdin = bytes.NewReader(prep.stdinBytes)
	}

	start := time.Now()
	if err := prep.cmd.Start(); err != nil {
		// Cannot start (e.g. missing binary in argv mode) -> exitCode -1 in 200.
		httpx.WriteJSON(w, http.StatusOK, ExecResponse{
			ID:         prep.job.ID,
			Stderr:     err.Error(),
			ExitCode:   -1,
			DurationMs: time.Since(start).Milliseconds(),
		})
		return nil
	}
	s.finishStart(prep.job, prep.cmd, prep.timeout, r.Context())

	waitErr := prep.cmd.Wait()
	s.stopTimersAndWait(prep)

	outBytes, outTrunc := stdoutBuf.Bytes()
	errBytes, errTrunc := stderrBuf.Bytes()
	outStr, outB64 := encodeStreamOutput(outBytes)
	errStr, errB64 := encodeStreamOutput(errBytes)

	code, sigName := extractExit(prep.cmd, waitErr)
	prep.job.mu.Lock()
	timedOut := prep.job.timedOut
	cancelled := prep.job.cancelled
	prep.job.mu.Unlock()

	httpx.WriteJSON(w, http.StatusOK, ExecResponse{
		ID:           prep.job.ID,
		Stdout:       outStr,
		Stderr:       errStr,
		StdoutBase64: outB64,
		StderrBase64: errB64,
		ExitCode:     code,
		Signal:       sigName,
		TimedOut:     timedOut,
		Cancelled:    cancelled,
		Truncated:    outTrunc || errTrunc,
		DurationMs:   time.Since(start).Milliseconds(),
	})
	return nil
}

// HandleStream runs a command and emits NDJSON frames.
func (s *Service) HandleStream(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var req ExecRequest
	if err := httpx.DecodeJSON(r, &req, MaxRequestBytes); err != nil {
		return err
	}
	prep, err := s.prepare(req, true)
	if err != nil {
		return err
	}
	defer s.untrack(prep.job.ID)

	stdoutPipe, err := prep.cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderrPipe, err := prep.cmd.StderrPipe()
	if err != nil {
		return err
	}
	var stdinPipe io.WriteCloser
	if req.Interactive {
		stdinPipe, err = prep.cmd.StdinPipe()
		if err != nil {
			return err
		}
		prep.job.stdinPipe = stdinPipe
	} else if len(prep.stdinBytes) > 0 {
		prep.cmd.Stdin = bytes.NewReader(prep.stdinBytes)
	}

	w.Header().Set("Content-Type", "application/x-ndjson")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(http.StatusOK)

	flusher, _ := w.(http.Flusher)
	var writeMu sync.Mutex
	emit := func(v any) {
		b, _ := json.Marshal(v)
		b = append(b, '\n')
		writeMu.Lock()
		_, _ = w.Write(b)
		if flusher != nil {
			flusher.Flush()
		}
		writeMu.Unlock()
	}

	start := time.Now()
	if err := prep.cmd.Start(); err != nil {
		emit(map[string]any{
			"type":  "error",
			"error": map[string]string{"code": httpx.CodeBadRequest, "message": err.Error()},
		})
		return nil
	}
	s.finishStart(prep.job, prep.cmd, prep.timeout, r.Context())

	if req.Interactive && len(prep.stdinBytes) > 0 && stdinPipe != nil {
		_, _ = stdinPipe.Write(prep.stdinBytes)
	}

	emit(map[string]any{
		"type": "start",
		"id":   prep.job.ID,
		"pid":  prep.cmd.Process.Pid,
	})

	var truncMu sync.Mutex
	truncated := false
	var wg sync.WaitGroup
	pump := func(kind string, rd io.Reader) {
		defer wg.Done()
		buf := make([]byte, 32*1024)
		var total int
		for {
			n, rerr := rd.Read(buf)
			if n > 0 {
				chunk := buf[:n]
				if total < prep.maxOut {
					remain := prep.maxOut - total
					if len(chunk) > remain {
						chunk = chunk[:remain]
						truncMu.Lock()
						truncated = true
						truncMu.Unlock()
					}
					total += len(chunk)
					emit(map[string]any{
						"type": kind,
						"data": base64.StdEncoding.EncodeToString(chunk),
					})
				} else {
					truncMu.Lock()
					truncated = true
					truncMu.Unlock()
				}
			}
			if rerr != nil {
				return
			}
		}
	}
	wg.Add(2)
	go pump("stdout", stdoutPipe)
	go pump("stderr", stderrPipe)
	wg.Wait()

	waitErr := prep.cmd.Wait()
	s.stopTimersAndWait(prep)

	code, sigName := extractExit(prep.cmd, waitErr)
	prep.job.mu.Lock()
	timedOut := prep.job.timedOut
	cancelled := prep.job.cancelled
	prep.job.mu.Unlock()

	emit(map[string]any{
		"type":       "exit",
		"exitCode":   code,
		"signal":     sigName,
		"timedOut":   timedOut,
		"cancelled":  cancelled,
		"truncated":  truncated,
		"durationMs": time.Since(start).Milliseconds(),
	})
	return nil
}

// HandleList handles GET /v1/exec.
func (s *Service) HandleList(w http.ResponseWriter, r *http.Request) error {
	if r.Method != http.MethodGet {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "GET required")
	}
	s.mu.Lock()
	out := make([]RunningJobInfo, 0, len(s.jobs))
	for _, j := range s.jobs {
		j.mu.Lock()
		pid := 0
		if j.cmd != nil && j.cmd.Process != nil {
			pid = j.cmd.Process.Pid
		}
		out = append(out, RunningJobInfo{
			ID:          j.ID,
			PID:         pid,
			Cmd:         j.CmdSummary,
			Cwd:         j.Cwd,
			StartedAtMs: j.StartedAtMs,
			Streaming:   j.Streaming,
		})
		j.mu.Unlock()
	}
	s.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].StartedAtMs < out[j].StartedAtMs })
	httpx.WriteJSON(w, http.StatusOK, map[string]any{"execs": out})
	return nil
}

// HandleCancel handles POST /v1/exec/{id}/cancel.
func (s *Service) HandleCancel(w http.ResponseWriter, r *http.Request, id string) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var body struct {
		Signal string `json:"signal"`
	}
	if err := httpx.DecodeJSON(r, &body, 4096); err != nil {
		return err
	}
	sig := syscall.SIGTERM
	switch strings.ToUpper(strings.TrimSpace(body.Signal)) {
	case "", "TERM", "SIGTERM":
		sig = syscall.SIGTERM
	case "KILL", "SIGKILL":
		sig = syscall.SIGKILL
	default:
		return httpx.BadRequest("invalid signal %q (expected TERM or KILL)", body.Signal)
	}
	job := s.get(id)
	if job == nil {
		return httpx.NotFound("exec %q not found", id)
	}
	job.Cancel(sig)
	httpx.WriteOK(w)
	return nil
}

// HandleStdin handles POST /v1/exec/{id}/stdin.
func (s *Service) HandleStdin(w http.ResponseWriter, r *http.Request, id string) error {
	if r.Method != http.MethodPost {
		return httpx.Errorf(http.StatusMethodNotAllowed, httpx.CodeMethodNotAllowed, "POST required")
	}
	var body struct {
		Data string `json:"data"`
		EOF  bool   `json:"eof"`
	}
	if err := httpx.DecodeJSON(r, &body, MaxRequestBytes); err != nil {
		return err
	}
	var raw []byte
	if body.Data != "" {
		var err error
		raw, err = base64.StdEncoding.DecodeString(body.Data)
		if err != nil {
			return httpx.BadRequest("invalid base64 stdin: %v", err)
		}
	}
	job := s.get(id)
	if job == nil {
		return httpx.NotFound("exec %q not found", id)
	}
	job.mu.Lock()
	pipe := job.stdinPipe
	if body.EOF {
		job.stdinPipe = nil
	}
	job.mu.Unlock()
	if pipe == nil {
		return httpx.Errorf(http.StatusConflict, httpx.CodeConflict, "exec %q does not accept interactive stdin", id)
	}
	if len(raw) > 0 {
		if _, err := pipe.Write(raw); err != nil {
			return httpx.Errorf(http.StatusConflict, httpx.CodeConflict, "stdin closed: %v", err)
		}
	}
	if body.EOF {
		_ = pipe.Close()
	}
	httpx.WriteOK(w)
	return nil
}

type preparedExec struct {
	job        *Job
	cmd        *exec.Cmd
	stdinBytes []byte
	timeout    time.Duration
	maxOut     int
}

func (s *Service) prepare(req ExecRequest, streaming bool) (*preparedExec, error) {
	if len(bytes.TrimSpace(req.Cmd)) == 0 {
		return nil, httpx.BadRequest("cmd is required")
	}
	var argv []string
	var shellCmd string
	var summary string
	if err := json.Unmarshal(req.Cmd, &shellCmd); err == nil {
		if strings.TrimSpace(shellCmd) == "" {
			return nil, httpx.BadRequest("cmd string cannot be empty")
		}
		argv = []string{"/bin/sh", "-c", shellCmd}
		summary = shellCmd
	} else if err := json.Unmarshal(req.Cmd, &argv); err == nil {
		if len(argv) == 0 || strings.TrimSpace(argv[0]) == "" {
			return nil, httpx.BadRequest("cmd array cannot be empty")
		}
		summary = strings.Join(argv, " ")
	} else {
		return nil, httpx.BadRequest("cmd must be a string or string[]")
	}

	cwd := req.Cwd
	if cwd == "" {
		cwd = s.DefaultCwd
	}
	if cwd != "" {
		checked, err := s.Guard.Check(cwd)
		if err != nil {
			return nil, err
		}
		cwd = checked
	}

	var stdinBytes []byte
	if req.Stdin != "" {
		var err error
		stdinBytes, err = base64.StdEncoding.DecodeString(req.Stdin)
		if err != nil {
			return nil, httpx.BadRequest("invalid base64 stdin: %v", err)
		}
	}

	timeoutMs := req.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = DefaultTimeoutMs
	} else if timeoutMs > MaxTimeoutMs {
		timeoutMs = MaxTimeoutMs
	}

	maxOut := req.MaxOutputBytes
	if maxOut <= 0 {
		maxOut = DefaultMaxOutputBytes
	} else if maxOut > MaxOutputBytesLimit {
		maxOut = MaxOutputBytesLimit
	}

	id := strings.TrimSpace(req.ID)
	if id == "" {
		id = randomID()
	} else if !validIDRe.MatchString(id) {
		return nil, httpx.BadRequest("invalid exec id %q", id)
	}

	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = mergeEnv(s.DefaultEnv, req.Env, cwd)
	setProcessGroup(cmd)

	job := &Job{
		ID:          id,
		CmdSummary:  summary,
		Cwd:         cwd,
		StartedAtMs: time.Now().UnixMilli(),
		Streaming:   streaming,
		Interactive: req.Interactive,
		cmd:         cmd,
		done:        make(chan struct{}),
	}

	s.mu.Lock()
	if _, exists := s.jobs[id]; exists {
		s.mu.Unlock()
		return nil, httpx.Errorf(http.StatusConflict, httpx.CodeConflict, "exec id %q already in use", id)
	}
	s.jobs[id] = job
	s.mu.Unlock()

	return &preparedExec{
		job:        job,
		cmd:        cmd,
		stdinBytes: stdinBytes,
		timeout:    time.Duration(timeoutMs) * time.Millisecond,
		maxOut:     maxOut,
	}, nil
}

func (s *Service) finishStart(job *Job, cmd *exec.Cmd, timeout time.Duration, reqCtx context.Context) {
	pgid := cmd.Process.Pid
	var killOnce sync.Once
	killGroup := func(sig syscall.Signal) {
		signalGroup(pgid, sig)
		if sig != syscall.SIGKILL {
			killOnce.Do(func() {
				go func() {
					select {
					case <-job.done:
					case <-time.After(GracePeriod):
						signalGroup(pgid, syscall.SIGKILL)
					}
				}()
			})
		}
	}

	job.mu.Lock()
	job.pgid = pgid
	job.cancelFn = killGroup
	alreadyCancelled := job.cancelled
	job.mu.Unlock()

	if alreadyCancelled {
		killGroup(syscall.SIGTERM)
	}

	timer := time.AfterFunc(timeout, func() {
		job.mu.Lock()
		job.timedOut = true
		job.mu.Unlock()
		killGroup(syscall.SIGTERM)
	})
	stopCtx := context.AfterFunc(reqCtx, func() {
		job.mu.Lock()
		job.cancelled = true
		job.mu.Unlock()
		killGroup(syscall.SIGTERM)
	})

	var stopOnce sync.Once
	cleanup := func() {
		stopOnce.Do(func() {
			timer.Stop()
			stopCtx()
		})
	}

	job.mu.Lock()
	job.stopTimers = cleanup
	job.mu.Unlock()
}

func (s *Service) stopTimersAndWait(prep *preparedExec) {
	prep.job.mu.Lock()
	if prep.job.stdinPipe != nil {
		_ = prep.job.stdinPipe.Close()
		prep.job.stdinPipe = nil
	}
	stopFn := prep.job.stopTimers
	prep.job.stopTimers = nil
	prep.job.mu.Unlock()
	if stopFn != nil {
		stopFn()
	}
}

func (s *Service) untrack(id string) {
	s.mu.Lock()
	j := s.jobs[id]
	delete(s.jobs, id)
	s.mu.Unlock()
	if j != nil {
		j.mu.Lock()
		stopFn := j.stopTimers
		j.stopTimers = nil
		j.mu.Unlock()
		if stopFn != nil {
			stopFn()
		}
		select {
		case <-j.done:
		default:
			close(j.done)
		}
	}
}

func (s *Service) get(id string) *Job {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.jobs[id]
}

func mergeEnv(baseOverride, reqEnv map[string]string, cwd string) []string {
	envMap := make(map[string]string)
	for _, entry := range os.Environ() {
		if k, v, ok := strings.Cut(entry, "="); ok {
			envMap[k] = v
		}
	}
	// Never leak daemon secrets into executed commands.
	delete(envMap, "BOXD_TOKEN")
	delete(envMap, "BOXD_TOKEN_FILE")
	for k, v := range baseOverride {
		envMap[k] = v
	}
	if cwd != "" && envMap["PWD"] != "" {
		envMap["PWD"] = cwd
	}
	for k, v := range reqEnv {
		if k == "" || strings.ContainsRune(k, '=') || strings.ContainsRune(k, 0) {
			continue
		}
		envMap[k] = v
	}
	out := make([]string, 0, len(envMap))
	for k, v := range envMap {
		out = append(out, k+"="+v)
	}
	sort.Strings(out)
	return out
}

func extractExit(cmd *exec.Cmd, waitErr error) (int, *string) {
	if cmd.ProcessState == nil {
		if waitErr == nil {
			return 0, nil
		}
		var ee *exec.ExitError
		if errors.As(waitErr, &ee) {
			return ee.ExitCode(), nil
		}
		return -1, nil
	}
	sig := exitSignal(cmd.ProcessState)
	if sig != "" {
		return -1, &sig
	}
	return cmd.ProcessState.ExitCode(), nil
}

func encodeStreamOutput(b []byte) (string, bool) {
	if len(b) == 0 {
		return "", false
	}
	if utf8.Valid(b) {
		return string(b), false
	}
	return base64.StdEncoding.EncodeToString(b), true
}

func randomID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return "x-" + hex.EncodeToString(b[:])
}

// cappedBuffer captures at most limit bytes while silently discarding excess.
type cappedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (c *cappedBuffer) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	remain := c.limit - c.buf.Len()
	if remain <= 0 {
		if len(p) > 0 {
			c.truncated = true
		}
		return len(p), nil
	}
	if len(p) > remain {
		c.buf.Write(p[:remain])
		c.truncated = true
		return len(p), nil
	}
	c.buf.Write(p)
	return len(p), nil
}

func (c *cappedBuffer) Bytes() ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]byte(nil), c.buf.Bytes()...), c.truncated
}
