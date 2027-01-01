package stamps

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"math/bits"

	fp "github.com/cloudflare/circl/math/fp25519"
)

// The stamp of a link is an X25519 key whose public half, hashed with the link's
// material, is small enough. Reticulum makes a new pair for each try. Here each
// try is the key before plus 8, which costs one addition on the curve in place of
// a whole multiplication, about a hundredth.
//
// The first key is random and secret. Which try it was is the only thing the time
// tells, and that says nothing about the first key. Nothing here branches on a key
// or looks something up with it.

// point is one on the Edwards form of the curve, in extended coordinates.
type point struct{ x, y, z, t fp.Elt }

// addend is a point made ready for add: y + x, y - x, 2dt, 2z.
type addend struct{ plus, minus, t2d, z2 fp.Elt }

var (
	baseX = fp.Elt{0x1a, 0xd5, 0x25, 0x8f, 0x60, 0x2d, 0x56, 0xc9, 0xb2, 0xa7, 0x25, 0x95, 0x60, 0xc7, 0x2c, 0x69,
		0x5c, 0xdc, 0xd6, 0xfd, 0x31, 0xe2, 0xa4, 0xc0, 0xfe, 0x53, 0x6e, 0xcd, 0xd3, 0x36, 0x69, 0x21}
	baseY = fp.Elt{0x58, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66,
		0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x66}
	twiceD = fp.Elt{0x59, 0xf1, 0xb2, 0x26, 0x94, 0x9b, 0xd6, 0xeb, 0x56, 0xb1, 0x83, 0x82, 0x9a, 0x14, 0xe0, 0x00,
		0x30, 0xd1, 0xf3, 0xee, 0xf2, 0x80, 0x8e, 0x19, 0xe7, 0xfc, 0xdf, 0x56, 0xdc, 0xd9, 0x06, 0x24}
)

func (p *point) addend() (a addend) {
	fp.Add(&a.plus, &p.y, &p.x)
	fp.Sub(&a.minus, &p.y, &p.x)
	fp.Mul(&a.t2d, &p.t, &twiceD)
	fp.Add(&a.z2, &p.z, &p.z)
	return a
}

// add is right for every pair of points, equal ones too.
func (p *point) add(q *addend) {
	var a, b, c, d, e, f, g, h fp.Elt
	fp.Sub(&a, &p.y, &p.x)
	fp.Mul(&a, &a, &q.minus)
	fp.Add(&b, &p.y, &p.x)
	fp.Mul(&b, &b, &q.plus)
	fp.Mul(&c, &p.t, &q.t2d)
	fp.Mul(&d, &p.z, &q.z2)
	fp.Sub(&e, &b, &a)
	fp.Sub(&f, &d, &c)
	fp.Add(&g, &d, &c)
	fp.Add(&h, &b, &a)
	fp.Mul(&p.x, &e, &f)
	fp.Mul(&p.y, &g, &h)
	fp.Mul(&p.z, &f, &g)
	fp.Mul(&p.t, &e, &h)
}

func base() (p point) {
	p.x, p.y = baseX, baseY
	fp.SetOne(&p.z)
	fp.Mul(&p.t, &p.x, &p.y)
	return p
}

func timesBase(key *[32]byte) (sum point) {
	fp.SetOne(&sum.y)
	fp.SetOne(&sum.z)
	b := base()
	once := b.addend()
	for bit := 254; bit >= 0; bit-- {
		same := sum.addend()
		sum.add(&same)
		more := sum
		more.add(&once)
		set := uint(key[bit/8]>>(bit%8)) & 1
		fp.Cmov(&sum.x, &more.x, set)
		fp.Cmov(&sum.y, &more.y, set)
		fp.Cmov(&sum.z, &more.z, set)
		fp.Cmov(&sum.t, &more.t, set)
	}
	return sum
}

// plus is key + 8 * times.
func plus(key [32]byte, times uint64) [32]byte {
	high, low := bits.Mul64(times, 8)
	add := [4]uint64{low, high}
	var carry uint64
	for i := range add {
		word, over := bits.Add64(binary.LittleEndian.Uint64(key[8*i:]), add[i], carry)
		binary.LittleEndian.PutUint64(key[8*i:], word)
		carry = over
	}
	return key
}

const atOnce = 64

// SearchLinkKey finds a key pair whose public half makes sha256(material + it)
// target or less.
func SearchLinkKey(ctx context.Context, material []byte, target [32]byte) (private, public [32]byte, err error) {
	if len(material) > MaxMaterial {
		return private, public, errMaterial
	}
	if _, err = rand.Read(private[:]); err != nil {
		return private, public, err
	}
	private[0] &= 248
	private[31] = private[31]&127 | 64

	now, step := timesBase(&private), base()
	for range 3 {
		same := step.addend()
		step.add(&same)
	}
	eight := step.addend()
	text := make([]byte, len(material)+32)
	copy(text, material)

	for done := uint64(0); ctx.Err() == nil; done += atOnce {
		var above, below, product [atOnce]fp.Elt
		for i := range atOnce { // u = (z + y) / (z - y), all the divisions as one
			fp.Add(&above[i], &now.z, &now.y)
			fp.Sub(&below[i], &now.z, &now.y)
			product[i] = below[i]
			if i > 0 {
				fp.Mul(&product[i], &product[i-1], &below[i])
			}
			now.add(&eight)
		}
		var rest fp.Elt
		var u [atOnce][32]byte
		fp.Inv(&rest, &product[atOnce-1])
		for i := atOnce - 1; i >= 0; i-- {
			one := rest
			if i > 0 {
				fp.Mul(&one, &rest, &product[i-1])
			}
			fp.Mul(&one, &one, &above[i])
			if err = fp.ToBytes(u[i][:], &one); err != nil {
				return private, public, err
			}
			fp.Mul(&rest, &rest, &below[i])
		}
		for i := range u {
			copy(text[len(material):], u[i][:])
			hash := sha256.Sum256(text)
			if bytes.Compare(hash[:], target[:]) > 0 {
				continue
			}
			found := plus(private, done+uint64(i))
			if found[31]&192 != 64 { // over the end of what a key can be: about 1 in 2^200
				return SearchLinkKey(ctx, material, target)
			}
			return found, u[i], nil
		}
	}
	return private, public, ctx.Err()
}
