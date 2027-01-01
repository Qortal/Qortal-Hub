package stamps

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/sha256"
	"encoding/json"
	"io"
	"testing"
	"time"
)

// oneIn is a target that one try in 2^zeros reaches.
func oneIn(zeros int) (target [32]byte) {
	for bit := zeros; bit < 256; bit++ {
		target[bit/8] |= 128 >> (bit % 8)
	}
	return target
}

func reaches(material, stamp []byte, target [32]byte) bool {
	hash := sha256.Sum256(append(bytes.Clone(material), stamp...))
	return bytes.Compare(hash[:], target[:]) <= 0
}

func TestStampReachesTheTarget(t *testing.T) {
	seen := map[string]bool{}
	for length := range 130 {
		material := bytes.Repeat([]byte{byte(length)}, length)
		stamp, err := SearchStamp(context.Background(), material, oneIn(10), 14)
		if err != nil || len(stamp) != 14 || !reaches(material, stamp, oneIn(10)) {
			t.Fatalf("material of %d bytes: %x, %v", length, stamp, err)
		}
		seen[string(stamp)] = true
	}
	if len(seen) != 130 {
		t.Fatal("the same stamp twice")
	}
}

func TestLinkKeyIsAPairAndReachesTheTarget(t *testing.T) {
	for length := range 70 {
		material := bytes.Repeat([]byte{byte(length)}, length)
		private, public, err := SearchLinkKey(context.Background(), material, oneIn(length%12))
		if err != nil || !reaches(material, public[:], oneIn(length%12)) {
			t.Fatalf("material of %d bytes: %v", length, err)
		}
		key, err := ecdh.X25519().NewPrivateKey(private[:])
		if err != nil || !bytes.Equal(key.PublicKey().Bytes(), public[:]) {
			t.Fatalf("the halves don't belong together: %x %x %v", private, public, err)
		}
	}
}

func TestTheKeyCountsOnOverAllItsBytes(t *testing.T) {
	key := [32]byte{248}
	for i := 1; i < 20; i++ {
		key[i] = 255
	}
	if got := plus(key, 1); got != ([32]byte{20: 1}) {
		t.Fatalf("%x", got)
	}
}

func TestNoSearchForWhatCannotBeMade(t *testing.T) {
	if _, err := SearchStamp(context.Background(), nil, oneIn(1), 4); err == nil {
		t.Error("a stamp too small to try enough")
	}
	if _, err := SearchStamp(context.Background(), make([]byte, MaxMaterial+1), oneIn(1), 14); err == nil {
		t.Error("too much material for a stamp")
	}
	if _, _, err := SearchLinkKey(context.Background(), make([]byte, MaxMaterial+1), oneIn(1)); err == nil {
		t.Error("too much material for a link")
	}
}

type served struct {
	input   *io.PipeWriter
	answers *json.Decoder
	ended   chan error
}

func serve() served {
	in, input := io.Pipe()
	output, out := io.Pipe()
	s := served{input, json.NewDecoder(bufio.NewReader(output)), make(chan error, 1)}
	go func() {
		s.ended <- Serve(in, out)
		_ = out.Close()
	}()
	return s
}

func (s served) ask(t *testing.T, request Request) {
	t.Helper()
	if err := json.NewEncoder(s.input).Encode(request); err != nil {
		t.Fatal(err)
	}
}

func (s served) answer(t *testing.T) (answer Answer) {
	t.Helper()
	if err := s.answers.Decode(&answer); err != nil {
		t.Fatal(err)
	}
	return answer
}

func TestServe(t *testing.T) {
	s := serve()
	easy, never := oneIn(4), [32]byte{}
	// A search that never ends holds up nobody else.
	s.ask(t, Request{ID: 1, Kind: "stamp", Material: []byte("a"), Target: never[:], Size: 14, Long: true})
	s.ask(t, Request{ID: 2, Kind: "stamp", Material: []byte("a"), Target: easy[:], Size: 14})
	if a := s.answer(t); a.ID != 2 || !reaches([]byte("a"), a.Stamp, easy) || a.Key != nil {
		t.Fatalf("%+v", a)
	}
	s.ask(t, Request{ID: 6, Kind: "stamp", Material: []byte("c"), Target: easy[:], Size: 14, Long: true})
	if a := s.answer(t); a.ID != 6 || !reaches([]byte("c"), a.Stamp, easy) {
		t.Fatalf("%+v", a)
	}
	s.ask(t, Request{ID: 3, Kind: "link", Material: []byte("b"), Target: easy[:]})
	if a := s.answer(t); a.ID != 3 || !reaches([]byte("b"), a.Stamp, easy) || len(a.Key) != 32 {
		t.Fatalf("%+v", a)
	}
	s.ask(t, Request{Cancel: 1})
	if a := s.answer(t); a.ID != 1 || a.Stamp != nil || a.Error == "" {
		t.Fatalf("%+v", a)
	}
	for _, wrong := range []Request{
		{ID: 4, Kind: "stamp", Target: easy[:5], Size: 14},
		{ID: 4, Kind: "stamp", Target: easy[:], Size: 2},
		{ID: 4, Kind: "else", Target: easy[:]},
	} {
		s.ask(t, wrong)
		if a := s.answer(t); a.ID != 4 || a.Error == "" || a.Stamp != nil {
			t.Fatalf("%+v", a)
		}
	}
	if _, err := s.input.Write([]byte("no request\n")); err != nil {
		t.Fatal(err)
	}
	// It ends with whoever started it, also in the middle of a search.
	s.ask(t, Request{ID: 5, Kind: "link", Target: never[:]})
	_ = s.input.Close()
	select {
	case err := <-s.ended:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("still there")
	}
}

func BenchmarkStamp(b *testing.B) {
	material, hash := make([]byte, 104), [32]byte{}
	for range b.N {
		material[100]++
		hash = sha256.Sum256(material)
	}
	_ = hash
}

func BenchmarkLink(b *testing.B) {
	for range b.N {
		_, _, _ = SearchLinkKey(context.Background(), make([]byte, 32), oneIn(12))
	}
}
