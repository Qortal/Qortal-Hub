// Package stamps searches for the stamps that Reticulum has asked for since 1.6
// with announcements, path requests and links. Reticulum itself does it in
// Python: about 34 million tries for an announcement, more than a minute on one
// core, and Windows and macOS get no more than one.
package stamps

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"errors"
)

// Tries between two looks at whether the search was cancelled.
const slice = 1 << 16

// MaxMaterial is more than Reticulum ever hashes along with a stamp.
const MaxMaterial = 512

var errMaterial = errors.New("too much material")

// SearchStamp finds size bytes that make sha256(material + them) target or less.
func SearchStamp(ctx context.Context, material []byte, target [32]byte, size int) ([]byte, error) {
	if len(material) > MaxMaterial {
		return nil, errMaterial
	}
	if size < 8 || size > 64 {
		return nil, errors.New("no stamp of this size can be made")
	}
	text := make([]byte, len(material)+size)
	copy(text, material)
	stamp := text[len(material):]
	if _, err := rand.Read(stamp); err != nil {
		return nil, err
	}
	// Random where it starts, and one more each time from there.
	counter := binary.LittleEndian.Uint64(stamp)
	for ctx.Err() == nil {
		for range slice {
			hash := sha256.Sum256(text)
			if bytes.Compare(hash[:], target[:]) <= 0 {
				return stamp, nil
			}
			counter++
			binary.LittleEndian.PutUint64(stamp, counter)
		}
	}
	return nil, ctx.Err()
}
