package stamps

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"runtime"
	"sync"
)

// Request is one line of what comes in. Cancel names a search to give up,
// which is answered without a stamp.
type Request struct {
	ID       uint64 `json:"id"`
	Kind     string `json:"kind"` // "stamp" or "link"
	Material []byte `json:"material"`
	Target   []byte `json:"target"`
	Size     int    `json:"size"`
	Long     bool   `json:"long"` // takes seconds
	Cancel   uint64 `json:"cancel"`
}

// Answer is one line of what goes out. Without a stamp the search failed.
type Answer struct {
	ID    uint64 `json:"id"`
	Stamp []byte `json:"stamp,omitempty"`
	Key   []byte `json:"key,omitempty"` // the private half, for a link
	Error string `json:"error,omitempty"`
}

// long searches on several cores, out of the way of everything else.
func long(ctx context.Context, request Request, target [32]byte) ([]byte, error) {
	type result struct {
		stamp []byte
		err   error
	}
	workers := min(4, max(1, runtime.NumCPU()/2))
	results := make(chan result, workers)
	ctx, end := context.WithCancel(ctx)
	defer end()
	for range workers {
		go func() {
			// Never unlocked: the thread ends with the search, and its low
			// priority with it.
			runtime.LockOSThread()
			standBack()
			stamp, err := SearchStamp(ctx, request.Material, target, request.Size)
			results <- result{stamp, err}
		}()
	}
	first := <-results
	return first.stamp, first.err
}

func search(ctx context.Context, request Request) Answer {
	answer := Answer{ID: request.ID}
	var err error
	if len(request.Target) != 32 {
		answer.Error = "the target has to be 32 bytes"
		return answer
	}
	target := [32]byte(request.Target)
	switch request.Kind {
	case "stamp":
		if request.Long {
			answer.Stamp, err = long(ctx, request, target)
		} else {
			answer.Stamp, err = SearchStamp(ctx, request.Material, target, request.Size)
		}
	case "link":
		var private, public [32]byte
		if private, public, err = SearchLinkKey(ctx, request.Material, target); err == nil {
			answer.Stamp, answer.Key = public[:], private[:]
		}
	default:
		answer.Error = "unknown kind"
	}
	if err != nil {
		answer.Error = err.Error()
	}
	return answer
}

// Serve searches for whatever it reads, several at once, until input ends.
func Serve(input io.Reader, output io.Writer) error {
	ctx, end := context.WithCancel(context.Background())
	defer end()
	var lock sync.Mutex
	running := map[uint64]context.CancelFunc{}
	encoder := json.NewEncoder(output)

	lines := bufio.NewScanner(input)
	for lines.Scan() {
		var request Request
		if json.Unmarshal(lines.Bytes(), &request) != nil {
			continue
		}
		if request.Cancel != 0 {
			lock.Lock()
			if cancel := running[request.Cancel]; cancel != nil {
				cancel()
			}
			lock.Unlock()
			continue
		}
		own, cancel := context.WithCancel(ctx)
		lock.Lock()
		running[request.ID] = cancel
		lock.Unlock()
		go func() {
			answer := search(own, request)
			cancel()
			lock.Lock()
			defer lock.Unlock()
			delete(running, request.ID)
			_ = encoder.Encode(answer)
		}()
	}
	return lines.Err()
}
